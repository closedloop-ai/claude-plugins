#!/usr/bin/env node
// The fleet board: what every writer is doing, and what each writer or QA
// guide must be told. Writers that could not see each other's work collided,
// a QA guide never heard that its checkpoint was ready, and a UX ruling
// reached one writer as text while another PR rendered the same behavior.
//
// Usage: board.mjs <orchDir> writer <name> [--tickets <a,b>] [--pr <n>] [--repo <owner/repo>] [--head <sha>] [--ready <sha> [--visual-qa <findings.json>]] [--base <trusted remote ref or OID>] [--status <text>] [--deps <a,b>] [--runtime codex|claude] [--where local|remote] [--worktree <path>] [--writer-kind <kind>]
//        board.mjs <orchDir> writer <name> --pr <follow-up PR> --branch <new branch> [--head <sha>]
//        board.mjs <orchDir> writer <name> --tickets <a,b> --separate-reason='<quoted ruling line>'
//        board.mjs <orchDir> writer <name> --tickets <a> --where cloud --worktree <path> --files <a,b> (several cloud writers can share a ticket)
//        board.mjs <orchDir> writer <name> --retired --pr <its terminal PR>
//        board.mjs <orchDir> writer <name> --scope-locked <operator words> --ruling-source <citation>
//        board.mjs <orchDir> move <writer> [--worktree <path>] [--runtime codex|claude] [--where local|remote|cloud]
//        board.mjs <orchDir> retire <writer> --reason <merged or otherwise terminal reason>
//        board.mjs <orchDir> placement <ticket> --evidence <file> | --keep-local <the operator's reason>
//        board.mjs <orchDir> deliver <item> --to <a,b> [--kind ruling|checkpoint|note|scope] [--reference <file>] [--text <change>] [--head <sha>]
//        board.mjs <orchDir> told <item> <recipient>
//        board.mjs <orchDir> duty <duty> --owner <orchestrator|writer|helper>
//        board.mjs <orchDir> unit <name> --tickets <a,b> [--writer <writer>] [--repo <owner/repo>]
//        board.mjs <orchDir> unit <name> --closed <its writer row's PR: n, #n, owner/repo#n or its URL>
//        board.mjs <orchDir> question|answered|ack <writer> --id <question or scope id> [--text <the question and its default, or the answer>]
//        board.mjs <orchDir> pending <writer>
//        board.mjs <orchDir> status [--pushed <name>=<sha>]... [--threads <name>=<n>]...
//        board.mjs <orchDir> watch-lines
//
// `writer` adds or updates a writer's row (owner, PR, head, status,
// dependencies). It refuses a new row in a program whose recorded shape
// (fleet-home.mjs) is `no-writer`, and a second writer in a `one-writer` one,
// until the shape is changed. A new writer names its tickets (`--tickets`, or an
// open unit naming it as `--writer`), and is refused for a ticket with no
// recorded `placement`, or one placed cloud with no keep-local reason
// (writer-placement.mjs); `unit` refuses the same when it assigns a ticket
// to a writer already on the board; `status` prints `PLACEMENT <writer> <ticket> ...`
// for each. `deliver` records something each recipient must be told
// directly (a ruling saved once as a reference file, a QA checkpoint that is
// ready); `told` marks one recipient told. Every write re-renders
// <orchDir>/board.md, the page every writer reads, with a log line.
//
// `status` prints `RULINGS-UNCHECKED writer|helper <name>` for a live writer or
// helper launched with no matching rulings lookup receipt (rulings-lookup.mjs).
// `status` prints `STALE <writer> board head <a>, pushed <b>` for a row whose
// head differs from the PR's pushed head (`--pushed`, or `gh pr view` for rows
// with a PR and repo; `BOARD_GH` overrides the gh binary), and
// `UNTOLD <item> <recipient>` for each recipient not yet told, then
// `board: <writers> writers, <stale> stale, <untold> untold`; exits 1 when any.
//
// A standing duty (main's post-merge health, a PR shepherd, the watcher) has a
// named owner (`duty`). Main's health once went unwatched for an hour after its
// owner was stopped with no replacement. `status` prints `UNOWNED-DUTY <duty>
// owner <who> <why>` unless the owner is the orchestrator, a board writer, or
// a running helper in helpers.json. helpers.mjs refuses to stop an owner.
// Each duty in `REQUIRED_DUTIES` (config.env, space-separated; default
// `green-watch` and `status-sweep` once the work dir watches PRs in prs.txt)
// must have one:
// `status` prints `MISSING-DUTY <duty>` until it does. Merged program PRs once
// broke main's post-merge batch with nobody following it.
// A Codex writer (`--runtime codex`) whose head has not moved for 30 minutes
// while its PR has unresolved human review threads (`--threads`, or read with
// `gh api graphql` for rows with a PR and repo) prints `SLOW <writer> ...`:
// verify posted replies and resolve eligible threads, then hand remaining work to a Claude writer.
// A writer can record a ready head with `writer <name> --ready <sha>`.
// For a ready head that touches UI paths, record the findings with `--visual-qa`.
// `status` reports missing visual QA and unready commits as advisories.
// A writer records each question it sends you under an id (`question`), your
// answer echoes that id (`answered`), and the writer acknowledges it in its next
// status (`ack`). `status` prints `QUESTION-UNANSWERED <writer> <id> <m>m:
// <text>` once a question waited 15 minutes, and `UNACKED <writer> <id> <m>m`
// once an answer waited 15 minutes unacknowledged: escalate, for example by
// asking the operator to press Esc in that pane. A writer once held its PR six
// hours on an unanswered question, and answers to writers in long turns had to
// be sent three times.
// A mid-run scope change or answer to a writer is a `scope` delivery (`--text`
// or `--reference`) to board writers with a `--worktree`; it records each
// worktree's head. The writer reads `pending <writer>` (its scope changes and
// answers not yet acknowledged, exit 1 when any) before each commit and each
// verification phase, and acknowledges each by id (`ack`). `status` prints
// `UNACKED-SCOPE <item> <writer> <m>m` once a told change waited 15 minutes
// unacknowledged, and `SCOPE-NOT-STARTED <item> <writer> <m>m` once, 30 minutes
// after it was told, the worktree still sits clean at the recorded head.
// `watch-lines` prints those and the late-question lines without minutes, for
// codex-fleet-monitor's snapshot, so the watcher wakes on each. A Claude pane
// writer ran one turn for over two hours (2026-10-26) and never
// received an answer and two scope additions; it committed and verified the old
// scope while every send reported success.
// `unit` records related tickets delivered by one writer on one branch as one
// PR (operator ruling, 2026-11-09; ticket-units.mjs groups them). A second call adds tickets
// (a fold) and never drops one. A fold into a unit its live writer already delivers is refused
// when that pull request would carry more fixes than FLEET_FIX_CAP (default 10, worker-check.mjs).
// Each call also appends the unit and its tickets
// to resume-log.md, so a new chat resumes the same grouping. `--closed <PR>`
// finishes the unit once its PR merged and every member is reconciled: later
// tickets start a new unit instead of folding into a finished writer, and
// status-audit stops reading it. `--closed` is refused until the unit's
// recorded review passed (handoff's unit-review.mjs --record), and `status`
// prints UNIT-UNREVIEWED for an open unit whose writer has a PR before then.
// `status` prints advisory UNIT-MEMBERS-UNRECORDED and UNIT-MEMBERS-UNCHECKED lines
// when the writer's session membership is incomplete or unavailable.
// <orchDir> is a fleet home or a program dir (work-dir.mjs). `status` also prints
// fleet-home.mjs check's lines for a home, or for a flat dir that watches sessions or PRs.
// Unit review and fleet-home problems count toward the exit status, as does `WATCHER-MISSING(<why>)` when the
// work dir watches sessions or PRs (sessions.txt or prs.txt) and its watcher is
// not running: a watcher left unarmed overnight let writers' questions sit
// unanswered for 7 hours.

import { ghHead, unreadyCommits, repositoryGit, trustedBaseOid, readyVisualQa, readyVisualQaProblem } from "./board-release.mjs";
export { unreadyCommits, readyVisualQaProblem };
import { declaredFiles, overlappingFiles } from "../../../lib/vibe/scripts/cloud-branch.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { checkoutCodeHost } from "../../../lib/vibe/scripts/code-host-remote.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { unwatchedWriters, watcherState } from "../../codex-fleet-monitor/scripts/watcher.mjs";
import { configuredStaleSeconds, readUsageReadings, usageProblems, usageStatuses } from "../../codex-fleet-monitor/scripts/usage-state.mjs";
import { abandonedWriter, deliveredWriter, ownMergedPull, remoteWriterRead, retirementExclusions, writerRetirement } from "./writer-retirement.mjs";
import { runtimeMixLine } from "./fleet-capacity.mjs";
import { readThreads } from "../../vibe/scripts/pr-threads.mjs";
import { freeUnitName, joinReasons, prNameProblems, repositoryKey, unitMemberProblems, unitRepository, validTickets } from "./ticket-units.mjs";
import { unitFoldProblem } from "./worker-check.mjs";
import { visibleMarkdownLines } from "../../handoff/scripts/criteria-list.mjs";
import { foldRuling, readOperatorRuling, rulingNamesScope, separationRuling } from "../../handoff/scripts/rulings-check.mjs";
import { ticketStatusLookup } from "../../handoff/scripts/unit-review.mjs";
import { briefTicket, briefTickets, launchCwd } from "./writer-launch.mjs";
import { recordFleetJobs } from "./fleet-jobs.mjs";
import { cloudPlacementCandidates, cloudPlacementLines, foldedTickets, placementLines, readPlacementEvidence, recordLaunchPlacements, recordPlacement, writerPlacementProblem, writerTickets } from "./writer-placement.mjs";
import { adviseScopeDelivery, writerScopeLock } from "./writer-scope-lock.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { trackerBound, workItem } from "../../vibe/scripts/tracker-key.mjs";
import { createHash } from "node:crypto";
import { assignmentStatusProblems, eligibilityRuling, liveTicketStatusFindings, programScope, readProgramQueueSnapshot, readStatusSnapshot, ticketKey, ticketStatusLine } from "./status-audit.mjs";
import { observeStaffing } from "./board-staffing.mjs";
import { answerDecision, closeDecisionsForPr, recordDecision, renderAttention } from "./pr-decisions.mjs";
import { incidentAlerts } from "./incident.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { LOG_LINES, lateQuestions, missingDuties, pendingFor, render, scopeProblems, slowRows, staleRows, unownedDuties, untold, worktreeState, writerShapeProblem } from "./board-view.mjs";

