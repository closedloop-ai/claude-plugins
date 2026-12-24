#!/usr/bin/env node
// The orchestrator's helper ledger. Idle helper panes hide the active ones
// from the operator, so a helper (reviewer, verifier, QA prep, poller) stops
// as soon as its result is accepted and a fresh one is launched from its saved
// brief at the next trigger. `status` lists every helper whose result was
// accepted more than --idle-minutes ago and that is not recorded as stopped.
//
// Usage: helpers.mjs <orchDir> start <name> [--kind other] [--stack <stack>]
//        Reviewer/verifier/critic: --kind <kind> --brief <file> --worktree <dir>
//        --worker-id <managed thread ID> --role <agent name>
//        --agent-definition <canonical file> --capabilities <recorded JSON> [--runtime claude|codex]
//        [--owner <writer> --ticket <slug> --repo <owner/repo> --pr <n> --ending pr-terminal]
//        helpers.mjs <orchDir> proof-session --worktree <session worktree> prints its id, commit and tree.
//        With --owner <writer> and --ticket <slug>, it also attests the live scratch lease for remote scratch-run.
//        helpers.mjs <orchDir> pid <name> <pid...> [--group]
//        helpers.mjs <orchDir> resources <name> [--project <compose>] [--container <id>]...
//        [--volume <id>]... [--network <id>]... [--postgres-settings <JSON scratch-run started with>]
//        helpers.mjs <orchDir> final <name> --deliverable <file> --session-id <id> --turn-id <id> --out <file> [--findings <file>]
//        [--completion-event <saved thread/read JSON>]; deliverable ends with
//        FINAL <one-time token> for a managed Codex code review, otherwise
//        FINAL <one-time token> <start tree> <worker ID> <session ID> <turn ID> completed
//        helpers.mjs <orchDir> accepted <name> --report <helper-final.json>
//        helpers.mjs <orchDir> abandoned <name> --reason <why this review was superseded or stopped> [--if-registration <fingerprint>]
//        helpers.mjs <orchDir> stopped <name> [--grace-seconds <n, default 10>] [--owner <writer> --owner-token <token>]
//        (another writer's scratch stack: once its writer lease ended or its TTL passed, still with its owner token)
//        helpers.mjs <orchDir> hand <stack> --to <guide>
//        helpers.mjs <orchDir> unhand <stack>
//        helpers.mjs <orchDir> status [--idle-minutes <n, default 5>] [--now <iso>] [--e2e-lock-dir <dir>]
//
// `pid` records processes a helper started (dev servers, app stacks); the
// helper records its own. Pass `--group` only for a process the helper spawned
// detached, so it leads its own process group. `stopped` ends every recorded
// process that is still alive and ours (SIGTERM, then SIGKILL after the grace)
// and records the helper stopped only when none is left; otherwise it prints
// `ALIVE <name> <pids>` and exits 1. A whole group is signalled only for a
// `--group` pid whose process group id still equals the pid; any other pid is
// signalled alone. A pid of 1 or lower, this process or its parent is never
// recorded or signalled, and neither is a pid the system says is not ours
// (EPERM). A recorded pid can be reused, even by one of the user's own apps,
// so `pid` stores each process's start time and command (`ps -o
// lstart=,command=`), refusing one it cannot read, and every signal re-reads
// them first: a pid whose identity differs, cannot be read, or was never
// recorded is treated as not ours and never signalled, alone or as a group.
// `stopped` also refuses, before ending anything, a helper that owns a standing
// duty on the fleet board (board.mjs `duty`): it prints `OWNS <duty>` and exits
// 1 until the duty has another owner. Main's post-merge health once went
// unwatched for an hour after its watcher was stopped with no replacement.
// `hand` marks a running app stack (a worktree path, port or URL) as handed to
// a human QA guide; `start --stack` on a handed stack exits 1, so a rerun that
// toggles flags or moves data launches its own stack. `start` also refuses a
// helper when the launch-time rulings lookup fails. Reviewers, verifiers and
// critics look up review rulings; other helpers look up worker rulings.
//
// `status` reconciles terminal PR helpers from their records, then prints
// `STOP`, `ORPHAN`, `LEFTOVER` or `UNKNOWN` with owner and ticket where recorded.
// lines, then `helpers: <active> active, <stop> to stop, <orphans> orphaned`,
// and exits 1 when any helper should be stopped or left processes running.

