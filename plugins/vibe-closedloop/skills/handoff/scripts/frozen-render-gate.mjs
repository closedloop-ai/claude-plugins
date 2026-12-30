#!/usr/bin/env node
// The frozen-render gate as one shell step, with no agent: it selects the frozen story files the handoff
// `frozen-render` rule would name (selectFrozenStoryFiles, without the session's local fixes), plus any a changed
// generated render input reaches, which that rule leaves to its source; builds both static Storybooks, renders them with
// frozen-render.mjs, writes results.json and, on a pass, appends the `Frozen render unchanged` line to the change log.
// A frozen story file the session moved or retired under an accepted ticket authorization (frozen-story-moves.mjs) is
// not selected: before rendering, the gate appends one `Frozen story move:` line per such move to the change log, naming
// its story IDs and the authorizing ticket and criterion.
// It prints one verdict on stdout; on stderr, each blocking story's ID and reason under `# Blocking`, then any
// longer base retries and unstable-on-base repetition evidence, each under its own heading:
//   FROZEN PASS <files> files <stories> stories inputs <digest>   exit 0 (also when nothing is selected)
//   FROZEN BLOCK <k> stories: <results.json>                     exit 1; read the diff or screenshots and play errors
//   FROZEN ERROR <reason>                                        exit 2, a usage or setup error, including no bound
//                                                                vibe provider layout to select with
//   FROZEN BUSY <reason>                                         exit 2, no heavy slot before admission expired
// Stopping it (SIGHUP, SIGINT or SIGTERM) also stops the slot wait, build or bootstrap it started and removes the base
// worktree it made; it then prints FROZEN ERROR stopped by <signal> and exits 129, 130 or 143.
//
// Usage:
//   frozen-render-gate.mjs --repo <session worktree> [--base <pinned SHA>] [--base-dir <prepared base worktree>] [--fleet-dir <local fleet program>]
//                          [--out <dir>] [--change-log <file>] [--viewport WxH] [--timeout-ms N] [--now <ISO time>]
//                          [--workers N] [--cache-dir <dir> | --no-cache] [--base-broken <story ID> --base-broken-reason <evidence>]
// Without --base-dir, when a story file is selected, the gate makes the base worktree itself with prepare-base
// (frozen-render.mjs), bootstraps it with the repository's bootstrap (setup-ctl.mjs bootstrap) and, once its line is
// printed, unregisters it from git and leaves deleting its files to a detached background process; --base-dir
// names an already prepared one instead. Generated worktrees go under vibe's private state directory so Storybook
// scans a checkout outside Git metadata. --out defaults to a new directory under the worktree's git directory;
// --change-log to the change log handoff's diff rules read (`vibe-changes.md` in the worktree's git directory). Run it as its own shell step, not inside a fleet heavy slot: its static builds take that slot themselves.
// On a LOCAL_HEAVY_BARRED host the render runs on the heavy host in a proof worktree at the exact commit, through a
// non-heavy fleet slot (the gate takes the heavy slot itself):
//   fleet.sh <orchDir> remote slot frozen <owner> <proof worktree> --shipped-plugin-script handoff/scripts/frozen-render-gate.mjs
//     --repo <proof worktree> --lead-provider '<provider binding JSON>' --remote-selection '<export JSON>' --emit-remote-result
// Export the selection with `--repo <session worktree> --base <pinned SHA> --export-remote-selection`.
// --lead-provider carries the lead's provider binding to a host with no session record or conversation;
// --emit-remote-result adds one `FROZEN-REMOTE-RESULT <json>` line after a pass, bound to that worktree's tree.
// Save that JSON to a file and run `--repo <session worktree> --remote-result <file>` here: it accepts only a pass for
// this worktree's exact tree whose results text matches its digest, and appends the pass line and a
// `Frozen render remote:` line to the change log.
import { defaultBranchName } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { chromiumLauncher, frozenInputs, FrozenSlotBusy, prepareBase, renderOptions, runOwnedFrozenComparison, selectFrozenStoryFiles } from "./frozen-render.mjs";
import { runOwnedCommand, StoppedBySignal, throwIfStopped, withStopSignal } from "./owned-command.mjs";
import { localFixPaths } from "../../../lib/vibe/scripts/local-fix-paths.mjs";
import { frozenStoryMoves } from "./frozen-story-moves.mjs";
import { frozenLayout, frozenRenderRetired } from "../../vibe/scripts/area-paths.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { freshness } from "../../vibe/scripts/freshness.mjs";