const { promptProblems } = await vibeCore("lib/fleet-orchestrator/scripts/skill-freshness.mjs");
const { experimentBriefProblem, prepareExperimentBrief, recordExperimentDispatch, renderExperimentBrief } = await vibeCore("lib/fleet-orchestrator/scripts/experiment-brief.mjs");
const { cloudCapacityLines } = await vibeCore("lib/fleet-orchestrator/scripts/cloud-slot-routing.mjs");
const { acquireLedgerLock } = await vibeCore("lib/fleet-orchestrator/scripts/helpers.mjs");
const { readConfig, resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { homeProblems, programShape, Shape } = await vibeCore("lib/fleet-orchestrator/scripts/fleet-home.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { uncheckedLaunches } = await vibeCore("lib/fleet-orchestrator/scripts/rulings-lookup.mjs");
const { unitReviewProblem } = await vibeCore("lib/handoff/scripts/unit-review-record.mjs");
const { failScript, providerDataOr, providerProbeProblem, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");

const STATE = "board.json";
const PAGE = "board.md";
const KINDS = new Set(["ruling", "checkpoint", "note", "scope"]);
const RUNTIMES = new Set(["codex", "claude"]);
const BOTS = new RegExp(process.env.BOT_LOGIN_REGEX || "vercel|codex|github-actions|copilot|bot", "i");

function requiredDuties(orchDir, hasTracker) {
  const configured = readConfig(resolveWorkDir(orchDir)).REQUIRED_DUTIES;
  if (configured !== undefined) return configured.split(/\s+/).filter(Boolean);
  // The status sweep moves tracker tickets, so it is a duty only with a tracker bound.
  if (!existsSync(path.join(orchDir, "prs.txt"))) return [];
  return hasTracker ? ["green-watch", "status-sweep"] : ["green-watch"];
}

/** board.json with every collection defaulted; the one reader of the board (worker-check.mjs reads through it too). */
export function readBoard(orchDir) {
  const file = path.join(orchDir, STATE);
  const board = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return { ...board, writers: board.writers ?? {}, deliveries: board.deliveries ?? {}, duties: board.duties ?? {}, units: board.units ?? {}, placements: board.placements ?? {}, questions: board.questions ?? {}, log: board.log ?? [] };
}

function write(orchDir, board, line, at) {
  // A program kept outside a fleet home is invisible to the hooks that read the home after a
  // compaction (fleet-resume, the PreCompact summary, the unit-status board leg), which then act on
  // a stale program (operator ruling, 2026-11-11). Reads still work, so status can say how to migrate.
  if (!resolveWorkDir(orchDir).home) {
    throw new Error(`${orchDir} is not a program in a fleet home, so the board will not write there: `
      + "migrate it first with fleet-home.mjs migrate --from <dir> --program <slug>, then pass the home or its program dir");
  }
  board.log.push(`${at} ${line}`);
  board.log = board.log.slice(-LOG_LINES);
  for (const [name, text] of [[STATE, `${JSON.stringify(board, null, 2)}\n`], [PAGE, render(board)]]) {
    const file = path.join(orchDir, name);
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  }
}

/** Render PR decisions while retaining the unverified notes from older attention files. */
function writeAttention(dir, now) {
  const file = path.join(dir, "attention.md");
  const marker = "<!-- Generated PR decisions -->";
  const legacyHeading = "\n## Unverified legacy notes\n\n";
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const legacy = existing.includes(marker)
    ? existing.slice(existing.indexOf(marker) + marker.length).split(legacyHeading)[1] ?? ""
    : existing;
  const generated = renderAttention(dir, { now }).replace("# Attention\n", `# Attention\n${marker}\n`);
  const text = legacy.trim() ? `${generated}${legacyHeading}${legacy.trim()}\n` : generated;
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

async function closeRecordedDecisions(dir, { repo, pr, state }, now) {
  if (!existsSync(path.join(dir, "pr-decisions.json"))) return;
  if ((await closeDecisionsForPr(dir, { repo, pr, state, now })).length) writeAttention(dir, now);
}

function list(text) {
  return (text ?? "").split(",").map((part) => part.trim()).filter(Boolean);
}

/** Normalize the board coordinates shared by writer registration and moves. */
function writerLocation({ runtime, where, worktree }) {
  if (runtime !== undefined && !RUNTIMES.has(runtime)) throw new Error("--runtime must be codex or claude.");
  if (where !== undefined && !["local", "remote", "cloud"].includes(where)) throw new Error("--where must be local, remote or cloud.");
  if (worktree !== undefined && !worktree.trim()) throw new Error("--worktree needs a nonempty value");
  return { runtime, where, worktree: worktree === undefined ? undefined : path.resolve(worktree) };
}

/** Read the verified GitHub state for exactly the repository and PR on the writer row. */
function readPull(row, delivery = false, timeout = 30_000) {
  return capturedJson(execFileSync(process.env.BOARD_GH || "gh",
    ["pr", "view", String(row.pr), "--repo", row.repo, "--json", "number,url,state,isDraft,headRefName,headRefOid,mergedAt" + (delivery ? ",title,body" : "")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout }));
}

/** Whether GitHub verified that this exact repository and pull request merged. */
function isMergedPull(pull, repo, pr) {
  const expected = `https://github.com/${repo}/pull/${pr}`;
  return pull?.state === "MERGED" && String(pull.number) === String(pr)
    && String(pull.url).toLowerCase() === expected.toLowerCase();
}

/** The writer's own pull in the shape `mergedPulls` keeps, or null unless GitHub verified that it merged. Throws when it cannot be read. */
export function readMergedPull(row, repo, timeout) {
  if (!repositoryKey(repo) || !/^[1-9]\d*$/.test(String(row.pr))) return null;
  const pull = readPull({ ...row, repo }, false, timeout);
  if (!isMergedPull(pull, repo, row.pr)) return null;
  return { repo, number: Number(row.pr), url: pull.url, state: pull.state, branch: pull.headRefName ?? row.branch, head: pull.headRefOid ?? row.head,
    ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}) };
}

/** `mergedPulls` with `merged` in it once. */
function withMergedPull(row, merged) {
  return [...(row.mergedPulls ?? []).filter(pull => pull.url !== merged.url), merged];
}

/** Archive the exact merged pull before moving a writer to a different PR and branch in the same assignment. */
function mergedFollowUp(row, pr, branch) {
  if (!/^[1-9]\d*$/.test(pr ?? "") || pr === String(row.pr) || !branch || branch === row.branch) return null;
  try {
    const merged = readMergedPull(row, row.repo);
    return merged?.branch === branch ? null : merged;
  } catch { return null; }
}

/** A held PR keeps its identity until GitHub verifies that this exact pull is terminal. */
function releaseTerminalHold(orchDir, row) {
  if (!row.mergeHold) return;
  const original = readPull(row);
  if (!["CLOSED", "MERGED"].includes(original.state) || String(original.number) !== String(row.pr)
    || !namesWriterPr(original.url ?? "", row)) {
    policyAdvisory({ code: "HELD_PR_NOT_TERMINAL", directory: orchDir,
      found: `the held PR ${row.repo ?? ""}#${row.pr} is ${original.state ?? "in an unknown state"}, not verified closed or merged, and its hold (${row.mergeHold.reason}) is released`,
      suggest: "check the held PR on GitHub and close it or put it back on hold" });
  }
  delete row.mergeHold;
}

/** Unprotected or unverifiable holds stay visible until GitHub confirms draft. */
export function heldPullProblems(writers, readState = readPull) {
  return Object.entries(writers).flatMap(([name, row]) => {
    if (!row.mergeHold) return [];
    let pull;
    try { pull = readState(row); }
    catch { return [`PR-HOLD-UNKNOWN ${name}: cannot verify the held PR's draft state`]; }
    if (pull.state === "MERGED" || pull.state === "CLOSED") return [];
    return pull.state === "OPEN" && pull.isDraft === true ? []
      : [`PR-HELD-NOT-DRAFT ${name} ${row.repo}#${row.pr}: ${row.mergeHold.reason}`];
  });
}

/** Only an active, unique writer row with an exact GitHub PR identity grants fleet transitions. */
function managedPull(board, name) {
  const row = board.writers[name];
  if (!row || !/^[\w.-]+\/[\w.-]+$/.test(row.repo ?? "") || !/^[1-9][0-9]*$/.test(String(row.pr))
    || row.retiredAt || row.status?.trim().toUpperCase() === "DONE") {
    throw new Error("A GitHub transition requires an active writer with a recorded PR.");
  }
  const owners = Object.values(board.writers).filter((other) => other.repo?.toLowerCase() === row.repo.toLowerCase() && String(other.pr) === String(row.pr));
  const pull = readPull(row);
  const expectedHeads = [row.head, row.ready, row.mergeListed?.head, row.mergeHold?.head].filter((head) => /^[0-9a-f]{7,40}$/i.test(head ?? ""));
  if (owners.length !== 1 || pull.state !== "OPEN" || !namesWriterPr(pull.url ?? "", row)
    || String(pull.number) !== String(row.pr) || typeof pull.isDraft !== "boolean" || !/^[0-9a-f]{40}$/i.test(pull.headRefOid ?? "")
    || !expectedHeads.some((head) => pull.headRefOid.startsWith(head.toLowerCase()))) {
    throw new Error("cannot prove the open PR and its published head belong to exactly this fleet writer");
  }
  return { row, pull };
}

/** Hold first in the board, then reconcile GitHub. Promotion requires the exact ready head. */
function setMergeList(orchDir, board, name, action, reason, at) {
  const { row, pull } = managedPull(board, name);
  const hold = action === "hold-pr";
  if (hold && (!reason?.trim() || /[\r\n]/.test(reason))) throw new Error("hold-pr needs a one-line --reason");
  if (hold) {
    row.mergeHold = { reason: reason.trim(), head: pull.headRefOid, at };
    delete row.mergeListed;
    write(orchDir, board, `${name}: held ${row.repo}#${row.pr} (${row.mergeHold.reason})`, at);
  } else {
    const unverified = mergeListProblems(orchDir, board, name, row, pull);
    if (unverified.length) {
      policyAdvisory({ code: "MERGE_LIST_UNVERIFIED", directory: orchDir,
        found: `${name} ${row.repo}#${row.pr} goes on the merge list at ${pull.headRefOid} with ${unverified.join("; ")}`,
        suggest: "record the pushed ready head with visual QA and pass the unit review before the operator merges" });
    }
    row.mergeHold ??= { reason: "waiting for operator merge-list admission", head: pull.headRefOid, at };
    row.mergeListed = { head: pull.headRefOid, at, pending: true, ...(unverified.length ? { unverified } : {}) };
    write(orchDir, board, `${name}: recording merge-list admission for ${row.repo}#${row.pr} at ${pull.headRefOid}`, at);
  }
  if (pull.isDraft !== hold) {
    execFileSync(process.env.BOARD_GH || "gh", ["pr", "ready", String(row.pr), "--repo", row.repo, ...(hold ? ["--undo"] : [])],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  }
  const current = readBoard(orchDir);
  const verified = managedPull(current, name);
  if (verified.row.repo !== row.repo || String(verified.row.pr) !== String(row.pr)
    || verified.pull.isDraft !== hold || (!hold && (verified.pull.headRefOid !== pull.headRefOid
      || verified.row.mergeListed?.head !== pull.headRefOid || !verified.row.mergeListed?.pending))) {
    throw new Error("the PR or its draft state changed during the fleet transition; recheck GitHub and the board");
  }
  if (!hold) {
    delete verified.row.mergeHold;
    const { unverified } = verified.row.mergeListed;
    verified.row.mergeListed = { head: pull.headRefOid, at, ...(unverified ? { unverified } : {}) };
    write(orchDir, current, `${name}: added ${row.repo}#${row.pr} to the operator merge list at ${pull.headRefOid}`, at);
  }
}

/** What merge-list admission could not verify for this writer: the ready head, its visual QA, and its units' review. */
function mergeListProblems(orchDir, board, name, row, pull) {
  const problems = [];
  if (!row.ready || row.ready.length < 7 || !pull.headRefOid.startsWith(row.ready)) problems.push("no recorded ready head matching the PR head");
  if (row.visualQa?.override) problems.push("a visual QA override");
  const visualQa = readyVisualQaProblem(row);
  if (visualQa) problems.push(visualQa);
  const units = Object.fromEntries(Object.entries(board.units).filter(([, unit]) => unit.writer === name));
  problems.push(...unitReviewLines(orchDir, { ...board, units }));
  return problems;
}

function ghThreads(row) {
  const threads = readThreads(row.repo, row.pr, process.env.BOARD_GH || "gh");
  return threads === null ? null : threads.filter((thread) => !thread.resolved && !BOTS.test(thread.opener ?? "bot")).length;
}

function pairs(texts, flag) {
  return Object.fromEntries(texts.map((pair) => {
    const at = pair.indexOf("=");
    if (at <= 0) {
      throw new Error(`${flag} needs <name>=<value>, got ${pair}`);
    }
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
}

function threadCounts(board, texts) {
  const threads = Object.fromEntries(Object.entries(pairs(texts, "--threads")).map(([name, n]) => [name, Number(n)]));
  for (const [name, row] of Object.entries(board.writers)) {
    if (row.retiredAt) continue;
    if (threads[name] === undefined && row.runtime === "codex" && row.pr && row.repo) {
      const count = ghThreads(row);
      if (count !== null) threads[name] = count;
    }
  }
  return threads;
}

function readHelpers(orchDir) {
  const file = path.join(orchDir, "helpers.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

function pushedHeads(board, texts) {
  const pushed = pairs(texts, "--pushed");
  for (const [name, row] of Object.entries(board.writers)) {
    if (!row.retiredAt && !pushed[name] && row.pr && row.repo) {
      const head = ghHead(row);
      if (head) pushed[name] = head;
    }
  }
  return pushed;
}

/** Warn once a locally finished single writer has spent fifteen minutes without a published branch or recorded PR. */
function missingHandoffs(board, dir, now) {
  if (programShape(dir) !== Shape.OneWriter) return [];
  const lines = [];
  for (const [name, row] of Object.entries(board.writers)) {
    if (row.retiredAt || row.pr || row.status?.trim().toUpperCase() !== "DONE") continue;
    const at = Date.parse(row.doneAt ?? row.updatedAt);
    if (!Number.isFinite(at) || now - at < 15 * 60_000) continue;
    const verify = `HANDOFF-UNVERIFIED ${name}: check the writer's remote branch and PR`;
    if (!path.isAbsolute(row.worktree ?? "")) { lines.push(verify); continue; }
    try {
      const gitRead = (args) => row.where === "remote"
        ? remoteWriterRead(readConfig(resolveWorkDir(dir)).REMOTE_HOST, ["git", "-C", row.worktree, ...args], 10000)
        : repositoryGit(row.worktree, args);
      const branch = gitRead(["symbolic-ref", "--quiet", "--short", "HEAD"]);
      try { gitRead(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]); continue; }
      catch (error) { if (error.status !== 2) throw error; }
      const repo = row.repo ?? githubRepository(gitRead(["remote", "get-url", "origin"]));
      if (repo) {
        const pulls = capturedJson(execFileSync(process.env.BOARD_GH || "gh",
          ["pr", "list", "--repo", repo, "--state", "all", "--head", branch, "--limit", "1", "--json", "number"],
          { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }));
        if (!Array.isArray(pulls)) throw new Error("Unreadable PR list");
        if (pulls.length) continue;
      }
      lines.push(`HANDOFF-MISSING ${name}: completed locally with no remote branch or PR`);
    } catch { lines.push(verify); }
  }
  return lines;
}

function noHeadRows(board) {
  return Object.entries(board.writers).filter(([, row]) => row.where === 'remote' && !row.retiredAt)
    .map(([name]) => `NO-HEAD ${name}: remote worktree history is checked on its owning machine`);
}

const ACTIONS = ["writer", "move", "retire", "placement", "deliver", "told", "duty", "unit", "question", "answered", "ack", "pending", "hold-pr", "park-pr", "answer-pr", "close-pr-decisions", "merge-list-add", "program-scope", "eligibility", "priority", "priority-category", "priority-note", "status", "watch-lines", "watch-exclusions"];

/** A scope delivery's acknowledgements and each recipient's worktree head when it was sent; refuses a recipient status cannot watch. */
function scopeBase(board, to, values, previous) {
  if (!values.text?.trim() && !values.reference && !previous?.text && !previous?.reference) {
    throw new Error("a scope change carries its content: pass --text <the change> or --reference <file>, so the writer's pending list shows it.");
  }
  const base = { ...previous?.base };
  for (const writer of to) {
    const worktree = board.writers[writer]?.worktree;
    if (!worktree) {
      throw new Error(`a scope change goes to a board writer with a worktree (board.mjs <orchDir> writer ${writer} --worktree <path>), so status can see whether it started.`);
    }
    if (base[writer]) continue;
    const state = worktreeState(worktree);
    if (state) base[writer] = state.head;
    else process.stdout.write(`NO-HEAD ${writer}: git cannot read ${worktree}; only the acknowledgement is checked\n`);
  }
  return { base, acked: previous?.acked ?? {} };
}

/** Whether `value` names the writer row's PR: its number, `#n`, `<repo>#n` or its pull request URL. */
function namesWriterPr(value, row) {
  const pr = String(row.pr);
  const url = /\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(value);
  if (url) return url[2] === pr && (!row.repo || url[1] === row.repo);
  const short = /^(?:([^\s#]+\/[^\s#]+))?#?(\d+)$/.exec(value);
  return Boolean(short) && short[2] === pr && (!short[1] || !row.repo || short[1] === row.repo);
}

function deliveryInputs(board, action, name, values, orchDir) {
  if (action === "retire" && values.pr && !values.reason && board.writers[name]) {
    const row = board.writers[name];
    return { row, tickets: writerTickets(board, name, row) };
  }
  if (action === "unit" && values.closed && !values.tickets && values["fold-reason"] === undefined) {
    const unit = board.units[name];
    if (!unit) return null;
    const row = board.writers[unit.writer] ?? {};
    if (row.pr && (!namesWriterPr(values.closed.trim(), row) || !unitReviewProblem(orchDir, name, unit))) return null;
    return { row, tickets: unit.tickets };
  }
  return null;
}

const deliveryKey = (row, tickets) => JSON.stringify([row.worktree, [...tickets].sort()]);

/** Recover a missing board binding using the merged PR and tracker observations taken before the board lock. */
function deliveredTickets(ref, row, unit, orchDir, observed) {
  const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(ref);
  const short = /^(?:([\w.-]+\/[\w.-]+)#|#)?([1-9]\d*)$/.exec(ref);
  const [, namedRepo, pr] = url ?? short ?? [];
  const repo = row.repo ?? unit.repo ?? namedRepo;
  if (!pr || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") ||
      (namedRepo && namedRepo.toLowerCase() !== repo.toLowerCase()) ||
      (row.pr && String(row.pr) !== pr)) throw new Error("delivery needs the exact repository and merged PR");
  if (!unit.tickets.length) throw new Error("delivery needs at least one member ticket");
  const unverified = [];
  const states = unit.tickets.map(ticket => {
    const result = (observed?.key === deliveryKey(row, unit.tickets) && observed.states.get(ticket))
      || { problem: "tracker evidence unavailable or assignment changed" };
    if (!result.done) unverified.push(`${ticket} is ${result.status ?? result.problem}, not DONE`);
    return { ticket, status: result.status };
  });
  let pull;
  try { pull = readPull({ repo, pr }, true); }
  catch { throw new Error("the exact PR could not be verified MERGED"); }
  if (!isMergedPull(pull, repo, pr)) {
    throw new Error("the exact PR is not verified MERGED");
  }
  const missing = prNameProblems(unit, pull.title, pull.body);
  if (missing.length) unverified.push(`merged PR delivery scope: ${missing.join("; ")}`);
  if (unverified.length) {
    policyAdvisory({ code: "DELIVERY_UNVERIFIED", directory: orchDir,
      found: `delivery through ${repo}#${pr} is recorded with ${unverified.join("; ")}`,
      suggest: "move each member ticket to DONE and name every member in the merged PR, or record the gap on the ticket" });
  }
  return { repo, number: Number(pr), url: pull.url, state: pull.state, tickets: states, ...(unverified.length ? { unverified } : {}) };
}

const closedDelivery = (delivery, at) => ({ pr: `${delivery.repo}#${delivery.number}`, at, delivery });

/** UNIT-UNREVIEWED for each open unit whose writer has a PR while the unit's recorded review has not passed. */
export function unitReviewLines(orchDir, board) {
  return Object.entries(board.units ?? {}).filter(([, unit]) => !unit.closed && board.writers?.[unit.writer]?.pr).flatMap(([name, unit]) => {
    const problem = unitReviewProblem(orchDir, name, unit);
    const row = board.writers[unit.writer];
    return problem ? [`UNIT-UNREVIEWED ${name} ${unit.writer} ${row.repo ?? ""}#${row.pr}: ${problem}; it is not ready, and its tickets stay IN_PROGRESS`] : [];
  });
}

/** Retain the same repository, file, screen-map and graph evidence that ticket grouping used. */
function recordCandidates(board, file) {
  const candidates = JSON.parse(readFileSync(file, "utf8"));
  const tickets = validTickets(candidates, workItem());
  board.surfaces ??= {};
  for (const [index, { slug, repo }] of tickets.entries()) {
    const incoming = candidates.tickets[index];
    const fact = { ...board.surfaces[slug], slug, repo };
    for (const key of ["files", "surfaces", "historyFiles", "prd", "operatorAssigned"]) {
      if (Object.hasOwn(incoming, key)) fact[key] = incoming[key];
    }
    board.surfaces[slug] = fact;
  }
  const edges = new Map((board.collisions ?? []).map(pair => [[pair.a, pair.b].sort().join(":"), pair]));
  for (const pair of candidates.collisions ?? []) edges.set([pair.a, pair.b].sort().join(":"), pair);
  board.collisions = [...edges.values()];
}

function knownRepositories(repositories) {
  return [...new Set(repositories.map(repositoryKey).filter(Boolean))].sort();
}

function soleRepository(repositories) {
  return repositories.length === 1 ? repositories[0] : null;
}

/** Ticket-specific grouping evidence takes precedence over an inferred program repository. */
function repositoryCandidates(board, tickets, programRepositories) {
  const candidates = knownRepositories(tickets.map(ticket => board.surfaces?.[ticket]?.repo));
  return candidates.length ? candidates : programRepositories;
}

/** A local launch can resolve its origin even before its managed worktree has been created. */
function localWriterRepository({ where, worktree }) {
  if (where === "remote" || !worktree) return null;
  try { return repositoryKey(checkoutCodeHost(launchCwd(worktree)).repository); }
  catch { return null; }
}

/** An explicit unit or PR repository wins over the assigned writer's launch origin. */
function unitAdmissionRepository(board, unit) {
  const writer = board.writers[unit.writer];
  return unitRepository(unit, writer) ?? (writer ? localWriterRepository(writer) : null);
}

/** Current program repository evidence from acknowledged work and the active PR watch set. */
function programRepositories(orchDir, board) {
  const repositories = [
    ...Object.values(board.writers).filter(row => !row.retiredAt).map(row => row.repo),
    ...Object.values(board.units).filter(unit => !unit.closed).map(unit => unitRepository(unit, board.writers[unit.writer])),
  ];
  const prs = path.join(orchDir, "prs.txt");
  if (existsSync(prs)) {
    for (const line of readFileSync(prs, "utf8").split(/\r?\n/)) {
      const [repo, number] = line.trim().split(/\s+/);
      if (/^\d+$/.test(number ?? "")) repositories.push(repo);
    }
  }
  return knownRepositories(repositories);
}

/**
 * Whether a finished writer gave up the tickets it still lists, because its pull request merged. A merge the row does not
 * record yet costs one GitHub read and is then kept on the row. An open or unreadable pull request leaves it the owner,
 * and `reads` stops asking once GitHub does not answer in time.
 */
function releasedOwner(board, { unit, writer }, reads) {
  const row = board.writers[writer];
  if (unit || row?.status?.trim().toUpperCase() !== "DONE") return false;
  if (ownMergedPull(row) || reads.timedOut) return deliveredWriter(row);
  try {
    const merged = readMergedPull(row, row.repo ?? localWriterRepository(row), 10_000);
    if (merged) row.mergedPulls = withMergedPull(row, merged);
    return deliveredWriter(row);
  } catch (error) {
    reads.timedOut = error.code === "ETIMEDOUT";
    return false;
  }
}

/** Open units claim their members in their PR repository. Writers retain any separate repository assignment. */
function activeOwners(orchDir, board, repositories = []) {
  const inferred = tickets => soleRepository(repositoryCandidates(board, tickets, repositories));
  const units = Object.entries(board.units).map(([name, unit]) => [name, { ...unit,
    repo: unitAdmissionRepository(board, unit) ?? inferred(unit.tickets),
  }]);
  const owners = units.filter(([, unit]) => !unit.closed).map(([name, unit]) => ({ ...unit, unit: name, label: "unit " + name }));
  for (const [writer, row] of Object.entries(board.writers)) {
    if (row.retiredAt || deliveredWriter(row) || abandonedWriter(orchDir, writer, row)) continue;
    const repo = repositoryKey(row.repo) ?? localWriterRepository(row) ?? inferred(row.tickets ?? []);
    const ownedUnits = units.filter(([, unit]) => unit.writer === writer && (!repo || !unit.repo || repo === unit.repo));
    const tickets = (row.tickets ?? []).filter(ticket => !ownedUnits.some(([, unit]) => unit.tickets.includes(ticket)));
    const unresolved = !row.tickets?.length && ownedUnits.length === 0;
    if (tickets.length || unresolved) owners.push({ writer, tickets, repo, unresolved, label: "writer " + writer });
  }
  return owners;
}

/** The fleet's existing tracker sweep supplies one program-local snapshot for new assignments and status. */
function adviseAssignmentStatus(orchDir, tickets) {
  if (!tickets.length || !trackerBound()) return;
  let snapshot;
  try { snapshot = readStatusSnapshot(path.join(orchDir, "status-audit.json")); }
  catch { /* A damaged status snapshot supplies no verified ticket reads. */ }
  const problems = assignmentStatusProblems(snapshot, tickets);
  if (problems.length) policyAdvisory({ code: "ASSIGNMENT_STATUS_UNVERIFIED", directory: orchDir,
    found: problems.join("; "), suggest: "verify the assigned tickets in the tracker and refresh the status snapshot" });
}

/** Compare new work with the highest-ranked startable tickets before saving its assignment. */
function recordPriorityAssignment(board, writer, repo, tickets, reason, at, context, { record = true } = {}) {
  if (!board.priority || !writer || !tickets.length) return;
  if (!context?.queue?.complete) {
    process.stderr.write(`PRIORITY-UNVERIFIED ${writer}: ${context?.changed ? "the board or the rulings changed during this check, so nothing was compared"
      : "no readable worker-check snapshot for the current tracker scope"}\n`);
    return;
  }
  const { queue, staffing } = context;
  const ageSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(queue.observedAt)) / 1000));
  process.stderr.write(`PRIORITY-SNAPSHOT ${writer}: tracker snapshot age=${ageSeconds}s (observed ${queue.observedAt})\n`);
  const assigned = queue.tickets.filter(ticket => ticket.repo === repo && tickets.includes(ticket.slug));
  if (assigned.length !== tickets.length || assigned.some(ticket => ticket.rank === undefined)) {
    process.stderr.write(`PRIORITY-UNVERIFIED ${writer}: an assigned ticket has no verified scope or rank\n`);
  }
  const rank = Math.max(...assigned.flatMap(ticket => ticket.rank ?? []));
  const higher = [];
  for (const ticket of queue.tickets) {
    if (!ticket.assigned || ticket.excluded || !ticket.startable || assigned.includes(ticket)) continue;
    const staffingState = staffing.ticket(ticket);
    if (staffingState === "staffed") continue;
    if (ticket.rank === undefined || (ticket.rank < rank && staffingState === "unknown")) {
      process.stderr.write(`PRIORITY-UNVERIFIED ${writer}: rank or live staffing unreadable for ${ticket.repo} ${ticket.slug}\n`);
    } else if (ticket.rank < rank) higher.push(ticket);
  }
  if (!higher.length) return;
  const format = list => list.map(ticket => `${ticket.repo} ${ticket.slug}`).join(", ");
  const line = `PRIORITY-OVERRIDE ${writer} ${format(assigned)}: higher-ranked unstaffed work ${format(higher)}`;
  const detail = reason?.trim() && !/[\r\n]/.test(reason) ? reason.trim() : null;
  process.stderr.write(`${line}; reason: ${detail ?? "missing (supply --priority-reason)"}\n`);
  if (!record) return;
  const decision = { writer, tickets: assigned.map(ticketKey), higher: higher.map(ticketKey),
    reason: detail, rankVersion: board.priority.version, scopeVersion: queue.scopeVersion };
  const id = createHash("sha256").update(JSON.stringify(decision)).digest("hex");
  if (!board.priorityOverrides || Array.isArray(board.priorityOverrides)) board.priorityOverrides = {};
  board.priorityOverrides[id] ??= { id, at, ...decision };
}

/** How two cloud writers in worktrees of their own share a ticket: `{ files }` both change, `{ undeclared }`, or null when they cannot. */
function sideBySide(mine, theirs) {
  if (mine?.where !== "cloud" || theirs?.where !== "cloud" || !mine.worktree || !theirs.worktree || mine.worktree === theirs.worktree) return null;
  if (!mine.files?.length || !theirs.files?.length) return { undeclared: true, files: [] };
  return { files: overlappingFiles(mine.files, theirs.files) };
}

/** Authorize only concrete conflicts covered by an operator decision and return the repository used to compare them. */
function admit(orchDir, board, { unit, writer, tickets, scopeTickets = tickets, repo, placementOnly = false, changes = [], assignment, reads = {} }, values, at) {
  const conflicts = [...changes];
  const overlaps = [];
  const unreadOverlap = [];
  const target = unit ? "unit " + unit : "writer " + writer;
  const repositories = programRepositories(orchDir, board);
  const row = board.writers[writer] ?? {};
  const candidates = repositoryCandidates(board, scopeTickets, repositories);
  const scoped = [...new Set((values.priorityContext?.queue?.tickets ?? [])
    .filter(ticket => scopeTickets.includes(ticket.slug)).map(ticket => ticket.repo))];
  repo = repositoryKey(repo) ?? repositoryKey(row.repo) ?? localWriterRepository(row) ?? soleRepository(candidates) ?? soleRepository(scoped);
  if (!placementOnly) recordPriorityAssignment(board, writer, repo, tickets, values["priority-reason"], at, values.priorityContext);
  if (writer && !repo && candidates.length > 1) {
    throw new Error(`Cannot determine the repository for ${target}; the evidence names multiple repositories (${candidates.join(", ")}). Pass --repo <owner/repo> or supply a worktree with its origin.`);
  }
  for (const owner of activeOwners(orchDir, board, repositories)) {
    if (unit && owner.unit === unit || writer && owner.writer === writer && (!unit || !owner.unit)) continue;
    // With either repository unknown, run the ordinary ownership and grouping checks.
    if (repo && owner.repo && repo !== owner.repo) continue;
    if (tickets.some(ticket => owner.tickets.includes(ticket)) && releasedOwner(board, owner, reads)) continue;
    if (!placementOnly && owner.unresolved) {
      unreadOverlap.push(`reconcile the tickets of ${owner.label} before assigning ${tickets.join(", ")}; fold into ${owner.label} if related`);
    }
    for (const ticket of tickets) for (const member of owner.tickets) {
      if (ticket === member) {
        const shared = owner.unit ? null : sideBySide(assignment, board.writers[owner.writer]);
        if (shared?.undeclared) {
          unreadOverlap.push(`${owner.label} also works on ${ticket}; declare the files each job changes to check that they do not overlap`);
        } else if (!shared || shared.files.length) {
          conflicts.push(`${ticket} already belongs to ${owner.label}${shared ? ` and both change ${shared.files.join(", ")}` : ""}; fold into ${owner.label}`);
        }
        continue;
      }
      const candidate = board.surfaces?.[ticket];
      const existing = board.surfaces?.[member];
      if (!candidate || !existing) {
        // An unstaffed unit may be provisionally listed; the writer must supply evidence at admission.
        if (placementOnly || (unit && !board.writers[writer])) continue;
        unreadOverlap.push(`check overlap of ${ticket} and ${member} with --candidates <grouping file> before separating from ${owner.label}`);
        continue;
      }
      const reasons = joinReasons(candidate, existing, board.collisions);
      if (reasons.length) overlaps.push(`${ticket} shares scope with ${member} (${reasons.join(", ")}); fold into ${owner.label}`);
    }
  }
  // A writer implementing an already-authorized split inherits only its unit's exact conflicts.
  const permitted = new Set();
  if (!unit && !changes.length) {
    for (const decision of board.separations ?? []) {
      if (decision.repo && decision.repo !== repo) continue;
      if (writer && (decision.writer === writer || (decision.unit && board.units[decision.unit]?.writer === writer && !board.units[decision.unit].closed))) {
        for (const conflict of decision.conflicts) permitted.add(conflict);
      }
    }
  }
  const required = [...new Set(conflicts)].filter(conflict => !permitted.has(conflict));
  const advisory = [...new Set([...unreadOverlap, ...overlaps])].filter(conflict => !permitted.has(conflict));
  const outstanding = [...required, ...advisory];
  if (!outstanding.length) return repo;
  const reason = values["separate-reason"]?.trim();
  const report = reason ? [...new Set(unreadOverlap)] : advisory;
  if (report.length) policyAdvisory({ code: "ASSIGNMENT_OVERLAP_UNVERIFIED", directory: orchDir,
    found: report.join("; "), suggest: "refresh the grouping evidence and fold shared work into its existing owner" });
  if (!required.length && !reason) return repo;
  if (!reason) {
    // Preserve the conflict keys used by existing recorded separations.
    const repositoryProblem = writer && !repo && outstanding.some((conflict) => conflict.includes(" already belongs to "))
      ? ` Cannot determine the repository for ${target} (pass --repo <owner/repo> or supply a worktree with its origin).` : "";
    throw new Error(required.join("; ") + "." + repositoryProblem + " To separate, record --separate-reason <operator words>.");
  }
  const source = boardSeparationRuling(programRulings(orchDir), reason, tickets);
  if (!source) {
    policyAdvisory({ code: "SEPARATE_REASON_UNMATCHED", directory: orchDir,
      found: `the separate reason for ${target} (${tickets.join(", ")}) matches no operator ruling in rulings.md: ${reason}`,
      suggest: "record the operator's words in rulings.md; the separation is saved as unverified" });
  }
  (board.separations ??= []).push({ target, unit, writer, ...(repo ? { repo } : {}), tickets, conflicts: outstanding, reason,
    source: source ?? null, ...(source ? {} : { unverified: true }), at });
  return repo;
}

/** Accept a verbatim ruling citation, reusing the existing approval checks for recorded questions. */
function boardSeparationRuling(program, reason, tickets) {
  const legacy = separationRuling(program, reason, tickets);
  if (legacy) return legacy;
  for (const visible of visibleMarkdownLines(program)) {
    const line = visible.trim();
    const { ruling } = readOperatorRuling(line);
    if (!ruling || ![line, ruling.decision, ruling.quote].includes(reason)) continue;
    if (ruling.question) {
      const answer = separationRuling(line, ruling.quote, tickets);
      if (answer) return answer;
    } else if (tickets.length && tickets.every(ticket => rulingNamesScope(ruling.decision, [ticket], { exact: true }))) {
      const { date, channel, source, decision } = ruling;
      return { date, channel, source, decision };
    }
  }
  return null;
}

function placementAdvisory(orchDir, problem) {
  policyAdvisory({ code: "WRITER_PLACEMENT_UNRECORDED", directory: orchDir, found: problem,
    suggest: "record the placement with writer-placement.mjs, or the operator's keep-local words, for this writer's tickets" });
}

function programRulings(orchDir) {
  const file = path.join(orchDir, "rulings.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** A recorded fold reuses the existing writer's placement and keeps the source on the board. */
function recordFold(orchDir, board, { writer, unit, tickets }, values, at) {
  if (values["fold-reason"] === undefined) return null;
  const row = board.writers[writer];
  if (!row || row.retiredAt || row.status?.trim().toUpperCase() === "DONE" || !tickets.length || values["launch-brief"]) {
    throw new Error("--fold-reason needs new tickets for an existing active writer or its unit");
  }
  if (values["separate-reason"] !== undefined) throw new Error("record a fold and a separate assignment in distinct board commands");
  const reason = values["fold-reason"].trim();
  const source = foldRuling(programRulings(orchDir), reason, tickets, { writer, unit });
  if (!source) {
    policyAdvisory({ code: "FOLD_REASON_UNMATCHED", directory: orchDir,
      found: `the fold reason for ${tickets.join(", ")} into ${unit ? "unit " + unit : "writer " + writer} matches no operator answer in rulings.md: ${reason}`,
      suggest: "record the operator's answer naming the added tickets and destination in rulings.md; the fold is saved as unverified" });
  }
  const problem = unitFoldProblem(orchDir, board, writer, tickets);
  if (problem) throw new Error(problem);
  const fold = { writer, ...(unit ? { unit } : {}), tickets, reason, source: source ?? null, ...(source ? {} : { unverified: true }), at };
  (board.folds ??= []).push(fold);
  return fold;
}

/** Adds or extends a unit; tickets are only ever added, and the resume log records each change. */
function recordUnit(orchDir, board, name, values, at) {
  if (values.closed !== undefined) {
    const unit = board.units[name];
    if (!unit) throw new Error(`no unit ${name} on the board`);
    if (values.tickets || values["fold-reason"] !== undefined) throw new Error("--closed takes the unit's merged PR and nothing else");
    const row = board.writers[unit.writer] ?? {};
    const ref = values.closed.trim();
    const mismatch = `--closed ${values.closed} is not the PR on writer ${unit.writer ?? "(none)"}'s board row (${row.pr ? `${row.repo ?? ""}#${row.pr}` : "no PR recorded"}); a unit closes only with its own PR`;
    if (row.pr && !namesWriterPr(ref, row)) throw new Error(mismatch);
    const review = row.pr ? unitReviewProblem(orchDir, name, unit) : null;
    if (row.pr && !review) unit.closed = { pr: `${row.repo ?? ""}#${row.pr}`, at };
    else {
      try { unit.closed = closedDelivery(deliveredTickets(ref, row, unit, orchDir, values.deliveryEvidence), at); }
      catch (error) {
        const original = row.pr ? `${review}; a unit closes only after every member and PRD criterion passed code review and visual QA` : mismatch;
        throw new Error(`${original}; delivery reconciliation: ${error.message}`);
      }
    }
    write(orchDir, board, `unit ${name} closed with ${unit.closed.pr}: ${unit.tickets.join(", ")}`, at);
    appendFileSync(path.join(orchDir, "resume-log.md"), `\n## ${at.slice(0, 16).replace("T", " ")}\n- Unit ${name} (${unit.writer ?? "no writer"}) closed with ${unit.closed.pr}: ${unit.tickets.join(", ")}\n`);
    return;
  }
  const tickets = list(values.tickets);
  const boundItem = workItem();
  // The board can store opaque project keys from other trackers without a live binding.
  const portableSlug = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
  if (tickets.length === 0 || tickets.some((slug) => !boundItem.test(slug) && !portableSlug.test(slug))) {
    throw new Error("unit needs --tickets <slug,slug>: every ticket the unit delivers.");
  }
  if (board.units[name]?.closed) throw new Error(`unit ${name} is closed; start the new unit as ${freeUnitName(name, Object.keys(board.units))}, the name ticket-units.mjs group prints`);
  const previous = board.units[name];
  const added = tickets.filter((slug) => !previous?.tickets.includes(slug));
  const unit = {
    ...previous,
    tickets: [...(previous?.tickets ?? []), ...added],
    ...(values.writer ? { writer: values.writer } : {}),
    ...(values.repo ? { repo: values.repo } : {}),
    at: previous?.at ?? at,
  };
  const assigned = unit.writer !== previous?.writer ? unit.tickets : added;
  const fold = recordFold(orchDir, board, { writer: unit.writer, unit: previous?.writer === unit.writer ? name : undefined, tickets: assigned }, values, at);
  // Apply the fix cap when adding work to an existing unit.
  const foldProblem = !fold && previous?.writer && previous.writer === unit.writer ? unitFoldProblem(orchDir, board, unit.writer, added) : null;
  if (foldProblem) throw new Error(foldProblem);
  if (!fold && unit.writer && board.writers[unit.writer] && assigned.length > 0) {
    const problem = writerPlacementProblem(board.placements, unit.writer, assigned, { rulings: programRulings(orchDir), worktree: board.writers[unit.writer]?.worktree });
    if (problem) placementAdvisory(orchDir, problem);
  }
  if (assigned.length) {
    admit(orchDir, board, { unit: name, writer: unit.writer, tickets: assigned, scopeTickets: unit.tickets,
      repo: unitAdmissionRepository(board, unit) }, values, at);
    if (unit.writer) adviseAssignmentStatus(orchDir, assigned);
  }
  board.units[name] = unit;
  const change = previous ? (added.length ? `folded ${added.join(", ")}` : "updated") : "started";
  write(orchDir, board, `unit ${name} ${change}: ${unit.tickets.join(", ")}`, at);
  appendFileSync(path.join(orchDir, "resume-log.md"), `\n## ${at.slice(0, 16).replace("T", " ")}\n- Unit ${name} (${unit.writer ?? "no writer yet"}) ${change}: ${unit.tickets.join(", ")}\n`);
}

async function main(argv) {
  const [workDir, action, ...rest] = argv;
  // A complete citation from rulings.md begins with a Markdown list dash.
  const source = rest.indexOf("--ruling-source");
  const endOfOptions = rest.indexOf("--");
  if (source >= 0 && (endOfOptions < 0 || source < endOfOptions) && rest[source + 1]?.startsWith("- ")) {
    rest.splice(source, 2, `--ruling-source=${rest[source + 1]}`);
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      pr: { type: "string" }, repo: { type: "string" }, head: { type: "string" }, status: { type: "string" }, deps: { type: "string" },
      to: { type: "string" }, kind: { type: "string" }, reference: { type: "string" },
      pushed: { type: "string", multiple: true }, threads: { type: "string", multiple: true }, now: { type: "string" },
      runtime: { type: "string" }, owner: { type: "string" }, text: { type: "string" }, ready: { type: "string" }, id: { type: "string" }, "waiting-on-operator": { type: "boolean" },
      worktree: { type: "string" }, base: { type: "string" }, where: { type: "string" }, tickets: { type: "string" }, writer: { type: "string" }, closed: { type: "string" },
      evidence: { type: "string" }, "keep-local": { type: "string" }, "ruling-source": { type: "string" },
      "scope-locked": { type: "string" },
      "import-request": { type: "string" }, "lane-receipt": { type: "string" },
      candidates: { type: "string" }, branch: { type: "string" }, files: { type: "string" }, "separate-reason": { type: "string" }, "fold-reason": { type: "string" },
      "launch-brief": { type: "string" }, "cloud-command": { type: "string" }, experiment: { type: "string" }, "writer-kind": { type: "string" },
      reason: { type: "string" }, "visual-qa": { type: "string" }, retired: { type: "boolean" }, body: { type: "string" },
      "operator-id": { type: "string" }, order: { type: "string" }, "priority-reason": { type: "string" },
      "parked-minutes": { type: "string" },
      recommendation: { type: "string" }, blocked: { type: "string" },
      "issue-id": { type: "string" }, "decision-action": { type: "string" },
    },
  });
  if (!workDir || !ACTIONS.includes(action)) {
    throw new Error(`Usage: board.mjs <orchDir> ${ACTIONS.join("|")} ...`);
  }
  const { dir: orchDir, home } = resolveWorkDir(workDir);
  if ((action === "retire" && values.pr) || (action === "unit" && values.closed)) {
    const inputs = deliveryInputs(readBoard(orchDir), action, positionals[0], values, orchDir);
    if (inputs) {
      const { row, tickets } = inputs;
      const lookup = ticketStatusLookup(providerDataOr(sessionBinding(row.worktree), "tickets", "statusLookup", null));
      values.deliveryEvidence = { key: deliveryKey(row, tickets), states: new Map(tickets.map(ticket => [ticket, lookup(ticket)])) };
    }
  }
  const needsPriority = ["placement", "unit", "priority-note"].includes(action)
    || (action === "writer" && (values.tickets || values["launch-brief"]));
  const priorityInputs = ({ priority, scope, eligibility, categories, trackerProvider, writers, units }, rulings) =>
    JSON.stringify([priority, scope, eligibility, categories, trackerProvider, writers, units, rulings]);
  let observedInputs;
  let priorityContext;
  if (needsPriority) {
    const board = readBoard(orchDir);
    if (board.priority) {
      const rulings = programRulings(orchDir);
      observedInputs = priorityInputs(board, rulings);
      try {
        const queue = readProgramQueueSnapshot(orchDir, { ...board, rulings });
        if (queue) {
          for (const line of queue.diagnostics) process.stderr.write(line + "\n");
          priorityContext = { queue, staffing: observeStaffing(orchDir, board, queue.tickets) };
        }
      } catch (error) {
        process.stderr.write(`PRIORITY-UNVERIFIED ${error.message}\n`);
      }
    }
  }
  // In a fleet home, status and watch-lines record writer retirements, so they write too.
  const readOnly = ["pending", "watch-exclusions", "priority-note"].includes(action) || (!home && ["status", "watch-lines"].includes(action));
  const release = readOnly ? null : await acquireLedgerLock(orchDir, { file: "board.lock" });
  try {
    const board = readBoard(orchDir);
    if (priorityContext) {
      values.priorityContext = observedInputs === priorityInputs(board, programRulings(orchDir)) ? priorityContext : { changed: true };
    }
    if (action === "priority-note") {
      if (!board.priority) return 0;
      const [writer] = positionals;
      const row = board.writers[writer];
      const brief = values["launch-brief"] ? briefTickets(readFileSync(values["launch-brief"], "utf8")) : [];
      const tickets = brief.length ? brief : values.tickets ? list(values.tickets) : row?.tickets ?? [];
      recordPriorityAssignment(board, writer, row?.repo, tickets, values["priority-reason"], null, values.priorityContext, { record: false });
      return 0;
    }
    return await boardAction({ workDir, action, values, positionals, orchDir, home, board });
  }
  finally { release?.(); }
}

async function boardAction({ workDir, action, values, positionals, orchDir, home, board }) {
  if (values.candidates && ["placement", "unit", "writer"].includes(action)) recordCandidates(board, values.candidates);
  const now = values.now ? Date.parse(values.now) : Date.now();
  const at = new Date(now).toISOString();
  if (["park-pr", "answer-pr", "close-pr-decisions"].includes(action)) {
    if (!home) throw new Error("PR decisions require a program in a fleet home");
    const repo = repositoryKey(values.repo);
    const pr = Number(values.pr);
    if (!repo || !/^[1-9]\d*$/.test(values.pr ?? "") || !Number.isSafeInteger(pr)) {
      throw new Error(`Usage: board.mjs <program> ${action} --repo <owner/repo> --pr <number> [--id <decision> --text <question or answer>]`);
    }
    const decision = { repo, pr, decisionId: values.id, now };
    if (action === "close-pr-decisions") {
      const pull = readPull({ repo, pr });
      if (!["MERGED", "CLOSED"].includes(pull.state) || Number(pull.number) !== pr
        || pull.url?.toLowerCase() !== `https://github.com/${repo}/pull/${pr}`) {
        throw new Error(`${repo}#${pr} is not verified merged or closed`);
      }
      await closeRecordedDecisions(orchDir, { repo, pr, state: pull.state }, now);
    } else {
      if (action === "park-pr") {
        await recordDecision(orchDir, { ...decision, question: values.text, recommendation: values.recommendation,
          blocked: values.blocked, writer: values.writer });
        const watched = path.join(orchDir, "prs.txt");
        const entries = existsSync(watched) ? readFileSync(watched, "utf8").split(/\r?\n/) : [];
        if (!entries.some(line => {
          const [name, number] = line.trim().split(/\s+/);
          return repositoryKey(name) === repo && number === String(pr);
        })) {
          const newline = entries.at(-1) ? "\n" : "";
          appendFileSync(watched, `${newline}${repo} ${pr}\n`);
        }
      } else {
        await answerDecision(orchDir, { ...decision, answer: values.text, source: values["ruling-source"] });
      }
      writeAttention(orchDir, now);
    }
    return 0;
  }
  if (action === "program-scope") {
    board.scope = programScope(JSON.parse(values.text ?? "null"));
    const binding = sessionBinding(values.worktree);
    if (binding?.state === "bound") board.trackerProvider = binding;
    write(orchDir, board, "program scope recorded", at);
    return 0;
  }
  if (action === "eligibility" || action === "priority-category") {
    const ticket = { repo: repositoryKey(values.repo), id: values["issue-id"], slug: positionals[0] };
    if (!ticket.repo || !/^[\w.-]+$/.test(ticket.id ?? "") || !/^[\w.-]+$/.test(ticket.slug ?? "")) {
      throw new Error("Usage: provide a ticket slug, --repo and --issue-id");
    }
    const key = ticketKey(ticket);
    const citation = values["ruling-source"];
    const rulings = programRulings(orchDir);
    if (action === "eligibility") {
      const decision = { action: values["decision-action"], citation, at };
      if (!eligibilityRuling(decision, ticket, rulings)) throw new Error("Usage: provide a matching operator decision and source");
      const slot = ["hold", "release"].includes(decision.action) ? "hold" : "scope";
      (board.eligibility ??= {})[key] ??= {};
      board.eligibility[key][slot] = decision;
    } else {
      if (!board.priority?.order.includes(values.kind) || values.kind === "assigned-existing"
        || !rulings.split(/\r?\n/).includes(citation)
        || !rulingNamesScope(readOperatorRuling(citation).ruling?.quote ?? "", [ticket.slug], { exact: true })) {
        throw new Error("Usage: provide a configured priority category and its sourced ticket classification");
      }
      (board.categories ??= {})[key] = { category: values.kind, citation, at };
    }
    write(orchDir, board, `${action} ${key}`, at);
    return 0;
  }

  if (action === "priority") {
    const order = list(values.order);
    const ruling = values["ruling-source"];
    const baseline = list(values.tickets);
    if (!board.scope || !order.length || order.some(rank => !/^[a-z][a-z0-9-]*$/.test(rank))
      || (order.includes("assigned-existing") && values.tickets === undefined)
      || baseline.some(key => !/^[\w.-]+\/[\w.-]+#[\w.-]+$/.test(key))
      || new Set(order).size !== order.length || !readOperatorRuling(ruling).ruling
      || !programRulings(orchDir).split(/\r?\n/).includes(ruling)) {
      throw new Error("Usage: set program scope, then priority --order <ranks> --tickets <baseline repo#issue IDs> --ruling-source <line>");
    }
    const parkedMinutes = Number(values["parked-minutes"] ?? board.parkedMinutes ?? 30);
    if (!Number.isSafeInteger(parkedMinutes) || parkedMinutes < 1) throw new Error("--parked-minutes needs a positive integer");
    board.priority = { order, baseline: [...new Set(baseline)], ruling, version: at };
    board.parkedMinutes = parkedMinutes;
    write(orchDir, board, `priority order: ${order.join(", ")}`, at);
    return 0;
  }
  const automatic = ["status", "watch-lines", "watch-exclusions"].includes(action);
  const retire = (name, pr) => {
    const { REMOTE_HOST: remoteHost, REMOTE_STATE_DIR: remoteStateDir } = readConfig(resolveWorkDir(workDir));
    return writerRetirement({ dir: orchDir, name, row: board.writers[name], pr, at, readPull, remoteHost, remoteStateDir });
  };
  if (automatic && home) {
    const records = Object.keys(board.writers).flatMap((name) => {
      const { record } = retire(name);
      return record ? [[name, record]] : [];
    });
    if (records.length) {
      Object.assign(board.writers, Object.fromEntries(records));
      if (action !== "watch-exclusions") {
        for (const [, { retiredPr }] of records) {
          if (retiredPr) await closeRecordedDecisions(orchDir, { ...retiredPr, pr: retiredPr.number }, now);
        }
        write(orchDir, board, records.map(([name, row]) => `${name}: retired (${row.retiredReason})`).join(", "), at);
      }
    }
  }
  if (action === "watch-exclusions") {
    for (const line of retirementExclusions(board.writers)) process.stdout.write(line + "\n");
    return 0;
  }
  const capacity = () => {
    const staleSeconds = configuredStaleSeconds(orchDir);
    const rows = usageStatuses(readUsageReadings(orchDir), { now, staleSeconds });
    const { MOVE_AT_PERCENT } = readConfig(resolveWorkDir(workDir));
    const runtime = runtimeMixLine(board.writers, rows, { now, staleSeconds, moveAt: Number(MOVE_AT_PERCENT || 80) });
    const { missing, idle } = cloudCapacityLines(orchDir, board.writers, { now, staleSeconds });
    return { usage: usageProblems(rows), missing, signals: [...idle, ...(runtime ? [runtime] : [])] };
  };
  if (action === "watch-lines") {
    for (const line of incidentAlerts(orchDir)) process.stdout.write(`board ${line}\n`);
    for (const line of missingHandoffs(board, orchDir, now)) process.stdout.write(`board ${line}\n`);
    for (const line of [...capacity().signals, ...cloudPlacementLines(orchDir, board, programRulings(orchDir))]) process.stdout.write(`board ${line}\n`);
    for (const line of unreadyCommits(board, pushedHeads(board, values.pushed ?? []))) process.stdout.write(`board ${line}\n`);
    for (const line of heldPullProblems(board.writers)) process.stdout.write(`board ${line}\n`);
    for (const line of noHeadRows(board)) process.stdout.write(`board ${line}\n`);
    const { unanswered, unacked } = lateQuestions(board, now);
    const scope = scopeProblems(board, now);
    for (const entry of unanswered) process.stdout.write(`board QUESTION-UNANSWERED ${entry.writer} ${entry.id}\n`);
    for (const entry of unacked) process.stdout.write(`board UNACKED ${entry.writer} ${entry.id}\n`);
    for (const entry of scope.unacked) process.stdout.write(`board UNACKED-SCOPE ${entry.item} ${entry.writer}\n`);
    for (const entry of scope.notStarted) process.stdout.write(`board SCOPE-NOT-STARTED ${entry.item} ${entry.writer}\n`);
    return 0;
  }
  if (action === "status") {
    for (const line of incidentAlerts(orchDir)) process.stdout.write(`${line}\n`);
    // Local board status is still useful while the provider's startup probes are pending.
    const probe = providerProbeProblem(sessionBinding());
    const hasTracker = !probe && trackerBound();
    if (probe) process.stdout.write(`TRACKER-STATUS-UNCHECKED ${probe}\n`);
    const ticketFindings = hasTracker ? liveTicketStatusFindings(readStatusSnapshot(path.join(orchDir, "status-audit.json")), board.units, board.writers) : [];
    for (const finding of ticketFindings) process.stdout.write(ticketStatusLine(finding) + "\n");
    const pushed = pushedHeads(board, values.pushed ?? []);
    const stale = staleRows(board, pushed);
    const commits = unreadyCommits(board, pushed);
    const holds = heldPullProblems(board.writers);
    const { usage, missing: cloud, signals } = capacity();
    for (const line of signals) process.stdout.write(`${line}\n`);
    for (const line of cloud) process.stdout.write(`${line}\n`);
    for (const line of commits) process.stdout.write(`${line}\n`);
    for (const line of holds) process.stdout.write(`${line}\n`);
    for (const line of noHeadRows(board)) process.stdout.write(`${line}\n`);
    for (const row of stale) process.stdout.write(`STALE ${row.name} board head ${row.head}, pushed ${row.pushed}\n`);
    const open = untold(board);
    for (const entry of open) process.stdout.write(`UNTOLD ${entry.item} ${entry.recipient}\n`);
    const slow = slowRows(board, threadCounts(board, values.threads ?? []), now);
    for (const row of slow) {
      const threads = row.threads === 1 ? "thread" : "threads";
      process.stdout.write(`SLOW ${row.name} no push for ${row.minutes}m with ${row.threads} unresolved human ${threads}; verify posted replies and resolve eligible threads now; hand remaining work to a Claude writer\n`);
    }
    const duties = unownedDuties(board, readHelpers(orchDir));
    for (const entry of duties) process.stdout.write(`UNOWNED-DUTY ${entry.duty} owner ${entry.owner} ${entry.why}\n`);
    const members = unitMemberProblems(board.units, board.writers, readSessionRecord);
    for (const line of members) process.stdout.write(`${line}\n`);
    const reviews = unitReviewLines(orchDir, board);
    for (const line of reviews) process.stdout.write(`${line}\n`);
    const missing = missingDuties(board, requiredDuties(orchDir, hasTracker));
    for (const duty of missing) process.stdout.write(`MISSING-DUTY ${duty}: give it an owner with board.mjs <orchDir> duty ${duty} --owner <orchestrator|writer|helper>\n`);
    const { unanswered, unacked } = lateQuestions(board, now);
    for (const entry of unanswered) process.stdout.write(`QUESTION-UNANSWERED ${entry.writer} ${entry.id} ${entry.minutes}m: ${entry.text.slice(0, 160)}\n`);
    for (const entry of unacked) process.stdout.write(`UNACKED ${entry.writer} ${entry.id} ${entry.minutes}m: the writer has not acknowledged your answer; it is likely in a long turn, so escalate\n`);
    const scope = scopeProblems(board, now);
    for (const entry of scope.unacked) {
      process.stdout.write(`UNACKED-SCOPE ${entry.item} ${entry.writer} ${entry.minutes}m: the writer has not acknowledged this scope change; it is likely in one long turn and has not read it, so interrupt it or stop and relaunch it with the change in its prompt\n`);
    }
    for (const entry of scope.notStarted) {
      process.stdout.write(`SCOPE-NOT-STARTED ${entry.item} ${entry.writer} ${entry.minutes}m: its worktree is clean at ${entry.head.slice(0, 10)}, the head it had when the change was sent; ask what it is doing this minute, or stop and relaunch it\n`);
    }
    for (const line of usage) process.stdout.write(`${line}\n`);
    for (const line of [...placementLines(board), ...cloudPlacementLines(orchDir, board, programRulings(orchDir))]) process.stdout.write(`${line}\n`);
    const visual = Object.entries(board.writers).flatMap(([writer, row]) => {
      const problem = readyVisualQaProblem(row);
      return problem ? [`VISUAL-QA-MISSING ${writer} ${row.ready}: ${problem}; it is not ready`] : [];
    });
    for (const line of visual) process.stdout.write(`${line}\n`);
    const unchecked = uncheckedLaunches(orchDir, { board, helpers: readHelpers(orchDir), now });
    for (const line of unchecked) process.stdout.write(`${line}\n`);
    const asked = [...unanswered, ...unacked, ...scope.unacked, ...scope.notStarted];
    const watched = ["sessions.txt", "prs.txt"].some((file) => existsSync(path.join(orchDir, file)));
    const watcher = watched ? watcherState(orchDir, now) : { ok: true };
    if (!watcher.ok) process.stdout.write(`WATCHER-MISSING ${watcher.line.replace("watcher MISSING", "")}: re-arm watch.sh now (run_in_background)\n`);
    for (const { name: writer, where } of unwatchedWriters(orchDir, board.writers)) {
      process.stdout.write(`UNWATCHED ${writer} ${where}: no sessions.txt line names it, so the watcher never reports its turns; add the line: ${where} ${writer}\n`);
    }
    const home = watched || resolveWorkDir(workDir).home ? homeProblems(orchDir) : [];
    for (const line of home) process.stdout.write(`${line}\n`);
    process.stdout.write(`board: ${Object.keys(board.writers).length} writers, ${stale.length} stale, ${open.length} untold, ${slow.length} slow, ${duties.length + missing.length} unowned duties, ${unanswered.length} unanswered, ${unacked.length} unacked, ${scope.unacked.length} scope unacked, ${scope.notStarted.length} scope not started, ${usage.length} usage problems, ${cloud.length} cloud validation gaps, ${members.length} unit member problems, ${reviews.length} units unreviewed${watcher.ok ? "" : ", watcher missing"}${home.length > 0 ? `, ${home.length} outside the fleet home` : ""}\n`);
    return unchecked.length + ticketFindings.length + signals.length + cloud.length + reviews.length + holds.length + stale.length + open.length + slow.length + duties.length + missing.length + asked.length + usage.length + home.length + (watcher.ok ? 0 : 1) === 0 ? 0 : 1;
  }
  const [name, recipient] = positionals;
  if (!name) {
    throw new Error(`${action} needs a name.`);
  }
  if (action === "hold-pr" || action === "merge-list-add") {
    setMergeList(orchDir, board, name, action, values.reason, at);
    return 0;
  }
  if (action === "pending") {
    const pending = pendingFor(board, name);
    for (const entry of pending) process.stdout.write(`${entry.kind} ${entry.id}: ${entry.text}\n`);
    process.stdout.write(pending.length > 0
      ? `pending: ${pending.length}; apply each, then acknowledge it with board.mjs <orchDir> ack ${name} --id <id> and say in your next status what you applied\n`
      : "pending: none\n");
    return pending.length > 0 ? 1 : 0;
  }
  if (["question", "answered", "ack"].includes(action)) {
    if (!/^[\w.:-]{1,40}$/.test(values.id ?? "")) {
      throw new Error(`${action} needs --id <question id>; the answer echoes it and the writer acknowledges it.`);
    }
    const key = `${name}/${values.id}`;
    const change = board.deliveries[values.id];
    if (action === "question") {
      if (!values.text?.trim()) throw new Error("question needs --text <the question and the default you proceed on>.");
      board.questions[key] = { writer: name, id: values.id, text: values.text.trim(), at,
        ...(values["waiting-on-operator"] ? { waitingOnOperator: true } : {}) };
    } else if (action === "ack" && !board.questions[key] && change?.kind === "scope" && change.to.includes(name)) {
      change.acked = { ...change.acked, [name]: at };
    } else if (!board.questions[key]) {
      throw new Error(`no question or scope change ${values.id} for ${name} is recorded.`);
    } else if (action === "answered") {
      if (board.questions[key].waitingOnOperator && !values.text?.trim()) {
        throw new Error("record the operator's answer with --text.");
      }
      board.questions[key].answeredAt = at;
      if (values.text?.trim()) board.questions[key].answer = values.text.trim();
    } else {
      if (board.questions[key].waitingOnOperator && !board.questions[key].answeredAt) {
        throw new Error(`record an answer to ${values.id} before acknowledging it.`);
      }
      delete board.questions[key];
    }
    write(orchDir, board, `${name} ${action} ${values.id}`, at);
    return 0;
  }
  if (action === "duty") {
    if (!values.owner) {
      throw new Error("duty needs --owner <orchestrator|writer|helper>; a standing duty is never left without one.");
    }
    board.duties[name] = { owner: values.owner, at };
    write(orchDir, board, `duty ${name}: ${values.owner}`, at);
    return 0;
  }
  if (action === "unit") {
    recordUnit(orchDir, board, name, values, at);
    return 0;
  }
  if (action === "placement") {
    const evidence = values.evidence === undefined ? undefined : readPlacementEvidence(path.resolve(values.evidence));
    const hasImport = values["import-request"] || values["lane-receipt"];
    if (hasImport && !(values.worktree && values["import-request"] && values["lane-receipt"])) {
      throw new Error("record a cloud import with --worktree <path> --import-request <file> --lane-receipt <receipt basename>");
    }
    const imported = hasImport ? { worktree: values.worktree, requestFile: values["import-request"], laneReceiptName: values["lane-receipt"] } : undefined;
    const decision = recordPlacement(board.placements, name, {
      directory: orchDir, evidence, keepLocal: values["keep-local"], rulingSource: values["ruling-source"], rulings: programRulings(orchDir), imported,
    }, at);
    const reads = {};
    const owner = activeOwners(orchDir, board).find(current => current.tickets.includes(name) && !releasedOwner(board, current, reads));
    if (values.writer || !owner) {
      admit(orchDir, board, { writer: values.writer, tickets: [name], repo: values.repo, placementOnly: !values.writer, reads }, values, at);
    }
    write(orchDir, board, `placement ${name}: ${decision.placement}${decision.keepLocal ? `, kept local: ${decision.keepLocal.reason}` : ""} (${decision.reason})`, at);
    process.stdout.write(`PLACEMENT ${name} ${decision.placement}: ${decision.reason}\n`);
    return 0;
  }
  if (action === "move") {
    const locationFields = ["runtime", "where", "worktree"];
    if (recipient !== undefined || !locationFields.some(field => values[field] !== undefined)
      || Object.keys(values).some(field => ![...locationFields, "now"].includes(field))) {
      throw new Error("move needs a writer and at least one of --worktree, --runtime or --where");
    }
    if (!Object.hasOwn(board.writers, name)) throw new Error(`no board writer ${name} is recorded`);
    const row = board.writers[name];
    if (row.retiredAt) throw new Error(`writer ${name} is retired`);
    const changes = Object.entries(writerLocation(values)).filter(([key, value]) => value !== undefined && value !== row[key]);
    if (!changes.length) return 0;
    const moved = { ...row, ...Object.fromEntries(changes), updatedAt: at };
    // A different checkout needs new source evidence. The PR and its merge controls still belong to the assignment.
    if (changes.some(([key]) => key === "worktree" || key === "where")) {
      const repo = row.repo ?? localWriterRepository(row);
      if (repo) moved.repo = repo;
      for (const key of ["branch", "head", "headAt", "ready", "readyHeads", "visualQa", "trustedBase"]) delete moved[key];
    }
    board.writers[name] = moved;
    const route = changes.map(([key, value]) => `${key} ${row[key] ?? "unset"} -> ${value}`).join(", ");
    write(orchDir, board, `${name}: moved (${route})`, at);
    return 0;
  }
  if (action === "retire") {
    const row = board.writers[name];
    if (!row) throw new Error(`no board writer ${name} is recorded`);
    if (values.pr) {
      if (values.reason) throw new Error("retire takes either verified --pr or --reason");
      const units = Object.values(board.units).filter(unit => unit.writer === name && !unit.closed);
      const tickets = [...new Set([...writerTickets(board, name, row), ...units.flatMap(unit => unit.tickets)])];
      const delivery = deliveredTickets(values.pr.trim(), row, { tickets }, orchDir, values.deliveryEvidence);
      await closeRecordedDecisions(orchDir, { repo: delivery.repo, pr: delivery.number, state: "MERGED" }, now);
      releaseTerminalHold(orchDir, row);
      for (const unit of units) unit.closed = closedDelivery(delivery, at);
      const retiredReason = delivery.unverified ? `merged ${delivery.repo}#${delivery.number}; unverified: ${delivery.unverified.join("; ")}`
        : `merged ${delivery.repo}#${delivery.number}; all assigned tickets are DONE`;
      board.writers[name] = { ...row, repo: delivery.repo, pr: String(delivery.number), retiredAt: at, retiredReason, retiredPr: delivery, updatedAt: at };
      write(orchDir, board, `${name}: retired (${retiredReason})`, at);
      return 0;
    }
    if (!values.reason?.trim()) throw new Error("retire needs --pr <merged PR> or --reason <terminal reason>");
    releaseTerminalHold(orchDir, row);
    board.writers[name] = { ...row, retiredAt: at, retiredReason: values.reason.trim(), updatedAt: at };
    write(orchDir, board, `${name}: retired (${values.reason.trim()})`, at);
    return 0;
  }
  if (action === "writer") {
    for (const field of ["pr", "repo", "branch"]) {
      if (values[field] !== undefined && !values[field].trim()) throw new Error(`--${field} needs a nonempty value`);
    }
    if (values.retired) {
      if (!values.pr || Object.keys(values).some((key) => !["retired", "pr", "now"].includes(key))) throw new Error("--retired needs only the writer’s exact bound --pr <n>");
      const { record, problem } = retire(name, values.pr);
      if (problem) throw new Error(problem);
      if (record) {
        board.writers[name] = record;
        write(orchDir, board, `${name}: retired (${record.retiredReason})`, at);
      }
      return 0;
    }
    const { runtime, where, worktree } = writerLocation(values);
    const shapeProblem = board.writers[name] ? null : writerShapeProblem(programShape(orchDir), Object.keys(board.writers));
    if (shapeProblem) throw new Error(shapeProblem);
    const isNew = !board.writers[name];
    let row = board.writers[name] ?? {};
    if (row.retiredAt) throw new Error(`writer ${name} retired at ${row.retiredAt}; use a fresh writer name to take new work`);
    const brief = values["launch-brief"] ? readFileSync(values["launch-brief"], "utf8") : null;
    const ticket = brief && briefTicket(brief);
    // The brief's ticket header takes precedence over the launch's fallback ticket.
    const named = ticket ? (board.writers[name] && !board.scope ? [] : briefTickets(brief)) : list(values.tickets);
    const known = board.writers[name] ? writerTickets(board, name) : [];
    const taking = board.writers[name] ? named.filter(ticket => !known.includes(ticket)) : writerTickets(board, name, { tickets: named });
    const fold = recordFold(orchDir, board, { writer: name, tickets: taking }, values, at);
    const assignedFolds = foldedTickets(board, name);
    const needsPlacement = taking.filter(ticket => !assignedFolds.has(ticket));
    const placementContext = { rulings: programRulings(orchDir), worktree: values.worktree ?? row.worktree };
    if (brief !== null) {
      const launchTickets = writerTickets(board, name, { tickets: [...known, ...named, ...briefTickets(brief)] }).filter(item => !assignedFolds.has(item));
      recordLaunchPlacements(board.placements, launchTickets, brief, at);
      if (values.where !== "cloud" && values["cloud-command"]) {
        const cloud = cloudPlacementCandidates(board.placements, launchTickets, placementContext);
        if (cloud.length) policyAdvisory({ code: "WRITER_CLOUD_PLACEMENT", directory: orchDir,
          found: `${name}: ${cloud.map(({ ticket, reason }) => `${ticket} (${reason})`).join(", ")}`,
          suggest: `Start from the same brief with ${values["cloud-command"]}; this requested laptop launch continues` });
      }
    } else if (values.where !== "cloud" && !fold && (needsPlacement.length > 0 || !board.writers[name])) {
      const problem = writerPlacementProblem(board.placements, name, needsPlacement, placementContext);
      if (problem) placementAdvisory(orchDir, problem);
    }
    let branch = values.branch;
    const localTree = worktree ?? row.worktree;
    const repo = values.repo ?? row.repo ?? localWriterRepository({ where: values.where ?? row.where, worktree: localTree });
    if (values.repo !== undefined && !repositoryKey(values.repo)) throw new Error("--repo needs <owner/repo>");
    if (localTree && (values.where ?? row.where) !== "remote") {
      let observedBranch;
      try { observedBranch = repositoryGit(localTree, ["symbolic-ref", "--short", "HEAD"]); } catch { /* Detached or unavailable tree. */ }
      branch = observedBranch ?? branch;
    }
    const sameAssignment = !taking.length && writerTickets(board, name).length > 0
      && (worktree === undefined || worktree === row.worktree)
      && (values.repo === undefined || values.repo === row.repo)
      && (values.where === undefined || values.where === row.where);
    const merged = sameAssignment && mergedFollowUp(row, values.pr, branch);
    if (merged) {
      await closeRecordedDecisions(orchDir, { repo: merged.repo, pr: merged.number, state: merged.state }, now);
      row = { ...row, mergedPulls: withMergedPull(row, merged) };
      // A follow-up needs its own head, readiness, QA, base and merge admission.
      for (const key of ["pr", "branch", "head", "headAt", "ready", "readyHeads", "visualQa", "trustedBase", "status", "doneAt", "resumedAt", "mergeListed", "mergeHold"]) {
        delete row[key];
      }
    }
    if (!merged && ((row.branch && branch && branch !== row.branch)
      || (row.pr && values.pr && String(row.pr) !== String(values.pr)))) {
      row = { ...row };
      for (const key of ["head", "headAt", "ready", "readyHeads", "visualQa", "trustedBase"]) delete row[key];
    }
    const changes = [];
    for (const [key, next] of Object.entries({ worktree, repo: values.repo })) {
      if (row[key] && next && next !== row[key]) changes.push(`writer ${name} already owns ${key} ${row[key]}; requested ${next}`);
    }
    const files = values.files === undefined ? row.files : declaredFiles(list(values.files));
    const refiled = !isNew && values.files !== undefined && files.join() !== row.files?.join();
    const admittedRepo = taking.length || changes.length || refiled ? admit(orchDir, board, { writer: name,
      assignment: { where: where ?? row.where, worktree: worktree ?? row.worktree, files },
      tickets: changes.length || refiled ? writerTickets(board, name, { tickets: [...(row.tickets ?? []), ...named] }) : taking,
      scopeTickets: [...(row.tickets ?? []), ...taking], repo, changes }, values, at) : undefined;
    adviseAssignmentStatus(orchDir, [...new Set([...named, ...taking])]);
    const update = Object.fromEntries(Object.entries({ pr: values.pr, repo: values.repo ?? (board.scope ? admittedRepo ?? repo ?? undefined : undefined), branch: branch === row.branch ? undefined : branch,
      head: values.head, ready: values.ready, status: values.status, runtime, worktree, where, files: files === row.files ? undefined : files })
      .filter(([, value]) => value !== undefined));
    if (named.length > 0 || ticket) update.tickets = [...new Set([...(row.tickets ?? []), ...named, ...(ticket ? [ticket] : [])])];
    if (values["scope-locked"] !== undefined) {
      const next = { ...row, ...update };
      const lock = writerScopeLock({ directory: orchDir, row: next, tickets: writerTickets(board, name, next), quote: values["scope-locked"],
        source: values["ruling-source"], rulings: programRulings(orchDir), at });
      if (lock && lock !== row.scopeLock) update.scopeLock = lock;
      else if (Object.keys(values).every((key) => ["scope-locked", "ruling-source", "now"].includes(key))) return 0;
    }
    if (values.base !== undefined) {
      const root = worktree ?? row.worktree;
      if (!root || !/^(?:[a-f0-9]{40}|(?:refs\/remotes\/)?[^/\s]+\/.+)$/i.test(values.base)) {
        throw new Error('--base needs an orchestrator-verified remote ref or full base OID and a worktree');
      }
      update.trustedBase = (values.where ?? row.where) === 'remote'
        ? { ref: values.base, oid: /^[a-f0-9]{40}$/i.test(values.base) ? values.base : null }
        : { ref: values.base, oid: repositoryGit(root, ['rev-parse', '--verify', '--end-of-options', `${values.base}^{commit}`]) };
      if (!update.trustedBase.oid) throw new Error('a remote writer needs --base <full OID>');
    }
    if (values.ready && (values.where ?? row.where) === 'remote') {
      if (!/^[a-f0-9]{7,40}$/i.test(values.ready) || !(update.trustedBase ?? row.trustedBase)) {
        throw new Error('a remote push-ready declaration needs a SHA and recorded full base OID');
      }
    } else if (values.ready && (worktree ?? row.worktree)) {
      const root = worktree ?? row.worktree;
      const git = (...args) => repositoryGit(root, args);
      const ready = git('rev-parse', '--verify', '--end-of-options', `${values.ready}^{commit}`);
      let published;
      try { published = git('rev-parse', '@{upstream}'); } catch { published = null; }
      const inherited = trustedBaseOid({ ...row, ...update }, git, published);
      if (!inherited) throw new Error('Record a trusted base before declaring push-ready source');
      let parent = false;
      try { git('merge-base', '--is-ancestor', ready, inherited); parent = true; } catch { /* Not inherited. */ }
      if (parent) {
        throw new Error('trusted base commits are inherited, never writer push-ready declarations');
      }
    }
    if (values.ready) {
      const root = worktree ?? row.worktree;
      const local = root && (values.where ?? row.where) !== "remote";
      const full = local ? repositoryGit(root, ["rev-parse", "--verify", "--end-of-options", `${values.ready}^{commit}`]) : values.ready;
      const readRemote = !local && (values.where ?? row.where) === "remote"
        ? (args) => remoteWriterRead(readConfig(resolveWorkDir(orchDir)).REMOTE_HOST, args) : undefined;
      update.visualQa = readyVisualQa({ ...row, ...update, worktree: root }, full, values["visual-qa"], readHelpers(orchDir), {
        readRemote, rulings: programRulings(orchDir),
      });
    }
    if (values.ready) update.readyHeads = [...new Set([...(row.readyHeads ?? []), row.ready, values.ready].filter(Boolean))];
    if (values.status !== undefined) {
      update.doneAt = values.status.trim().toUpperCase() === "DONE" ? (row.doneAt ?? at) : null;
      if (row.resumedAt) update.resumedAt = null;
    } else if (!isNew && (taking.length || brief !== null) && row.status?.trim().toUpperCase() === "DONE") {
      // New work or a new turn: a merge from before it no longer shows that this writer is finished.
      update.resumedAt = at;
    }
    const replacedPull = (update.pr !== undefined && String(update.pr) !== String(row.pr))
      || (update.repo !== undefined && update.repo.toLowerCase() !== row.repo?.toLowerCase());
    if (replacedPull) releaseTerminalHold(orchDir, row);
    if (replacedPull && row.mergeListed) delete row.mergeListed;
    const moved = values.head !== undefined && values.head !== row.head;
    board.writers[name] = { ...row, ...update, ...(values.deps === undefined ? {} : { deps: list(values.deps) }), ...(moved ? { headAt: at } : {}),
      startedAt: row.startedAt ?? (board.writers[name] ? undefined : at), updatedAt: at };
    const logged = Object.entries(update).map(([key, value]) => {
      if (key === "visualQa") return `visual QA ${value.required ? "covered" : "not required"} (${value.reason})`;
      return key === "scopeLock" ? `scope locked for ${value.ticket}` : `${key} ${value}`;
    });
    if (merged) logged.unshift(`${merged.repo}#${merged.number} merged`);
    write(orchDir, board, `${name}: ${logged.join(", ") || "touched"}`, at);
    recordFleetJobs(orchDir, name, { isNew, writerKind: values["writer-kind"], ready: values.ready });
    return 0;
  }
  if (action === "deliver") {
    const to = list(values.to);
    const kind = values.kind ?? "note";
    if (to.length === 0 || !KINDS.has(kind)) {
      throw new Error("deliver needs --to <a,b> and a --kind of ruling, checkpoint or note.");
    }
    const previous = board.deliveries[name];
    const recipients = [...new Set([...(previous?.to ?? []), ...to])];
    if (kind === "scope") adviseScopeDelivery(orchDir, board.writers, recipients);
    if (kind === "ruling" && !values.reference) {
      throw new Error("a ruling is saved once as a reference file (its screenshots beside it); pass --reference <file>.");
    }
    const versionRecord = existsSync(path.join(orchDir, "plugin-version.json"))
      ? JSON.parse(readFileSync(path.join(orchDir, "plugin-version.json"), "utf8")) : null;
    let brief = values.text ?? "";
    if (values.reference && /\.(?:md|txt)$/i.test(values.reference)) {
      const reference = path.isAbsolute(values.reference) ? values.reference : path.resolve(orchDir, values.reference);
      if (existsSync(reference)) brief += `\n${readFileSync(reference, "utf8")}`;
    }
    const { prompt, evidence, summary } = prepareExperimentBrief(brief, values.experiment, orchDir);
    const promptIssues = promptProblems(versionRecord, prompt, { experiment: evidence });
    if (evidence) recordExperimentDispatch(orchDir, { prompt, evidence },
      { command: "board.mjs deliver --experiment", commit: values.head, role: "orchestrator" });
    if (promptIssues.length) {
      policyAdvisory({ code: "DELIVERY_BRIEF_PROBLEMS", directory: orchDir, found: `delivery ${name}: ${promptIssues.join("; ")}`,
        suggest: "fix the brief before the next delivery; this one is saved as written" });
    }
    const scope = kind === "scope" ? scopeBase(board, recipients, values, previous) : {};
    board.deliveries[name] = {
      kind,
      to: recipients,
      told: previous?.told ?? {},
      ...(values.reference ? { reference: values.reference } : {}),
      ...(summary ? { text: renderExperimentBrief(values.text ?? "", summary).trimEnd(), ...(experimentBriefProblem(prompt, evidence) ? {} : { experiment: evidence }) }
        : values.text?.trim() ? { text: values.text.trim() } : {}),
      ...(values.head ? { head: values.head } : {}),
      ...scope,
      at,
    };
    write(orchDir, board, `${name} (${kind}) for ${to.join(", ")}`, at);
    return 0;
  }
  const delivery = board.deliveries[name];
  if (!delivery || !recipient || !delivery.to.includes(recipient)) {
    throw new Error(`told needs a delivery and one of its recipients (${delivery ? delivery.to.join(", ") : "no such delivery"}).`);
  }
  delivery.told[recipient] = at;
  write(orchDir, board, `${recipient} told ${name}`, at);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
