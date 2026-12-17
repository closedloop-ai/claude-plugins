import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { hostname } from "node:os";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { fleetHeavyPolicy } from "../../../lib/codex-fleet-monitor/scripts/work-dir.mjs";
import { MACHINE_OUTCOMES } from "../../../lib/vibe/scripts/cloud-outcome-artifact.mjs";
import { validationReceiptName } from "../../../lib/vibe/scripts/cloud-receipts.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { regularJson, writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { providerDataOr, sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { redactSecrets } from "../../../lib/vibe/scripts/secret-redaction.mjs";
import { absoluteGitDir, git } from "../../../lib/vibe/scripts/session-record.mjs";
import { committedFile, committedSourceIdentity, sameSource, sourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { toolDidNotRun } from "./ws3-exec.mjs";

/** The repository-owned command used by handoff and by the cloud pre-PR batch. */
export function sourceGateRecipe(worktree, verify = providerDataOr(sessionBinding(worktree), "recipes", "verify", null)) {
  return verify?.checks?.find(({ name }) => name === "source-gates");
}

const receiptName = head => `vibe-source-gates-${head}.json`;
const outputLines = (...channels) => [...new Set(channels.flatMap(channel =>
  String(channel ?? "").split(/\r?\n/).map(line => redactSecrets(line.trim())).filter(Boolean)))];

function readReceipt(file) {
  try { return regularJson(file); } catch { return null; }
}

/** Make the existing handoff run usable as ready-head evidence only if the committed source stayed exact. */
export function captureSourceGates(worktree, command, execute) {
  let barred = true;
  try { barred = fleetHeavyPolicy(process.env, undefined, worktree).barred; }
  catch { /* If host policy could not be read, leave the check to an approved host. */ }
  if (barred) return { status: 127, stdout: "", stderr: "run the source-gate command in the approved cloud pre-PR batch" };

  let source;
  try { source = sourceIdentity(worktree); } catch { /* The check can still run. */ }
  const result = execute();
  if (!source || result.status === 124 || toolDidNotRun(result)) return result;
  try {
    const committed = committedSourceIdentity(worktree, source.head);
    if (sameSource(source, committed) && sameSource(source, sourceIdentity(worktree))) {
      writeAtomic(path.join(absoluteGitDir(worktree), receiptName(source.head)), {
        source, command, host: hostname(), exitCode: result.status,
        failureLines: result.status === 0 ? [] : outputLines(result.stdout, result.stderr),
      });
    }
  } catch { /* Missing evidence is reported at preflight without changing the gate's result. */ }
  return result;
}

/** Read cloud-worker's own completed validation receipts for the exact remote commit and argv. */
function cloudSourceGates(worktree, directory, source, command) {
  const prefix = validationReceiptName(source.head, "").replace(/\.json$/, "");
  const candidates = readdirSync(directory).filter(file => file.startsWith(prefix) && file.endsWith(".json"));
  if (!candidates.length) return [];
  const repository = githubRepository(git(worktree, ["config", "--get", "remote.origin.url"]));
  if (!repository) return [];
  const gitTree = git(worktree, ["rev-parse", `${source.head}^{tree}`]);
  return candidates.flatMap(name => {
    const file = path.join(directory, name);
    const saved = readReceipt(file);
    const report = saved?.validationReport;
    const proof = report?.provenance;
    if (saved?.status !== "completed" || saved.outcomeTransport !== MACHINE_OUTCOMES || saved.commit !== source.head || saved.missingPublication
      || report?.commit !== source.head || report.repository !== repository || proof?.commit !== source.head
      || proof.remote !== "true" || !proof.host || proof.gitTree !== gitTree
      || githubRepository(proof.origin ?? "") !== repository
      || !/^[a-f0-9]{64}$/.test(saved.requestDigest ?? "") || name !== validationReceiptName(source.head, saved.requestDigest)) return [];
    const matches = Array.isArray(report.lanes) ? report.lanes.filter(lane => lane?.command === command) : [];
    const [lane] = matches;
    if (matches.length !== 1 || lane.verification === "unverified" || lane.notRun ||
      !Number.isInteger(lane.exitCode) || lane.exitCode === 124 || (lane.exitCode === 0) !== lane.passed) return [];
    const streams = Object.values(lane.streamAttachments ?? {}).flatMap(stream => {
      try { return [readEvidence(stream.file, { path: stream.file, sha256: stream.sha256 }).text, stream.notice]; }
      catch { return []; }
    });
    const failureLines = lane.passed ? [] : outputLines(...streams, lane.failureWindow?.stdout, lane.failureWindow?.stderr,
      lane.stdoutTail, lane.stderrTail, lane.tail, lane.firstError);
    if (toolDidNotRun({ status: lane.exitCode, stdout: "", stderr: failureLines.join("\n") })) return [];
    return [{ source, command, host: proof.host, exitCode: lane.exitCode, failureLines, file }];
  });
}

/** Give PR preflight the newest completed result for the committed tree, with an advisory for a failure or missing result. */
export function sourceGatePreflight(worktree) {
  let command;
  try {
    const recipe = sourceGateRecipe(worktree);
    if (!recipe) return {};
    const head = git(worktree, ["rev-parse", "HEAD"]);
    // Many repositories sharing a provider do not declare this script.
    const manifest = git(worktree, ["ls-tree", "--name-only", head, "--", "package.json"]);
    if (recipe.script && (!manifest || !Object.hasOwn(JSON.parse(committedFile(worktree, head, "package.json")).scripts ?? {}, recipe.script))) return {};
    command = recipe.command.join(" ");
    const source = committedSourceIdentity(worktree, head);
    const directory = absoluteGitDir(worktree);
    const file = path.join(directory, receiptName(head));
    const local = readReceipt(file);
    const matches = local?.source && sameSource(local.source, source) && local.command === command
      && Number.isInteger(local.exitCode) && Array.isArray(local.failureLines);
    const receipts = [...(matches ? [{ ...local, file }] : []), ...cloudSourceGates(worktree, directory, source, command)]
      .map(({ file: receipt, ...result }) => ({ result, writtenAt: statSync(receipt).mtimeMs }));
    const result = receipts.sort((a, b) => b.writtenAt - a.writtenAt)[0]?.result;
    if (!result) return { warning: `No source-gate result for head ${head} (tree ${source.treeSha256}, diff ${source.diffSha256}). Run ${command} on an allowed host.` };
    const warning = result.exitCode === 0 ? undefined
      : `${command} exited ${result.exitCode} at head ${head}. Fix the failures before opening and report the result in the PR test plan.\n${result.failureLines.join("\n")}`;
    return { result, warning };
  } catch {
    return { warning: `Could not verify source-gate evidence${command ? ` for ${command}` : ""}. Check the result on the ready head.` };
  }
}