const { exportProofSession, readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { parseLeadBinding, useLeadBinding, useProofBinding, useSessionWorktree } = await vibeCore("lib/vibe/scripts/provider.mjs");

export const GateExit = Object.freeze({ Pass: 0, Block: 1, Error: 2 });
const USAGE = "Usage: frozen-render-gate.mjs --repo <worktree> [--base <pinned SHA>] [render options] [--base-broken <story ID> --base-broken-reason <evidence>] "
  + "[--export-remote-selection | --remote-selection <export JSON> --lead-provider <binding JSON> --emit-remote-result | --remote-result <file>]";
const layoutError = ({ problem, fix }) => gateError(`no vibe provider layout is bound; selection cannot be computed; ${problem}. ${fix}`);
const REMOTE_RESULT_PREFIX = "FROZEN-REMOTE-RESULT";
const WHITESPACE_RUN = /\s+/g;
const SETUP_CTL = fileURLToPath(new URL("../../vibe/scripts/setup-ctl.mjs", import.meta.url));
const BOOTSTRAP_OK = "OK";

/**
 * Runs the gate and returns its one line and exit code, handing them to `onVerdict` first. `dependencies` replace
 * selection, the accepted frozen story moves, the comparison, the input digest, the browser launcher and the base
 * worktree's preparation, bootstrap and removal in tests. Aborting `signal` stops the commands it started, removes its
 * base worktree and rejects with the abort reason.
 */
export async function frozenGate({ repo, base, baseDir, out, changeLog, onVerdict = () => {}, emitRemoteResult = false,
  remoteSelection, signal, host = os.hostname(), ...render }, {
  select = selectFrozenStoryFiles, moves = frozenStoryMoves, compare = runOwnedFrozenComparison, inputsOf = frozenInputs, launch = () => chromiumLauncher(repo),
  prepare = prepareBase, bootstrap = bootstrapWorktree, removeWorktree = detachWorktree, record = readSessionRecord, layout = frozenLayout,
} = {}) {
  // Without the provider's layout, import aliases, the Storybook preview and render manifests are unknown, so an
  // empty selection would be a false pass.
  if (frozenRenderRetired(repo, base)) return { exitCode: GateExit.Pass, line: "FROZEN RETIRED by repository declaration" };
  const available = layout(repo);
  if (!available.value) return layoutError(available);
  const dependencies = { select, moves, compare, inputsOf, launch, prepare, bootstrap, removeWorktree, record };
  const args = { repo, base, baseDir, out, changeLog, onVerdict, render: { ...render, ...(signal ? { signal } : {}) }, signal, remoteSelection, keepLine: emitRemoteResult };
  if (!emitRemoteResult) return selectAndCompare(args, dependencies);
  // A heavy-host run binds its pass to the tree it rendered, so the caller can accept it only for that exact tree.
  const before = treeOf(repo);
  const { changeLogLine, ...verdict } = await selectAndCompare(args, dependencies);
  if (verdict.exitCode !== GateExit.Pass) return verdict;
  if (treeOf(repo) !== before) return gateError("the worktree's tree moved during the render");
  const results = path.join(out, "results.json");
  const text = changeLogLine && existsSync(results) ? readFileSync(results, "utf8") : "";
  return { ...verdict, remoteResult: { host, treeSha: before, base, line: verdict.line,
    ...(changeLogLine ? { changeLogLine, results: text, resultsSha256: sha256(text) } : {}) } };
}

/**
 * Accepts a heavy-host gate's `remoteResult` (frozenGate with emitRemoteResult) for the caller's worktree `repo`: only a
 * pass for its exact `HEAD^{tree}` whose results text matches its digest. It appends the remote pass line verbatim,
 * which the frozen-render rule checks against this worktree's own inputs, and a `Frozen render remote:` line naming
 * the host, tree and results digest. Anything else appends nothing.
 */
export function acceptRemoteResult({ repo, changeLog, result, expected }) {
  if (!result || typeof result !== "object") return gateError("the remote frozen result is not an object");
  if (result.treeSha !== treeOf(repo)) return gateError(`the remote frozen result is for another tree (${result.treeSha}) than this worktree's`);
  if (typeof result.line !== "string" || !result.line.startsWith("FROZEN PASS ")) return gateError("the remote frozen result holds no FROZEN PASS");
  if (expected) {
    const words = /^FROZEN PASS (\d+) files (\d+) stories inputs (\S+)$/.exec(result.line);
    if (result.base !== expected.base || !words || Number(words[1]) !== expected.storyFiles.length
      || words[3] !== frozenInputs(repo, expected.base, expected.storyFiles)
      || Boolean(result.changeLogLine) !== (expected.storyFiles.length > 0)) {
      return gateError("the remote frozen result does not match the caller's selection");
    }
  }
  if (result.changeLogLine !== undefined) {
    if (typeof result.changeLogLine !== "string" || !result.changeLogLine.startsWith("Frozen render unchanged: ") || result.changeLogLine.includes("\n")
      || typeof result.results !== "string" || sha256(result.results) !== result.resultsSha256) {
      return gateError("the remote frozen result's results file does not match its digest");
    }
    const existing = existsSync(changeLog) ? readFileSync(changeLog, "utf8") : "";
    appendFileSync(changeLog, `${existing && !existing.endsWith("\n") ? "\n" : ""}${result.changeLogLine}\n`
      + `Frozen render remote: host ${String(result.host).replace(WHITESPACE_RUN, "-")} tree ${result.treeSha} results sha256 ${result.resultsSha256}\n`);
  }
  return { exitCode: GateExit.Pass, line: result.line };
}

function sessionSelection(repo, base, { select, moves, record }) {
  const session = record(repo);
  const accepted = moves(repo, base, session).moves;
  const moved = new Set(accepted.map((move) => move.path));
  const storyFiles = select(repo, base, new Set(localFixPaths(session).keys())).filter((file) => !moved.has(file));
  return { accepted, storyFiles };
}

async function selectAndCompare({ repo, base, baseDir, out, changeLog, onVerdict, render, keepLine, remoteSelection, signal },
  { select, moves, compare, inputsOf, launch, prepare, bootstrap, removeWorktree, record }) {
  let storyFiles;
  if (remoteSelection) {
    // Compute the candidates with the heavy host's provider, then constrain them to the lead's verified input set.
    const candidates = new Set(select(repo, base));
    if (!Array.isArray(remoteSelection) || new Set(remoteSelection).size !== remoteSelection.length
      || remoteSelection.some((file) => !candidates.has(file))) return gateError("the lead's selection does not match this proof worktree");
    storyFiles = remoteSelection;
  } else {
    const selection = sessionSelection(repo, base, { select, moves, record });
    await throwIfStopped(signal);
    recordMoves(changeLog, selection.accepted);
    storyFiles = selection.storyFiles;
  }
  if (storyFiles.length === 0) {
    if (render.baseBroken?.size) return gateError("no frozen stories to check for a base-only failure");
    return { exitCode: GateExit.Pass, line: `FROZEN PASS 0 files 0 stories inputs ${inputsOf(repo, base, [])}` };
  }
  const cleanBases = [];
  const onCleanBase = async (action) => {
    const main = disposableBasePath();
    try {
      prepare({ repo, base, storyFiles: [], dir: main });
      const bootstrapped = await bootstrap(main, { signal });
      if (bootstrapped.status !== BOOTSTRAP_OK) throw new Error(`clean main Storybook bootstrap did not finish (${bootstrapped.status})`);
      return await action(main);
    } finally {
      removeWorktree(repo, main);
    }
  };
  render.withCleanBase = (action) => {
    const work = onCleanBase(action);
    cleanBases.push(work);
    return work;
  };
  // A stopped comparison ends before the clean base it asked for has cleaned up, so the gate waits for that too.
  const finished = () => Promise.allSettled(cleanBases);
  if (baseDir) {
    try { return await compareAndRecord({ repo, base, baseDir, out, changeLog, storyFiles, render, compare, launch, keepLine }); }
    finally { await finished(); }
  }
  const ownBase = disposableBasePath();
  try {
    prepare({ repo, base, storyFiles, dir: ownBase });
    const bootstrapped = await bootstrap(ownBase, { signal });
    const verdict = bootstrapped.status === BOOTSTRAP_OK
      ? await compareAndRecord({ repo, base, baseDir: ownBase, out, changeLog, storyFiles, render, compare, launch, keepLine })
      : gateError(`the base worktree's bootstrap did not finish (${bootstrapped.status}): ${bootstrapped.reason ?? bootstrapped.error ?? ""}`);
    // The verdict and its change-log line are final here; removing the base worktree is not on their path.
    if (!keepLine) onVerdict(verdict);
    return verdict;
  } finally {
    await finished();
    removeWorktree(repo, ownBase);
  }
}

/** Allocate a fresh checkout path in vibe's private state, outside Git metadata. */
function disposableBasePath() {
  const root = path.join(os.homedir(), ".codex", "vibe", "frozen-base");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return path.join(root, randomUUID());
}

async function compareAndRecord({ repo, base, baseDir, out, changeLog, storyFiles, render, compare, launch, keepLine }) {
  let summary;
  try {
    summary = await compare({ repo, baseDir, base, storyFiles, out, staticBuild: true, ...render }, { launch: launch() });
  } catch (error) {
    if (error instanceof FrozenSlotBusy) return { exitCode: GateExit.Error, line: `FROZEN BUSY ${error.message}` };
    throw error;
  }
  const results = path.join(out, "results.json");
  const retryLines = (summary.lines ?? []).filter((line) => /(?:base|overlaid) Storybook play (?:PASS|FAIL) with \d+ ms/.test(line));
  const section = (heading, lines) => (lines.length ? [heading, ...lines] : []);
  const blocked = section("# Blocking", (summary.blocking ?? []).map(({ storyId, reason }) => `- ${storyId}${reason ? `: ${reason}` : ""}`));
  const repetitionReport = [...blocked, ...section("# Base retries", retryLines), ...section("# Unstable on base, not blocking", summary.repetitionReport ?? [])];
  const report = repetitionReport.length ? { repetitionReport } : {};
  if (summary.ok && summary.changeLogLine) {
    const existing = existsSync(changeLog) ? readFileSync(changeLog, "utf8") : "";
    appendFileSync(changeLog, `${existing && !existing.endsWith("\n") ? "\n" : ""}${summary.changeLogLine}\n`);
    return { exitCode: GateExit.Pass, line: `FROZEN PASS ${summary.storyFiles} files ${summary.stories} stories inputs ${summary.inputs}`, ...report,
      ...(keepLine ? { changeLogLine: summary.changeLogLine } : {}) };
  }
  if (summary.blocking?.length) {
    return { exitCode: GateExit.Block, line: `FROZEN BLOCK ${summary.blocking.length} stories: ${results}`, ...report };
  }
  return gateError(summary.lines?.at(-1) ?? "the comparison returned no verdict");
}

/** Appends each accepted move's `Frozen story move:` line to the change log once. */
function recordMoves(changeLog, accepted) {
  if (!changeLog || accepted.length === 0) return;
  const existing = existsSync(changeLog) ? readFileSync(changeLog, "utf8") : "";
  const lines = accepted.map((move) => `Frozen story move: ${move.path} -> ${move.to ?? (move.kind === "retired" ? "retired" : move.path)}: `
    + `${move.ticket} ${move.criterion}: ${move.storyIds.length} stories (${move.storyIds.join(", ")})`)
    .filter((line) => !existing.split("\n").includes(line));
  if (lines.length) appendFileSync(changeLog, `${existing && !existing.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`);
}

/** The repository's bootstrap for `worktree` through setup-ctl.mjs, as its one JSON result line. */
async function bootstrapWorktree(worktree, { signal, lead = null } = {}) {
  const args = [SETUP_CTL, "bootstrap", "--worktree", worktree];
  if (lead) args.push("--lead-provider", JSON.stringify(lead));
  const result = await runOwnedCommand(process.execPath, args, { signal, stdio: ["ignore", "pipe", "ignore"] });
  if (result.error) return { status: "unreadable", reason: `setup-ctl.mjs did not run: ${result.error.message}` };
  // setup-ctl.mjs prints its JSON result line whatever its exit status, so the line, not the status, is the verdict.
  try {
    return capturedJson(result.stdout.trim().split("\n").at(-1));
  } catch {
    return { status: "unreadable", reason: `setup-ctl.mjs exited ${result.status}` };
  }
}

/**
 * Takes the worktree `dir` out of `repo`'s worktree list at once and deletes its files in a detached process nobody
 * waits on (`deleteLater`): it is renamed aside, then `git worktree prune` drops the registration whose directory is
 * gone. The renamed directory can remain if the detached cleanup stops.
 */
export function detachWorktree(repo, dir, { deleteLater = deleteDetached } = {}) {
  const aside = `${dir}.removing-${process.pid}-${Date.now()}`;
  try {
    renameSync(dir, aside);
  } catch {
    spawnSync("git", ["-C", repo, "worktree", "remove", "--force", dir], { stdio: "ignore" });
    return;
  }
  spawnSync("git", ["-C", repo, "worktree", "prune"], { stdio: "ignore" });
  deleteLater(aside);
}

/** Deletes `dir` in a detached background process this one does not wait on. */
function deleteDetached(dir) {
  spawn(process.execPath, ["-e", "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })", dir], { detached: true, stdio: "ignore" }).unref();
}

/** The worktree's committed tree, the identity a heavy-host result is bound to. */
function treeOf(repo) {
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function gateError(reason) {
  return { exitCode: GateExit.Error, line: `FROZEN ERROR ${reason.replace(WHITESPACE_RUN, " ").trim()}` };
}

/** Pin an explicit commit, or compare the candidate with its merge base on the verified default branch. */
export function frozenComparisonBase(repo, supplied, readFreshness = freshness) {
  if (/^[a-f0-9]{40}$/i.test(supplied ?? "")) {
    return execFileSync("git", ["-C", repo, "rev-parse", "--verify", `${supplied}^{commit}`],
      { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  const branch = defaultBranchName((...args) => execFileSync("git", ["-C", repo, ...args],
    { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "pipe"] }));
  if (supplied && ![branch, `origin/${branch}`, `refs/heads/${branch}`, `refs/remotes/origin/${branch}`].includes(supplied)) {
    throw new Error(`The base must be a pinned full commit SHA or ${branch}`);
  }
  const current = readFreshness({ worktree: repo, expectPath: repo });
  if (!current.ok || !current.fetched || !current.originMain) {
    throw new Error(current.problems?.[0] || "GitHub main could not be verified; refresh the comparison base");
  }
  return execFileSync("git", ["-C", repo, "merge-base", "HEAD", current.originMain],
    { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function main(argv, onVerdict, signal) {
  const { values } = parseArgs({ args: argv, options: {
    repo: { type: "string" }, base: { type: "string" }, "base-dir": { type: "string" }, out: { type: "string" },
    "fleet-dir": { type: "string" },
    "change-log": { type: "string" }, viewport: { type: "string" }, "timeout-ms": { type: "string" }, now: { type: "string" },
    workers: { type: "string" }, "cache-dir": { type: "string" }, "no-cache": { type: "boolean" },
    "base-broken": { type: "string", multiple: true }, "base-broken-reason": { type: "string" },
    "lead-provider": { type: "string" }, "emit-remote-result": { type: "boolean" }, "remote-result": { type: "string" },
    "export-remote-selection": { type: "boolean" }, "remote-selection": { type: "string" },
  } });
  if (!values.repo) throw new Error(USAGE);
  const repo = path.resolve(values.repo);
  useSessionWorktree(repo);
  const gitDir = execFileSync("git", ["-C", repo, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const ids = values["base-broken"] ?? [];
  const reason = values["base-broken-reason"]?.trim();
  if (Boolean(ids.length) !== Boolean(reason)) throw new Error("--base-broken needs the affected story ID and --base-broken-reason explaining why the branch did not cause the failure");
  const changeLog = path.resolve(values["change-log"] ?? path.join(gitDir, "vibe-changes.md"));
  const selectionFor = (base) => sessionSelection(repo, base,
    { select: selectFrozenStoryFiles, moves: frozenStoryMoves, record: readSessionRecord });
  const request = values["remote-selection"] === undefined ? null : JSON.parse(values["remote-selection"]);
  if (values["export-remote-selection"]) {
    if (values["remote-result"] || values["emit-remote-result"] || request || values["lead-provider"]) throw new Error(USAGE);
    const available = frozenLayout(repo);
    if (!available.value) return layoutError(available);
    const identity = exportProofSession(repo);
    const base = frozenComparisonBase(repo, values.base);
    return { exitCode: GateExit.Pass, line: JSON.stringify({ identity, base, storyFiles: selectionFor(base).storyFiles }) };
  }
  if (values["remote-result"] !== undefined) {
    if (values["emit-remote-result"] || request || values["lead-provider"] !== undefined) throw new Error(USAGE);
    const available = frozenLayout(repo);
    if (!available.value) return layoutError(available);
    const base = frozenComparisonBase(repo, values.base);
    const expected = selectionFor(base);
    await throwIfStopped(signal);
    const result = acceptRemoteResult({ repo, changeLog, result: JSON.parse(readFileSync(values["remote-result"], "utf8")),
      expected: { base, storyFiles: expected.storyFiles } });
    if (result.exitCode === GateExit.Pass) recordMoves(changeLog, expected.accepted);
    return result;
  }
  const lead = values["lead-provider"] === undefined ? null : parseLeadBinding(values["lead-provider"]);
  if (values["emit-remote-result"] ? !request || !lead || !Array.isArray(request.storyFiles) : request) throw new Error(USAGE);
  if (request && !/^[0-9a-f]{40}$/.test(request.base ?? "")) throw new Error("remote selection needs a pinned comparison base");
  const base = frozenComparisonBase(repo, request?.base ?? values.base);
  if (request && values.base && values.base !== base) throw new Error("remote selection differs from --base");
  if (request) useProofBinding(repo, request.identity, lead);
  else if (lead) useLeadBinding(lead);
  try {
    const result = await frozenGate({ repo, base, baseDir: values["base-dir"] && path.resolve(values["base-dir"]), onVerdict, fleetDir: values["fleet-dir"],
      out: path.resolve(values.out ?? frozenOutDir(gitDir)), changeLog, signal, emitRemoteResult: Boolean(values["emit-remote-result"]),
      remoteSelection: request?.storyFiles, ...(ids.length ? { baseBroken: new Map(ids.map((id) => [id, reason])) } : {}),
      ...renderOptions(values) }, request ? { bootstrap: (directory, options) => bootstrapWorktree(directory, { ...options, lead }) } : undefined);
    if (request && result.exitCode === GateExit.Pass) useProofBinding(repo, request.identity, lead);
    return result;
  } finally {
    if (lead) useLeadBinding(null);
  }
}

/** Write the verdict to stdout, and the blocking stories and repetition evidence to stderr. */
export function emitFrozenVerdict(result, {stdout,stderr} = process) {
  stdout.write(`${result.line}\n`);
  if (result.remoteResult) stdout.write(`${REMOTE_RESULT_PREFIX} ${JSON.stringify(result.remoteResult)}\n`);
  if (result.repetitionReport?.length) stderr.write(`${result.repetitionReport.join("\n")}\n`);
  return result.exitCode;
}

if (isEntryPoint(import.meta.url)) {
  let printed = false;
  const print = (result) => {
    if (printed) return;
    printed = true;
    process.exitCode = emitFrozenVerdict(result);
  };
  try {
    print(await withStopSignal((signal) => main(process.argv.slice(2), print, signal)));
  } catch (error) {
    print(gateError(error instanceof Error ? error.message : String(error)));
    if (error instanceof StoppedBySignal) process.exitCode = error.exitCode;
  }
}

/** A new private results directory in the session's git directory; session scripts keep no state in the system temp folder. */
function frozenOutDir(gitDir) {
  const parent = path.join(gitDir, "vibe-frozen-render");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(path.join(parent, "run-"));
}