import { recordRun, runIdentity } from "./run-ledger.mjs";
import { capturedJson, capturedJsonDocuments } from "../../vibe/scripts/captured-json.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { advisoryCriticQuestions, boundReviewContext } from "../../handoff/scripts/review-context.mjs";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { captureOwnedDockerResources, defaultLockDir, readHolder, removeOwnedDockerResources, sameWorktreeEntry } from "../../vibe/scripts/e2e-lock.mjs";
import { readProcessIdentity } from "../../../shared/process-identity.mjs";
import { criticCaptureGaps } from "../../vibe/scripts/required-visual-qa.mjs";
import { criticFindings, managedFindingsRecord, recordAcceptedCritic } from "../../vibe/scripts/visual-critic-evidence.mjs";
import { EVENT_PREFIX } from "../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs";
import { reclaimStaleLock } from "./chat-binding.mjs";
import { sameSource, sourceIdentity, validSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { git, readSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { deferredPolicyAdvisory } from "../../vibe/scripts/policy-advisory-deferred.mjs";
import { agentFrontmatterName } from "../../vibe/scripts/agent-frontmatter.mjs";
import { evidenceArray, evidenceFingerprint, evidenceObject, expectEvidence, readEvidence } from "../../handoff/scripts/handoff-evidence.mjs";
import { recordReviewRegistration } from "../../handoff/scripts/code-review-pass.mjs";
import { isCodeReviewRole } from "../../handoff/scripts/code-review-roles.mjs";
import { graphAliases } from "../../handoff/scripts/mcp-tool-names.mjs";
import { promptProblems } from "./skill-freshness.mjs";
import { LoadBasis, loadedSkillEvidence } from "../../vibe/scripts/loaded-skill.mjs";
import { vibeRoot } from "../../../shared/vibe-install.mjs";

import { requireLaunchRulings } from "./rulings-lookup.mjs";
import { exportScratchProof, prepareScratchLease, reconcileExpiredScratchHelpers, registerScratchProgram, renewScratchLease,
  runScratchStack, scratchLeaseTerminal, validScratchTtl } from './scratch-cleanup.mjs';
import { exportProofSession } from '../../vibe/scripts/session-record.mjs';
import { failScript } from "../../vibe/scripts/provider.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const LEDGER = "helpers.json";
const STACKS = "#stacks";
const DEFAULT_IDLE_MINUTES = 5;
const DEFAULT_GRACE_SECONDS = 10;
const POLL_MS = 200;
const LEDGER_WAIT_MS = 30_000;
const ENDINGS = new Set(["pr-terminal"]);
const FINAL_KINDS = new Set(["reviewer", "verifier", "critic"]);

/** Code reviews describe the tree registered at launch. Visual critics certify the live head. */
function codeReviewHelper(helper) {
  return (helper.kind === "reviewer" || helper.kind === "verifier") && isCodeReviewRole(helper.role);
}
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The helper writes this exact last line only after its deliverable is complete. */
export function finalMarker(helper, completion) {
  if (helper.managedFinal) return `FINAL ${helper.finalToken}`;
  return `FINAL ${helper.finalToken} ${helper.source.treeSha256} ${helper.workerId} ${completion.sessionId} ${completion.turnId} completed`;
}

/** Read the same regular-file bytes that the named helper registers as a launch input. */
export function readHelperInput(file) {
  const fingerprint = evidenceFingerprint(file);
  const bytes = readFileSync(fingerprint.path);
  if (createHash("sha256").update(bytes).digest("hex") !== fingerprint.sha256) throw new Error("Reviewer input changed while reading");
  return { fingerprint, text: bytes.toString("utf8") };
}

/** Strip the exact FINAL last line and preserve everything before it for the owning parser. */
export function finalBodyLines(text, helper, completion, eventText) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (helper.kind === "critic" && helper.role === "visual-qa-critic" && helper.loadedSkill?.runtime === "claude" && eventText) {
    // The native Claude result attests to the exact report path and turn without a token in the worker's message.
    let result;
    try { result = JSON.parse(eventText); } catch { /* The existing FINAL route still accepts its completion format. */ }
    if (result?.type === "result" && result.subtype === "success" && result.is_error === false &&
        result.session_id === helper.workerId && result.session_id === completion.sessionId && result.uuid === completion.turnId &&
        Array.isArray(result.permission_denials) && result.permission_denials.length === 0 &&
        lines.length === 1 && path.isAbsolute(lines[0]) && typeof result.result === "string" &&
        result.result.trim() === lines[0]) return lines;
  }
  if (lines.pop() !== finalMarker(helper, completion)) throw new Error("helper deliverable lacks its exact FINAL marker");
  return lines;
}

/**
 * A managed Codex visual-qa-critic returns its result inline, and its launcher writes the head-bound findings file
 * from that result. Bind the file's fingerprint only when its JSON is exactly the record the inline result gives.
 */
function managedCriticFindings(helper, lines, input, warn = () => {}) {
  if (helper.kind !== "critic" || helper.role !== "visual-qa-critic" || helper.loadedSkill?.runtime !== "codex") {
    throw new Error("only a managed Codex visual-qa-critic names its findings file at finalization");
  }
  const body = (lines.at(-1)?.startsWith(EVENT_PREFIX) ? lines.slice(0, -1) : lines).join("\n").replace(/^\uFEFF/, "");
  let result, recorded;
  try { result = advisoryCriticQuestions(capturedJson(body), helper.reviewCriteria); } catch { result = null; }
  try { recorded = JSON.parse(input.text); } catch { recorded = null; }
  if (!result || !isDeepStrictEqual(recorded, managedFindingsRecord({ ...result, head: helper.source?.head }))) {
    throw new Error("managed critic findings differ from its finalized result");
  }
  for (const warning of result.reviewWarnings ?? []) warn(`${helper.role}: ${warning}`);
  return input.fingerprint;
}

/** Capture gaps that readiness and the merge guard would refuse, while the critic can still capture them. Never blocks. */
function captureWarnings(helper, findings, head) {
  try {
    return criticCaptureGaps(findings.path, helper.worktree, head, (...args) => git(helper.worktree, args))
      .map(gap => `${helper.role}: ${gap}; capture it before accepting this report, or the merge guard will refuse it`);
  } catch (error) { return [`${helper.role}: the captures could not be checked (${error.message.split("\n")[0]})`]; }
}

/** Relative briefs belong to the orchestration directory and may link to a shared brief. */
export function resolveHelperBrief(orchDir, brief) {
  return realpathSync(path.resolve(orchDir, brief));
}

/** Every saved page must belong to the named thread. At least one must confirm the exact completed turn. */
export function completionEventProblem(event, completion, worktree, requireCheckout = true) {
  let pages;
  try { pages = typeof event === "string" ? capturedJsonDocuments(event) : [event]; }
  catch { return "invalid App Server thread/read completion evidence: expected complete JSON object pages with no trailing output"; }
  if (pages.some((page) => !page || typeof page !== "object" || Array.isArray(page))) {
    return "invalid App Server thread/read completion evidence: expected complete JSON object pages with no trailing output";
  }
  const unconfirmed = "runtime did not confirm the named completed turn";
  let confirmed = false;
  let checkoutConfirmed = false;
  for (const page of pages) {
    const thread = page?.thread ?? page;
    if (worktree && thread?.cwd !== undefined) {
      try { if (realpathSync(thread.cwd) !== realpathSync(worktree)) return "runtime completion checkout differs from helper worktree"; }
      catch { return "runtime completion checkout cannot be resolved"; }
      checkoutConfirmed = true;
    }
    if (thread?.id !== completion.sessionId || (thread.turns !== undefined && !Array.isArray(thread.turns))) return unconfirmed;
    for (const turn of thread.turns ?? []) {
      if (turn?.id !== completion.turnId) continue;
      if (turn.status !== "completed") return unconfirmed;
      confirmed = true;
    }
  }
  if (worktree && requireCheckout && !checkoutConfirmed) return "runtime completion did not confirm the checkout";
  return confirmed ? null : unconfirmed;
}

/**
 * Verify the completed transition against the inputs and source read for this operation, and return the exact accepted
 * bytes. `stopping` an accepted helper ends its record: the source it reviewed may have moved on or gone, and its agent
 * definition may have been uninstalled, but its report, deliverable and completion evidence must be the accepted ones.
 */
export function verifiedFinalReport(helper, reportFile, readInput = readEvidence, readSource, { stopping = false } = {}) {
  if (!helper?.startedAt || !helper.worktree || !helper.finalToken || !helper.requiresFinal || !reportFile) throw new Error("helper needs a registered worktree and final report");
  if (helper.abandonedAt) throw new Error("an abandoned helper cannot finalize or accept a report");
  if (helper.stoppedAt && !helper.acceptedAt) throw new Error("a stopped helper cannot finalize or accept a report");
  const record = readInput(reportFile, helper.report ?? helper.finalReport);
  if (!helper.finalizedAt || helper.finalReportPath !== record.fingerprint.path) throw new Error("helper FINAL token was not consumed for this report");
  if (!helper.report && !helper.finalReport) throw new Error("helper lacks a finalized report fingerprint");
  const report = evidenceObject(record);
  if (report.helper !== helper.name || report.token !== helper.finalToken || report.status !== "FINAL") throw new Error("helper report is not its final deliverable");
  if (report.workerId !== helper.workerId) throw new Error("helper report names another worker");
  if (!report.completion?.sessionId || !report.completion?.turnId) throw new Error("helper report lacks completed session and turn identity");
  if (helper.loadedSkill?.runtime === "codex" && helper.workerId !== report.completion.sessionId) throw new Error("runtime did not confirm the registered helper thread");
  const capabilities = readInput(helper.capabilities.path, helper.capabilities);
  if (!(stopping && !existsSync(helper.agentDefinition.path))
    && !isDeepStrictEqual(readInput(helper.agentDefinition.path).fingerprint, helper.agentDefinition)) throw new Error("helper canonical agent definition changed");
  if (helper.kind === "critic" && helper.loadedSkill?.runtime === "codex" && report.findings && !report.completionEvidence) throw new Error("native critic needs runtime completion evidence");
  const completionEvent = report.completionEvidence && readInput(report.completionEvidence.path, report.completionEvidence);
  const deliverable = readInput(report.deliverable.path, report.deliverable);
  const lines = finalBodyLines(deliverable.text, helper, report.completion, completionEvent?.text);
  if (completionEvent && !usesClaudeCriticResult(deliverable.text, lines, helper)) {
    const checkout = stopping && !existsSync(helper.worktree) ? null : helper.worktree;
    const problem = completionEventProblem(completionEvent.text, report.completion, checkout, helper.kind === "critic" && helper.loadedSkill?.runtime === "codex");
    if (problem) throw new Error(problem);
  }
  const findings = criticFindings(helper, lines)
    ?? (report.findings ? managedCriticFindings(helper, lines, readInput(report.findings.path)) : null);
  if (findings && (findings.path !== report.findings?.path || findings.sha256 !== report.findings?.sha256)) throw new Error("visual critic findings changed since finalization");
  const codeReview = codeReviewHelper(helper);
  if (codeReview && (!validSourceIdentity(helper.source) || !sameSource(report.source ?? {}, helper.source))) {
    throw new Error("helper report source differs from review start");
  }
  if (helper.managedFinal && helper.acceptedAt && !sameSource(helper.source, helper.acceptedSource ?? {})) {
    throw new Error("managed reviewer acceptance lacks its verified launch source");
  }
  // Transitions record the live revision for the lock even when the review describes an earlier tree.
  const needsCurrent = !stopping && !codeReview;
  const current = needsCurrent || (readSource && (!stopping || existsSync(helper.worktree)))
    ? (readSource ?? sourceIdentity)(helper.worktree) : null;
  if (needsCurrent) {
    if (!sameSource(helper.source ?? {}, current)) throw new Error("helper source changed since start");
    if (!sameSource(report.source ?? {}, current)) throw new Error("helper report is stale for the current source");
  }
  return { report, record, capabilities, deliverable, lines };
}

function usesClaudeCriticResult(text, lines, helper) {
  return helper.loadedSkill?.runtime === "claude" && helper.kind === "critic" && lines.length === 1 && text.trim() === lines[0];
}

/** Diagnostic for existing callers that only need the final-report verdict. */
export function finalReportProblem(helper, reportFile) {
  try { verifiedFinalReport(helper, reportFile); return null; }
  catch (error) { return error.message; }
}

/** Helpers to stop: accepted more than `idleMinutes` before `now` and never recorded stopped. */
export function stopCandidates(ledger, now, idleMinutes = DEFAULT_IDLE_MINUTES) {
  return helperEntries(ledger)
    .filter(([, helper]) => helper.acceptedAt && !helper.stoppedAt && now - Date.parse(helper.acceptedAt) > idleMinutes * 60_000)
    .map(([name, helper]) => ({ name, minutes: Math.floor((now - Date.parse(helper.acceptedAt)) / 60_000), brief: helper.brief ?? null }));
}

/** Stopped helpers whose recorded processes still run. Stopped QA agents once left dev servers running for 13 to 16 hours on a loaded machine. */
export function orphans(ledger, alive = isAlive, identityOf = readIdentity) {
  return helperEntries(ledger)
    .filter(([, helper]) => helper.stoppedAt)
    .map(([name, helper]) => ({ name, pids: (helper.pids ?? []).filter((pid) =>
      alive(pid) && helper.identities?.[pid] && identityOf(pid) === helper.identities[pid]) }))
    .filter((helper) => helper.pids.length > 0);
}

/**
 * Live recorded identity still pending; a reused PID is foreign, while an unreadable one refuses cleanup.
 * A process that exits between the liveness probe and the identity read is gone, not unreadable: a stopped
 * helper's killed child was reported ALIVE once its reaping fell in that window (a loaded root run).
 */
export function pendingRecordedProcess(target, alive = isAlive, identityOf = readIdentity) {
  if (!alive(target.pid)) return false;
  if (!target.identity) return true;
  const current = identityOf(target.pid);
  if (!current) return alive(target.pid);
  return current === target.identity;
}

/** Pending private e2e cleanup records remain visible until their owned resource reconciliation succeeds. */
export function pendingE2eCleanups(lockDir = defaultLockDir(),
  { alive = isAlive, identityOf = readIdentity, holderOf = readHolder } = {}) {
  const dir = path.dirname(lockDir);
  let names;
  try { names = readdirSync(dir).filter((name) => /^e2e-cleanup-[a-zA-Z0-9_-]+\.json$/.test(name)); }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  return names.map((name) => {
    let record;
    try {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular record");
      record = JSON.parse(readFileSync(file, "utf8"));
    } catch { record = {}; }
    if (record.state === "complete") return null;
    const owner = record.owner ?? {};
    const holder = holderOf(lockDir);
    const isCurrentRun = Number.isSafeInteger(owner.pid) && typeof owner.token === "string"
      && typeof owner.identity === "string" && owner.identity !== ""
      && name === `e2e-cleanup-${owner.token}.json`
      && alive(owner.pid) && identityOf(owner.pid) === owner.identity
      && holder?.pid === owner.pid && holder?.token === owner.token && holder?.identity === owner.identity;
    if (isCurrentRun) return null;
    const ownerName = owner.name ?? owner.writer ?? (path.basename(owner.worktree ?? "") || "unknown");
    const ticket = owner.ticket ?? /iss[-_](\d+)/i.exec(owner.worktree ?? "")?.[0]?.toUpperCase().replace("_", "-") ?? "unknown";
    return `LEFTOVER ${name} owner ${ownerName} ticket ${ticket}: pending e2e cleanup for ${record.project ?? "unknown project"}`;
  }).filter(Boolean);
}

/** Whether endProcesses may signal a pid: kill(-1) reaches every process the user owns and kill(0) the caller's own group. */
export function safePid(pid) {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
}

/** Parses recorded pids, refusing anything that is not an integer above 1. */
export function parsePids(texts) {
  const pids = texts.map(Number);
  if (pids.length === 0 || !pids.every((pid) => Number.isSafeInteger(pid) && pid > 1)) {
    throw new Error("pid needs one or more process ids above 1.");
  }
  return pids;
}

/** `alive`, `gone`, or `foreign` when the process exists but is not ours (EPERM). */
export function probe(pid, kill = defaultKill) {
  try {
    kill(pid, 0);
    return "alive";
  } catch (error) {
    return error?.code === "EPERM" ? "foreign" : "gone";
  }
}

/** Whether a process exists, ours or not. */
export function isAlive(pid) {
  return probe(pid) !== "gone";
}

/** The shared process-birth fingerprint, preserved under the helper module's existing API name. */
export const readIdentity = readProcessIdentity;

/** The process group id of `pid`, or null when it cannot be read. */
export function readGroupId(pid) {
  const result = spawnSync("ps", ["-o", "pgid=", String(pid)], { encoding: "utf8" });
  const group = Number(result.stdout?.trim());
  return result.status === 0 && Number.isSafeInteger(group) ? group : null;
}

/**
 * Ends `targets` ({ pid, group, identity }), SIGKILLs what outlives the
 * grace, and returns the pids still alive and ours. Unsafe and foreign pids
 * are never signalled; a pid is ours only while `identityOf` still returns
 * the identity recorded for it. `kill`, `groupOf` and `identityOf` are
 * injectable so tests can check every decision without sending a real signal.
 */
export async function endProcesses(targets, graceSeconds = DEFAULT_GRACE_SECONDS, { kill = defaultKill, groupOf = readGroupId, identityOf = readIdentity } = {}) {
  const owned = targets.filter((target) => safePid(target.pid));
  const same = (target) => typeof target.identity === "string" && target.identity !== "" && identityOf(target.pid) === target.identity;
  const live = () => owned.filter((target) => probe(target.pid, kill) === "alive" && same(target));
  const signal = (target, name) => {
    const { pid, group } = target;
    // Checked again here so no edit to the filter above can ever reach kill(-1).
    if (!(pid > 1)) return;
    // Re-read right before the signal: the pid may have been reused since the last check.
    if (!same(target)) return;
    const wholeGroup = group === true && groupOf(pid) === pid;
    try {
      kill(wholeGroup ? -pid : pid, name);
    } catch {
      // Already gone.
    }
  };
  for (const target of live()) signal(target, "SIGTERM");
  const deadline = Date.now() + graceSeconds * 1000;
  while (live().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  for (const target of live()) signal(target, "SIGKILL");
  const killDeadline = Date.now() + 2000;
  while (live().length > 0 && Date.now() < killDeadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return live().map((target) => target.pid);
}

function defaultKill(pid, name) {
  process.kill(pid, name);
}

/** Helper records in the ledger, excluding its reserved stack handoff map. */
export function helperEntries(ledger) {
  return Object.entries(ledger).filter(([name]) => name !== STACKS);
}

function currentPrState(repo, pr) {
  const result = spawnSync("gh", ["pr", "view", String(pr), "--repo", repo, "--json", "state,mergedAt"],
    { encoding: "utf8", timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error("PR state could not be read; owned stack retained.");
  const value = capturedJson(result.stdout);
  return value.mergedAt || ["CLOSED", "MERGED"].includes(value.state) ? "terminal" : "open";
}

/** Reconcile only terminal PR helpers recorded with a matching owner and resource witness. */
export async function reconcileTerminalHelpers(ledger, { prState = currentPrState, end = endProcesses,
  cleanup = removeOwnedDockerResources, alive = isAlive, identityOf = readIdentity } = {}) {
  const findings = [];
  let changed = false;
  for (const [name, helper] of helperEntries(ledger)) {
    if (helper.stoppedAt || helper.ending !== "pr-terminal") continue;
    const label = `${name} owner ${helper.owner ?? "unknown"} ticket ${helper.ticket ?? "unknown"}`;
    if (helper.kind === 'scratch') {
      findings.push(`LEFTOVER ${label}: scratch cannot use pr-terminal cleanup`);
      continue;
    }
    if (!helper.owner || !helper.ticket || !helper.repo || !helper.pr) {
      findings.push(`LEFTOVER ${label}: missing ending or ownership record`);
      continue;
    }
    let state;
    try { state = await prState(helper.repo, helper.pr); }
    catch { findings.push(`UNKNOWN ${label}: PR state unavailable`); continue; }
    if (state !== "terminal") continue;
    changed = true;
    const groups = new Set(helper.groups ?? []);
    const targets = (helper.pids ?? []).map((pid) => ({ pid, group: groups.has(pid), identity: helper.identities?.[pid] }));
    try {
      if (helper.project && helper.dockerResources?.project !== helper.project) {
        throw new Error("Compose resources and creation witnesses were not recorded.");
      }
      const survivors = await end(targets);
      if (survivors.length || targets.some((target) => pendingRecordedProcess(target, alive, identityOf))) {
        throw new Error("recorded process remains or changed identity");
      }
      if (helper.dockerResources) cleanup(helper.dockerResources);
      helper.stoppedAt = new Date().toISOString();
      helper.cleanupError = undefined;
    } catch (error) {
      helper.cleanupError = error instanceof Error ? error.message : String(error);
      findings.push(`LEFTOVER ${label}: ${helper.cleanupError}`);
    }
  }
  return { ledger, findings, changed };
}

/** Read the helper ledger, returning an empty ledger before its first write. */
export function read(orchDir) {
  const file = path.join(orchDir, LEDGER);
  return existsSync(file) ? evidenceObject(readEvidence(file)) : {};
}

/** Resolve the current process before reading any source that depends on this grant. */
function ledgerProcess() {
  const identity = readIdentity(process.pid);
  if (!identity) throw new Error('helper ledger process identity is unreadable');
  return { pid: process.pid, identity };
}

/** Acquire a private program ledger lock (`helpers.lock` unless `file` names another) and return its identity-checked release callback. */
export async function acquireLedgerLock(orchDir, options) {
  return acquireForProcess(orchDir, ledgerProcess(), options);
}

/** Reuse our verified process identity, but issue a fresh release token for every grant. */
async function acquireForProcess(orchDir, processOwner, { waitMs = LEDGER_WAIT_MS, clock = Date.now, onWait, file = 'helpers.lock' } = {}) {
  const dir = path.join(orchDir, file);
  const owner = { ...processOwner, token: randomUUID() };
  const readOwner = () => {
    try { return readFileSync(path.join(dir, 'owner.json'), 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const stat = statSync(dir, { throwIfNoEntry: false });
      return stat ? `uninitialized:${stat.dev}:${stat.ino}:${stat.ctimeMs}` : '';
    }
  };
  const deadline = clock() + waitMs;
  while (clock() < deadline) {
    try {
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
      return () => {
        try {
          const saved = JSON.parse(readFileSync(path.join(dir, 'owner.json'), 'utf8'));
          if (saved.token === owner.token) rmSync(dir, { recursive: true });
        } catch { /* Another owner keeps its lock. */ }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // Even a peer that releases before its identity check invalidates pre-lock preparation.
      onWait?.();
      const seen = readOwner();
      if (!seen) continue;
      let saved;
      try { saved = JSON.parse(seen); } catch { saved = null; }
      if (saved?.identity && readIdentity(saved.pid) === saved.identity
        || !saved && Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) < 60_000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      reclaimStaleLock(dir, seen, { read: readOwner, remove: lock => rmSync(lock, { recursive: true }) });
    }
  }
  throw new Error('helper ledger lock remained active; ownership record was not overwritten');
}

/** A cheap witness binds the checked bytes and path across the worktree read and ledger acquisition. */
function evidenceVersion(file) {
  const { dev, ino, size, ctimeNs, mtimeNs } = lstatSync(file, { bigint: true });
  return [realpathSync(file), dev, ino, size, ctimeNs, mtimeNs];
}

/** Read reviewer launch inputs before capturing the worktree the new helper will review. */
function prepareReviewerStart(orchDir, values, readInput, rememberVersion) {
  const runtime = values.runtime ?? "claude";
  const workerId = values["worker-id"];
  const pluginRoot = vibeRoot(values.worktree);
  const loadedSkill = loadedSkillEvidence(workerId, runtime, pluginRoot, "fleet-orchestrator", LoadBasis.InstalledAtSpawn);
  // Briefs may be symlinks. Bind the requested path and the bytes read from its resolved target.
  const requestedBrief = path.resolve(orchDir, values.brief);
  rememberVersion(requestedBrief);
  const briefPath = resolveHelperBrief(orchDir, values.brief);
  rememberVersion(briefPath);
  const bytes = readFileSync(briefPath);
  const reviewCriteria = boundReviewContext(bytes.toString("utf8"), values.worktree, orchDir, values.ticket, { ticketless: values.kind === "critic" && values.role === "visual-qa-critic" });
  const problems = promptProblems({ loadedSkill }, bytes.toString("utf8"), { reviewSource: true, actorId: workerId, pluginRoot, worktree: values.worktree });
  if (problems.length) throw new Error(problems.join("; "));
  const capabilities = readInput(values.capabilities);
  graphAliases(evidenceArray(capabilities));
  const definition = readInput(values["agent-definition"]);
  if (agentFrontmatterName(definition.text) !== values.role) throw new Error("canonical agent definition does not name the requested role");
  return { workerId, role: values.role, agentDefinition: definition.fingerprint, capabilities: capabilities.fingerprint, loadedSkill, reviewCriteria,
    ...(runtime === "codex" ? { briefEvidence: { path: briefPath, sha256: createHash("sha256").update(bytes).digest("hex") } } : {}) };
}

/** A new helper may reserve a Compose project only if Docker reports no resources in it. */
function requireEmptyProject(project) {
  const existing = captureOwnedDockerResources({ project });
  if (existing.containers.length || existing.volumes.length || existing.networks.length) {
    throw new Error("The requested Docker project has existing resources; it is not this helper's.");
  }
}

/** Prepare source and evidence before locking. The locked transition checks the registration and file versions. */
function prepareTransition(action, entry, values, orchDir, readAcceptance) {
  const versions = new Map();
  function rememberVersion(file) {
    if (!versions.has(file)) versions.set(file, evidenceVersion(file));
  }
  function verifyVersion(file, version) {
    if (!isDeepStrictEqual(version, evidenceVersion(file))) throw new Error("helper evidence changed during verification");
  }
  const inputs = new Map();
  function readInput(file, expected) {
    if (!inputs.has(file)) {
      rememberVersion(file);
      inputs.set(file, readHelperInput(file));
    }
    return expectEvidence(inputs.get(file), expected, file);
  }
  let revision;
  function readSource(worktree) {
    const source = sourceIdentity(worktree);
    revision = { worktree, head: source.head };
    return source;
  }
  let result;
  let readLease;
  try {
    if (action === "final") {
      if (!entry?.startedAt || entry.abandonedAt || entry.stoppedAt || entry.finalizedAt || !entry.worktree || !entry.requiresFinal || !values.deliverable || !values.out
        || !values["session-id"] || !values["turn-id"]) throw new Error("final needs an active helper, worktree, deliverable, completed session/turn and output file");
      const completion = { sessionId: values["session-id"], turnId: values["turn-id"] };
      const nativeCritic = entry.kind === "critic" && entry.loadedSkill?.runtime === "codex";
      if (entry.loadedSkill?.runtime === "codex" && completion.sessionId !== entry.workerId) throw new Error("runtime did not confirm the registered helper thread");
      const event = values["completion-event"] ? readInput(values["completion-event"]) : null;
      const deliverable = readInput(values.deliverable);
      const lines = finalBodyLines(deliverable.text, entry, completion, event?.text);
      const reviewWarnings = [];
      let findings = criticFindings(entry, lines);
      if (values.findings) {
        if (findings) throw new Error("--findings is only for a critic whose deliverable returns its result inline");
        findings = managedCriticFindings(entry, lines, readInput(values.findings), warning => reviewWarnings.push(warning));
      }
      if (findings) rememberVersion(findings.path);
      // A native critic's findings file is accepted evidence, so its completed turn must be shown.
      if (nativeCritic && findings && !event) throw new Error("native critic needs runtime completion evidence");
      if (event && !usesClaudeCriticResult(deliverable.text, lines, entry)) {
        const problem = completionEventProblem(event.text, completion, entry.worktree, nativeCritic);
        if (problem) throw new Error(problem);
      }
      const current = readSource(entry.worktree);
      const codeReview = codeReviewHelper(entry);
      if (!codeReview && !sameSource(entry.source ?? {}, current)) throw new Error("helper source changed since start");
      if (findings) reviewWarnings.push(...captureWarnings(entry, findings, current.head));
      result = { helper: entry.name, token: entry.finalToken, status: "FINAL", workerId: entry.workerId, source: codeReview ? entry.source : current,
        completion, ...(findings ? { findings } : {}), ...(reviewWarnings.length ? { reviewWarnings } : {}),
        ...(event ? { completionEvidence: event.fingerprint } : {}), deliverable: deliverable.fingerprint };
    } else if (action === "accepted" || (action === "stopped" && entry?.acceptedAt && !entry.abandonedAt)) {
      // Older records can carry both timestamps. Recorded abandonment already permits cleanup.
      const reportFile = action === "accepted" ? values.report : entry.report?.path;
      if (action === "stopped" && (!reportFile || !isDeepStrictEqual(readInput(reportFile).fingerprint, entry.report))) {
        throw new Error("helper final report changed after acceptance");
      }
      const acceptance = action === "accepted" && entry?.managedFinal && !entry.acceptedAt && reportFile
        ? readAcceptance(entry.worktree, reportFile) : null;
      const acceptedSource = acceptance?.source;
      if (acceptedSource) {
        versions.set(reportFile, acceptance.reportVersion);
        if (!sameSource(entry.source, acceptedSource)) {
          throw new Error(`${entry.role}: registered review source differs from the current source`);
        }
        revision = { worktree: entry.worktree, head: acceptedSource.head };
      }
      const { record, report } = verifiedFinalReport(entry, reportFile, readInput, acceptedSource ? undefined : readSource,
        { stopping: action === "stopped" });
      if (acceptance) verifyVersion(reportFile, acceptance.reportVersion);
      result = { fingerprint: record.fingerprint, report, acceptedSource };
    } else if (action === "start") {
      const reviewer = FINAL_KINDS.has(values.kind) ? prepareReviewerStart(orchDir, values, readInput, rememberVersion) : {};
      if (values.project && values.worktree) requireEmptyProject(values.project);
      if (values.kind === "scratch") readLease = prepareScratchLease(orchDir, values.owner, values.worktree, values.ticket,
        values["carried-lease"] === undefined ? undefined : JSON.parse(values["carried-lease"]));
      result = { ...reviewer, ...(values.worktree ? { worktree: path.resolve(values.worktree), source: readSource(values.worktree) } : {}) };
    }
  } catch (error) {
    return () => { throw error; };
  }
  return () => {
    // Scratch leases belong to a private Git directory. Resolve it with HEAD in the same bounded read.
    if (revision) {
      const args = ["rev-parse", "HEAD"];
      if (readLease) args.push("--absolute-git-dir");
      const [head, ...directory] = git(revision.worktree, args, { timeout: 1000 }).split("\n");
      if (head !== revision.head) throw new Error("helper HEAD changed during verification");
      if (readLease) result.writerLease = readLease(directory.join("\n"));
    }
    for (const [file, version] of versions) verifyVersion(file, version);
    return result;
  };
}

/** PID and resource updates are independent of final evidence. Cleanup reads them from the locked entry. */
function preparationRecord(action, entry) {
  if (action === "start" || !entry) return entry;
  const { pids, groups, identities, dockerResources, ...registration } = entry;
  return registration;
}

/** After real contention, release the grant and reread all inputs within the original wait budget. */
async function lockWithFreshSource(orchDir, prepare) {
  if (!prepare) return { releaseLedger: await acquireLedgerLock(orchDir) };
  const processOwner = ledgerProcess();
  let waitMs = LEDGER_WAIT_MS;
  while (true) {
    const checkedInput = prepare();
    const started = Date.now();
    let collided = false;
    const releaseLedger = await acquireForProcess(orchDir, processOwner, { waitMs, onWait: () => { collided = true; } });
    if (!collided) return { releaseLedger, checkedInput };
    releaseLedger();
    waitMs -= Date.now() - started;
  }
}

/** Identify a registration without putting its one-time FINAL token in a child process's arguments. */
export function registrationFingerprint(helper) {
  return createHash("sha256").update(helper.finalToken).digest("hex");
}

/** Atomically replace the private helper ledger. */
export function write(orchDir, ledger) {
  const file = path.join(orchDir, LEDGER);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

/** Standing duties on the fleet board (board.json) that `name` owns. */
export function ownedDuties(orchDir, name) {
  const file = path.join(orchDir, "board.json");
  const duties = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).duties ?? {} : {};
  return Object.entries(duties).filter(([, duty]) => duty?.owner === name).map(([duty]) => duty);
}

function requireName(action, name) {
  if (!name) {
    throw new Error(`${action} needs a name.`);
  }
  if (name === STACKS) {
    throw new Error(`${name} is reserved.`);
  }
  return name;
}

async function main(argv) {
  const [workDir, action, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      brief: { type: "string" },
      stack: { type: "string" },
      to: { type: "string" },
      "idle-minutes": { type: "string" },
      "grace-seconds": { type: "string" },
      group: { type: "boolean" },
      now: { type: "string" },
      owner: { type: "string" }, ticket: { type: "string" }, repo: { type: "string" }, pr: { type: "string" },
      "owner-token": { type: "string" },
      ending: { type: "string" }, project: { type: "string" },
      "ttl-seconds": { type: "string" },
      "compose-file": { type: "string" },
      "e2e-lock-dir": { type: "string" },
      worktree: { type: "string" }, report: { type: "string" },
      kind: { type: "string" }, research: { type: "boolean" },
      "worker-id": { type: "string" }, capabilities: { type: "string" },
      role: { type: "string" }, "agent-definition": { type: "string" }, "review-pass": { type: "string" },
      "managed-final": { type: "boolean" },
      deliverable: { type: "string" }, out: { type: "string" }, "session-id": { type: "string" }, "turn-id": { type: "string" },
      "completion-event": { type: "string" }, findings: { type: "string" }, runtime: { type: "string" },
      reason: { type: "string" }, "if-registration": { type: "string" },
      "carried-lease": { type: "string" }, "postgres-settings": { type: "string" },
      container: { type: "string", multiple: true }, volume: { type: "string", multiple: true }, network: { type: "string", multiple: true },
    },
  });
  if (!workDir || !["start", "pid", "resources", "final", "accepted", "abandoned", "stopped", "hand", "unhand", "status", "scratch-run", "scratch-renew", "proof-session"].includes(action)) {
    throw new Error("Usage: helpers.mjs <orchDir> start <name> [--kind reviewer|verifier|critic --brief <file> --worktree <dir> --worker-id <thread> --role <name> --agent-definition <file> --capabilities <file> [--runtime claude|codex]] | final|accepted|stopped|pid|resources|hand|unhand <name> | status");
  }
  const orchDir = resolveWorkDir(workDir).dir;
  if (action === 'proof-session') {
    if (!values.worktree) throw new Error('proof-session needs --worktree');
    const proof = values.owner || values.ticket
      ? exportScratchProof(orchDir, { owner: values.owner, ticket: values.ticket, worktree: values.worktree })
      : exportProofSession(values.worktree);
    process.stdout.write(JSON.stringify(proof) + '\n');
    return 0;
  }
  if (action === 'scratch-run') {
    const name = positionals[0];
    if (!name || !values.owner || !values.ticket || !values.worktree || !values["compose-file"]) {
      throw new Error('Usage: helpers.mjs <orchDir> scratch-run <name> --owner <writer> --ticket <slug> --worktree <dir> --ttl-seconds <60..86400> --compose-file <file>');
    }
    const result = runScratchStack({ orchDir, name, owner: values.owner, ticket: values.ticket,
      worktree: values.worktree, ttlSeconds: Number(values["ttl-seconds"]), composeFile: values["compose-file"],
      carriedLease: values["carried-lease"] });
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  }
  if (action === 'scratch-renew') {
    if (!positionals[0]) throw new Error('Usage: helpers.mjs <orchDir> scratch-renew <name> --owner-token <token> --ttl-seconds <60..86400>');
    const renewed = await renewScratchLease(orchDir, { name: positionals[0], ownerToken: values["owner-token"], ttlSeconds: Number(values["ttl-seconds"]) });
    process.stdout.write(JSON.stringify(renewed) + '\n');
    return 0;
  }
  const checksSource = ["start", "final", "accepted", "stopped"].includes(action);
  const registered = checksSource ? read(orchDir)[positionals[0]] : undefined;
  // Preserve the report version seen before hashing and the source seen on acceptance entry across lock retries.
  let acceptance;
  const readAcceptance = (worktree, reportFile) => (acceptance ??= {
    reportVersion: evidenceVersion(reportFile),
    source: sourceIdentity(worktree),
  });
  const prepare = checksSource ? () => prepareTransition(action, registered, values, orchDir, readAcceptance) : null;
  const { releaseLedger, checkedInput } = await lockWithFreshSource(orchDir, prepare);
  try {
  const ledger = read(orchDir);
  // Another transition may have replaced this registration while Git was reading it.
  if (checksSource && !isDeepStrictEqual(preparationRecord(action, registered), preparationRecord(action, ledger[positionals[0]]))) {
    throw new Error("helper registration changed while verifying its source; retry with its current record");
  }
  if ((action === "final" || action === "accepted") && ledger[positionals[0]]?.abandonedAt) {
    throw new Error("an abandoned helper cannot finalize or accept a report");
  }
  const now = values.now ? Date.parse(values.now) : Date.now();
  const at = new Date(now).toISOString();
  if (action === "status") {
    const reconciled = await reconcileTerminalHelpers(ledger);
    if (reconciled.changed) write(orchDir, ledger);
    for (const finding of reconciled.findings) process.stdout.write(`${finding}\n`);
    const dueScratch = helperEntries(ledger).filter(([, helper]) => helper.kind === 'scratch' && !helper.stoppedAt
      && now >= Date.parse(helper.expiresAt ?? ''));
    for (const [name, helper] of dueScratch) process.stdout.write(`SCRATCH-DUE ${name} owner ${helper.owner} ticket ${helper.ticket}\n`);
    const stop = stopCandidates(ledger, now, values["idle-minutes"] === undefined ? DEFAULT_IDLE_MINUTES : Number(values["idle-minutes"]));
    for (const helper of stop) {
      const meta = ledger[helper.name];
      process.stdout.write(`STOP ${helper.name} accepted ${helper.minutes}m ago${meta.owner ? `; owner ${meta.owner} ticket ${meta.ticket ?? "unknown"}` : ""}${helper.brief ? `; relaunch from ${helper.brief}` : ""}\n`);
    }
    const left = orphans(ledger);
    for (const helper of left) {
      const meta = ledger[helper.name];
      process.stdout.write(`ORPHAN ${helper.name} ${helper.pids.join(" ")} still running${meta.owner ? `; owner ${meta.owner} ticket ${meta.ticket ?? "unknown"}` : ""}\n`);
    }
    const active = helperEntries(ledger).filter(([, helper]) => !helper.stoppedAt).length;
    const pending = pendingE2eCleanups(values["e2e-lock-dir"] ?? defaultLockDir());
    for (const finding of pending) process.stdout.write(`${finding}\n`);
    process.stdout.write(`helpers: ${active} active, ${stop.length} to stop, ${left.length} orphaned\n`);
    return stop.length + left.length + reconciled.findings.length + dueScratch.length + pending.length === 0 ? 0 : 1;
  }
  const name = requireName(action, positionals[0]);
  const stacks = ledger[STACKS] ?? {};
  if (action === "hand" || action === "unhand") {
    if (action === "hand") {
      if (!values.to) {
        throw new Error("hand needs --to <guide>.");
      }
      stacks[name] = { guide: values.to, handedAt: at };
    } else {
      delete stacks[name];
    }
    ledger[STACKS] = stacks;
    write(orchDir, ledger);
    return 0;
  }
  if (action === "start") {
    const kind = values.kind ?? "other";
    if (ledger[name] && !ledger[name].stoppedAt) throw new Error('An active helper already owns this name; keep its project record');
    if (![...FINAL_KINDS, "other", "scratch"].includes(kind)) throw new Error("helper kind must be reviewer, verifier, critic, scratch or other");
    const ttlSeconds = Number(values["ttl-seconds"]);
    if (kind === "scratch" && (!values.owner || !values.ticket || !values.worktree || !values.project
      || !validScratchTtl(ttlSeconds))) {
      throw new Error("Scratch helper needs owner, ticket, worktree, empty project and TTL of 60 to 86400 seconds.");
    }
    if (kind !== "scratch" && values["ttl-seconds"] !== undefined) throw new Error("--ttl-seconds applies only to scratch helpers.");
    if (kind === 'scratch' && values.ending) throw new Error('Scratch helpers use TTL and terminal writer lease, not pr-terminal');
    if (FINAL_KINDS.has(kind) && (!values.brief || !values.worktree || !values["worker-id"] || !values.capabilities
      || !values.role || !values["agent-definition"])) throw new Error("reviewer, verifier and critic helpers need brief, worktree, worker ID, role, agent definition and capability record");
    if (FINAL_KINDS.has(kind) && helperEntries(ledger).some(([, other]) => other.requiresFinal && other.workerId === values["worker-id"])) {
      throw new Error("review helpers cannot share a native worker identity");
    }
    const runtime = values.runtime ?? "claude";
    if (!["claude", "codex"].includes(runtime)) throw new Error("--runtime must be claude or codex");
    // A QA rerun must never change the stack a human is testing on.
    if (values.stack && stacks[values.stack]) {
      process.stderr.write(`stack ${values.stack} is handed to ${stacks[values.stack].guide}; launch this helper on its own stack\n`);
      return 1;
    }
    if (values.ending && !ENDINGS.has(values.ending)) throw new Error("Unknown --ending; use pr-terminal.");
    if (values.ending === "pr-terminal" && (!values.owner || !values.ticket || !values.repo || !values.pr)) {
      throw new Error("A PR terminal helper needs owner, ticket, repository and PR.");
    }
    if (values.project) {
      if (helperEntries(ledger).some(([other, helper]) => other !== name && helper.project === values.project && !helper.stoppedAt)) {
        throw new Error("The Docker project is already reserved by another helper.");
      }
      if (!values.worktree) requireEmptyProject(values.project);
    }
    const prepared = checkedInput();
    if (values["managed-final"] && (prepared.loadedSkill?.runtime !== "codex" || !(codeReviewHelper({ ...prepared, kind }) || kind === "critic"))) {
      throw new Error("--managed-final is for a managed Codex review");
    }
    // Consult current rulings before registering the helper.
    const lookup = requireLaunchRulings({ orchDir, action: FINAL_KINDS.has(kind) ? "review" : "worker", launch: "helper", cwd: values.worktree,
      names: [name, values.owner, values.ticket, values.worktree && path.basename(values.worktree)] });
    if (kind === 'scratch') registerScratchProgram(orchDir);
    const reviewPass = (kind === "reviewer" || kind === "verifier") && isCodeReviewRole(prepared.role)
      ? recordReviewRegistration({ worktree: prepared.worktree, source: prepared.source,
        file: values["review-pass"], role: prepared.role, owner: name })?.file : undefined;
    ledger[name] = { name, kind, ...(values.research ? { research: true } : {}), requiresFinal: FINAL_KINDS.has(kind), finalToken: randomUUID(), startedAt: lookup?.createdAt ?? at,
      ...(kind === "scratch" ? { ownerToken: randomUUID(), expiresAt: new Date(now + ttlSeconds * 1000).toISOString() } : {}),
      ...prepared,
      ...(values["managed-final"] ? { managedFinal: true } : {}),
      ...(reviewPass ? { reviewPass } : {}),
      ...(values.brief ? { brief: values.brief } : {}), ...(values.stack ? { stack: values.stack } : {}),
      ...(values.owner ? { owner: values.owner } : {}), ...(values.ticket ? { ticket: values.ticket } : {}),
      ...(values.repo ? { repo: values.repo } : {}), ...(values.pr ? { pr: values.pr } : {}),
      ...(values.ending ? { ending: values.ending } : {}), ...(values.project ? { project: values.project } : {}) };
  } else if (action === "resources") {
    const entry = ledger[name];
    if (!entry?.startedAt || entry.stoppedAt || !entry.owner || !entry.ticket) {
      throw new Error("Record Docker resources only for an active helper with owner and ticket.");
    }
    if (values.project && values.project !== entry.project) throw new Error("Docker project differs from the helper's start record.");
    let postgresSettings;
    if (values["postgres-settings"] !== undefined) {
      if (entry.kind !== "scratch") throw new Error("--postgres-settings applies only to scratch helpers.");
      try { postgresSettings = JSON.parse(values["postgres-settings"]); } catch { postgresSettings = null; }
      if (!postgresSettings || typeof postgresSettings !== "object" || Array.isArray(postgresSettings)) {
        throw new Error("--postgres-settings takes the JSON object of each Postgres service's settings that scratch-run started.");
      }
    }
    const captured = captureOwnedDockerResources({ project: entry.project ?? null,
      ...(values.container ? { containers: values.container } : {}),
      ...(values.volume ? { volumes: values.volume } : {}),
      ...(values.network ? { networks: values.network } : {}) });
    const started = Date.parse(entry.startedAt);
    if (!Number.isFinite(started)) throw new Error("Helper start has no parseable creation witness.");
    const kept = { ...captured };
    for (const kind of ["containers", "volumes", "networks"]) {
      kept[kind] = [];
      for (const witness of captured[kind]) {
        const created = Date.parse(witness.created);
        // A scratch stack's owner token, made at registration, labels only its own launch and proves the resource is its
        // own; the engine's CreatedAt comes from another clock than startedAt and can read earlier.
        const tokenProof = entry.kind === "scratch" && Boolean(entry.ownerToken) && witness.ownerToken === entry.ownerToken
          && witness.project === entry.project;
        // Docker may return CreatedAt with second precision even when registration has milliseconds.
        if (!tokenProof && (!Number.isFinite(created) || Math.floor(created / 1000) < Math.floor(started / 1000))) {
          // Operator ruling (2026-12-11): vibe never blocks work. A resource older than the helper is never claimed
          // (so its cleanup never removes it); it is skipped with a warning and the helper's own resources are recorded.
          deferredPolicyAdvisory({ code: "DOCKER_RESOURCE_PREDATES_HELPER", directory: orchDir,
            found: `Docker ${kind.slice(0, -1)} ${witness.id} was created ${witness.created}, before helper ${name} started ${entry.startedAt}; it was not started here and is not recorded`,
            suggest: "record only resources this helper started; leave the older resource to its owner" });
          continue;
        }
        if (entry.kind === "scratch" && witness.ownerToken !== entry.ownerToken) {
          throw new Error("Scratch Docker resource lacks its creation-time owner token label.");
        }
        kept[kind].push(witness);
      }
    }
    entry.dockerResources = kept;
    if (postgresSettings) entry.postgresSettings = postgresSettings;
  } else if (action === "pid") {
    const pids = parsePids(positionals.slice(1));
    const identities = Object.fromEntries(pids.map((pid) => [pid, readIdentity(pid)]));
    const unreadable = pids.filter((pid) => !identities[pid]);
    if (unreadable.length > 0) {
      throw new Error(`cannot read the start time and command of ${unreadable.join(" ")}; record only a running process this helper started.`);
    }
    const entry = ledger[name] ?? {};
    const groups = values.group ? [...new Set([...(entry.groups ?? []), ...pids])] : (entry.groups ?? []);
    ledger[name] = {
      ...entry,
      pids: [...new Set([...(entry.pids ?? []), ...pids])],
      identities: { ...(entry.identities ?? {}), ...identities },
      ...(groups.length > 0 ? { groups } : {}),
    };
  } else if (action === "final") {
    const entry = ledger[name];
    const report = checkedInput();
    const out = path.resolve(values.out);
    if (out === entry.worktree || out.startsWith(`${entry.worktree}${path.sep}`)) throw new Error("final report belongs outside the source worktree");
    const reportText = `${JSON.stringify(report)}\n`;
    writeFileSync(out, reportText, { mode: 0o600, flag: "wx" });
    entry.finalReportPath = realpathSync(out);
    entry.finalReport = { path: entry.finalReportPath, sha256: createHash("sha256").update(reportText).digest("hex") };
    entry.finalizedAt = at;
    write(orchDir, ledger);
    recordHelperRun(orchDir, entry, report, "final");
    for (const warning of report.reviewWarnings ?? []) process.stderr.write(`Warning: ${warning}\n`);
    return 0;
  } else if (action === "accepted") {
    const entry = ledger[name];
    const { fingerprint, report, acceptedSource } = checkedInput();
    if (report.findings) recordAcceptedCritic(entry.worktree, report.source.head, fingerprint);
    ledger[name] = { ...entry, acceptedAt: entry.acceptedAt ?? at, report: fingerprint,
      ...(acceptedSource ? { acceptedSource } : {}) };
    write(orchDir, ledger);
    recordHelperRun(orchDir, entry, report, "accepted");
    return 0;
  } else if (action === "abandoned") {
    const entry = ledger[name];
    if (!entry?.startedAt || entry.stoppedAt || !entry.requiresFinal || entry.acceptedAt) {
      throw new Error("abandoned needs an active unaccepted reviewer, verifier or critic helper");
    }
    if (values["if-registration"] !== undefined && values["if-registration"] !== registrationFingerprint(entry)) {
      throw new Error("helper registration changed before abandonment; its replacement was preserved");
    }
    if (!values.reason?.trim()) throw new Error("abandoned needs --reason <why the helper was superseded or stopped>");
    ledger[name] = { ...entry, abandonedAt: at, abandonReason: values.reason.trim() };
  } else {
    const entry = ledger[name] ?? {};
    if (entry.kind === 'scratch') {
      if (!values.owner && (now < Date.parse(entry.expiresAt ?? '') || !scratchLeaseTerminal(entry))) {
        throw new Error('Scratch stop requires elapsed TTL and terminal writer lease');
      }
      // Another caller retires a stack whose recorded owner ended or was replaced, or whose TTL passed, and still needs
      // the recorded owner token below.
      const orphaned = values.owner && values.owner !== entry.owner;
      if (orphaned && !scratchLeaseTerminal(entry) && !(now >= Date.parse(entry.expiresAt ?? ''))) {
        throw new Error('scratch stop owner differs from its recorded owner, whose writer lease is live and whose TTL has not passed');
      }
      if (values.owner) {
        if (!values["owner-token"] || values["owner-token"] !== entry.ownerToken) {
          await deferredPolicyAdvisory({ code: "SCRATCH_OWNER_TOKEN_MISMATCH", directory: orchDir,
            found: `scratch stack ${name} was asked to retire with ${values["owner-token"] ? "an owner token that differs from" : "no owner token, not"} its recorded owner token; nothing was stopped or removed`,
            suggest: "retire it with its recorded owner token, or let its TTL and terminal writer lease retire it" });
          process.stdout.write(`KEPT ${name}: owner token does not match its record; nothing stopped\n`);
          return 0;
        }
        const grace = values["grace-seconds"] === undefined ? DEFAULT_GRACE_SECONDS : Number(values["grace-seconds"]);
        const groups = new Set(entry.groups ?? []);
        const targets = (entry.pids ?? []).map((pid) => ({ pid, group: groups.has(pid), identity: entry.identities?.[pid] }));
        const survivors = await endProcesses(targets, grace);
        if (survivors.length || targets.some((target) => pendingRecordedProcess(target))) {
          process.stdout.write(`ALIVE ${name} ${survivors.join(" ")}\n`);
          return 1;
        }
      }
      const settled = reconcileExpiredScratchHelpers({ [name]: entry }, now,
        { onRemoving: () => write(orchDir, ledger), ...(values.owner ? { explicit: true } : {}) });
      if (!entry.stoppedAt) throw new Error(settled.findings.join('; ') || 'Scratch ownership could not be reconciled');
      if (orphaned) entry.stoppedBy = values.owner;
      write(orchDir, ledger);
      return 0;
    }
    if (entry.requiresFinal && !entry.acceptedAt && !entry.abandonedAt) throw new Error("review helper has no accepted final deliverable or recorded abandonment");
    if (entry.acceptedAt) checkedInput();
    if (entry.project && entry.dockerResources?.project !== entry.project) {
      throw new Error("Compose resources and creation witnesses were not recorded.");
    }
    const owned = ownedDuties(orchDir, name);
    if (owned.length > 0) {
      for (const duty of owned) {
        process.stdout.write(`OWNS ${duty}; give it a new owner first: board.mjs <orchDir> duty ${duty} --owner <replacement>\n`);
      }
      return 1;
    }
    const grace = values["grace-seconds"] === undefined ? DEFAULT_GRACE_SECONDS : Number(values["grace-seconds"]);
    const groups = new Set(entry.groups ?? []);
    const targets = (entry.pids ?? []).map((pid) => ({ pid, group: groups.has(pid), identity: entry.identities?.[pid] }));
    const survivors = await endProcesses(targets, grace);
    const remaining = targets.filter((target) => pendingRecordedProcess(target)).map((target) => target.pid);
    if (survivors.length > 0 || remaining.length > 0) {
      process.stdout.write(`ALIVE ${name} ${[...new Set([...survivors, ...remaining])].join(" ")}\n`);
      return 1;
    }
    if (entry.dockerResources) removeOwnedDockerResources(entry.dockerResources);
    ledger[name] = { ...(ledger[name] ?? {}), stoppedAt: at };
  }
  write(orchDir, ledger);
  return 0;
  } finally { releaseLedger(); }
}

/** Copy the verified deliverable alongside its completion receipt and index research helpers. */
function recordHelperRun(dir, entry, report, operation) {
  let deliverable;
  try {
    const text = readFileSync(report.deliverable.path, "utf8");
    if (createHash("sha256").update(text).digest("hex") === report.deliverable.sha256) deliverable = text;
  } catch { /* The verified receipt remains the evidence if the separate file moved. */ }
  recordRun(dir, { id: runIdentity("helper", `${entry.finalToken}:${operation}`),
    kind: entry.research ? "research" : "helper",
    date: operation === "accepted" ? entry.acceptedAt ?? new Date().toISOString() : entry.finalizedAt,
    commit: report.source?.head, role: "helper", command: `helpers.mjs ${operation} ${entry.name}`,
    numbers: `warnings=${report.reviewWarnings?.length ?? 0}`,
    findings: `${operation}: ${deliverable?.split(/\r?\n/).find(line => line.trim()) ?? entry.kind}`,
    report: { receipt: report, deliverable } });
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.exitCode = failScript(error, 2);
    }
  );
}
