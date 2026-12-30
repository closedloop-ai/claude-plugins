import path from "node:path";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { captureCarryReason } from "../../../skills/handoff/scripts/qa-impact.mjs";
import { absoluteGitDir } from "./session-record.mjs";
import { documentationOnlyMainMerge } from "./main-merge-evidence.mjs";
import { writeAtomic } from "./owned-state.mjs";
import { evidenceFingerprint, evidenceReaderSource, readEvidence } from "../../handoff/scripts/handoff-evidence.mjs";

/**
 * A path-only critic deliverable delegates its content to precisely one bounded findings file. The managed
 * launcher's inline JSON result names none here; its findings file is bound at `helpers.mjs final --findings`.
 */
export function criticFindings(helper, lines) {
  if (helper.kind !== "critic" || helper.role !== "visual-qa-critic") return null;
  const names = lines.map(line => line.trim()).filter(Boolean);
  return names.length === 1 && path.isAbsolute(names[0]) ? evidenceFingerprint(names[0]) : null;
}

/**
 * The head-bound findings record a managed critic's launcher writes from its inline result before finalization, and
 * the record `helpers.mjs final --findings` requires that file to equal. The visual QA gate checks
 * uncaptured reasons against the changed UI paths.
 */
export function managedFindingsRecord(result) {
  return {
    head: result.head,
    findings: result.findings,
    ...(result.questions ? { questions: result.questions } : {}),
    ...(Array.isArray(result.uncaptured) ? { uncaptured: result.uncaptured } : {}),
  };
}

function acceptanceFile(gitDir, head) {
  if (!/^[a-f0-9]{40}$/i.test(head ?? "")) throw new Error("critic findings need the complete source head");
  return path.join(gitDir, "vibe-accepted-visual-critic", head + ".json");
}

/** Persist the accepted report fingerprint privately so publication can recover it from the checkout. */
export function recordAcceptedCritic(worktree, head, report) {
  writeAtomic(acceptanceFile(absoluteGitDir(worktree), head), report);
}

/** Authenticate the accepted report, then use its findings fingerprint on the consumer's actual read. */
export function acceptedCriticFindings(worktree, head) {
  if (!worktree) return undefined;
  const gitDir = absoluteGitDir(worktree);
  const exact = acceptedCriticAt(gitDir, head);
  if (exact) return exact;
  let saved;
  let ancestors;
  try {
    saved = new Set(readdirSync(path.dirname(acceptanceFile(gitDir, head))));
    if (!saved.size) return undefined;
    ancestors = execFileSync("git", ["-C", worktree, "rev-list", "--first-parent", head],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).trim().split("\n").slice(1);
  } catch { return undefined; }
  for (const [index, ancestor] of ancestors.entries()) {
    if (!saved.has(ancestor + ".json")) continue;
    const earlier = acceptedCriticAt(gitDir, ancestor);
    if (!earlier) continue;
    if (captureCarryReason(worktree, ancestor, head, [])
        || index === 0 && documentationOnlyMainMerge(worktree, ancestor, head)) return { ...earlier, carriedFrom: ancestor };
    // Only nominate an old report if it still has a usable capture. The handoff
    // validates each round and its covered paths against the candidate again.
    const { text } = readEvidence(earlier.path, earlier);
    const { rounds } = JSON.parse(text);
    if (Array.isArray(rounds) && rounds.some(round => Array.isArray(round?.captures)
        && round.captures.some(capture => Array.isArray(capture?.paths) && capture.paths.length > 0
          && captureCarryReason(worktree, round.head, head, capture.paths)))) return { ...earlier, carriedFrom: ancestor };
  }
  return undefined;
}

function acceptedCriticAt(gitDir, head) {
  let text;
  try { ({ text } = readEvidence(acceptanceFile(gitDir, head))); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  const report = JSON.parse(text);
  return reportFindings(report, head);
}

const REMOTE_ACCEPTED_CRITIC = `
  const path = require("node:path");
  ${evidenceReaderSource()}
  ${acceptanceFile}
  ${acceptedCriticAt}
  ${reportFindings}
  const [gitDir, head] = process.argv.slice(1);
  process.stdout.write(JSON.stringify(acceptedCriticAt(gitDir, head) ?? null));
`;

/** Authenticate the checkout's local acceptance on its writer host and return only its findings fingerprint. */
export function remoteCriticFindings(read, gitDir, head) {
  if (!/^[a-f0-9]{40}$/i.test(head ?? "")) return undefined;
  try { return JSON.parse(read(["node", "-e", REMOTE_ACCEPTED_CRITIC, gitDir, head])) ?? undefined; }
  catch { throw new Error("the writer checkout's accepted visual-qa-critic report could not be authenticated"); }
}

/** Recover the same accepted evidence from the fleet ledger when its checkout belongs to a remote machine. */
export function fleetCriticFindings(helpers, worktree, head) {
  if (!worktree) return undefined;
  const matches = Object.values(helpers).filter(helper => helper.acceptedAt && helper.role === "visual-qa-critic" &&
    helper.source?.head === head && helper.worktree === worktree);
  if (!matches.length) return undefined;
  const latest = matches.reduce((at, row) => row.acceptedAt > at ? row.acceptedAt : at, "");
  const current = matches.filter(row => row.acceptedAt === latest).map(row => reportFindings(row.report, head));
  const [first] = current;
  if (current.some(other => other.path !== first.path || other.sha256 !== first.sha256)) {
    throw new Error("ambiguous accepted critic reports for the same worktree, head and timestamp");
  }
  return first;
}

function reportFindings(report, head) {
  const content = JSON.parse(readEvidence(report.path, report).text);
  if (content.source?.head !== head || !content.findings?.sha256 || !content.findings?.path) throw new Error("accepted critic report lacks the findings fingerprint for this head");
  return content.findings;
}
