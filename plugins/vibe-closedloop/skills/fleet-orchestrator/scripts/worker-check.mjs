#!/usr/bin/env node
// The recurring worker check: is every writer alive, is work running for it, is it wasting runs, has it
// drifted past its ETA, and does every open ticket have a writer, stay under the fix cap and reach push-ready
// in time? It runs as a vibe-owned background loop that `fleet-home.mjs start` and `resume` schedule
// (lib/fleet-orchestrator/scripts/worker-check-schedule.mjs), every WORKER_CHECK_SECONDS (default 900), not only
// while the operator is away. Operator rulings: 2026-11-23 (freeze a PR at 10 fixes) and 2026-11-30 ("this
// mistake needs to be part of your 15 minute cron so you don't allow this type of mistake"), after a filed
// ticket sat with no writer and two writers planned full lane and review reruns after a reboot.
//
// Usage: worker-check.mjs run <orchDir> [--now <iso>]
//        worker-check.mjs loop <programDir> [--passes <n>]
//        worker-check.mjs ticket <orchDir> <slug> [--filed] [--start <iso>] [--fixes <n>] [--closed]
//        worker-check.mjs writer <orchDir> <name> [--eta <iso>] [--started <iso>]
//        worker-check.mjs fold <orchDir> <slug> [--fixes <n, default 1>]
//
// `run` makes one pass. Each live writer on the board (not retired, not DONE) is checked:
//   WRITER-QUIET <w>      no board update, head move or worktree change for two intervals (liveness)
//   REMOTE-UNREADABLE <w> a remote writer's worktree could not be read on its host, so running work and waste are unchecked
//   NOTHING-RUNNING <w>   a writer not yet push-ready with no slot-held step and no worktree change for an interval
//   WASTE-UNCREDITED <w>  a slot-held step runs in its worktree while that worktree is dirty: a lane record needs
//                         a clean worktree whose HEAD tree matches the run, so the run cannot be credited
//   WASTE-RERUN <w>       a lane ran again although `pre-pr-lanes.mjs check --reuse-unaffected` had reused it (its
//                         lane record replaced a `cached` one)
//   WASTE-RETRY <w>       the same lane refused more than once in 24 hours on a route that cannot work until changed
//                         (barred machine, remote plugin, HEAD or disk refusal, failed shipment), from its background logs
//   WASTE-QUEUED <w>      an owned heavy lane is waiting while its target has free configured slots
//   ETA-DRIFT <w>         more than 30 minutes past the ETA recorded with `writer --eta`, not push-ready
//   RULINGS-UNCHECKED writer|helper <name>   launched with no matching rulings lookup receipt (rulings-lookup.mjs)
// and each open ticket the program filed (`ticket --filed`) or holds (a placement, an open unit, a live writer's row):
//   UNWORKED <t>          no live writer and no recorded start time, or its recorded start time has passed
//   WAITING <t> starts <iso>   no live writer yet; the recorded start time, reported to the operator
//   OVER-CAP <t>          more fixes than FLEET_FIX_CAP (default 10); a ticket with no recorded count is one fix
//   OVER-CAP-PR <w>       the writer's tickets together, its one pull request, exceed the cap
//   SCOPE-FREEZE <w>      started more than FLEET_PUSH_READY_DAYS (default 2) days ago with no push-ready head
//   START-UNKNOWN <w>     no recorded start: record it with `writer <w> --started <iso>`
// It writes the timestamped heartbeat worker-check.json to the program dir, and the findings to
// events/worker-check.md (removed when there are none), which codex-fleet-monitor's watch.sh reports.
// A pass that fails keeps that file and writes events/worker-check-error.md with the error and what the pass found;
// the heartbeat carries the error, so `resume` and the watcher print WORKER-CHECK-FAILING until a pass works.
// Exits 1 for actionable findings. WAITING and LEAD-WORKER-ADVISORY only report.
// `loop` also runs the worktree and Docker cleanup sweep after each pass on every configured host (cleanup-pass.mjs,
// events/worktree-cleanup.md).
// `loop` holds worker-check.lock (pid and process birth time) and runs a pass every interval until its program
// is closed (no chat bound and not current) or its dir is gone; a second loop for the program exits at once.
// `ticket` and `writer` record what the board does not hold, in worker-check-state.json. A fix count on a
// ticket a live writer holds only grows through `fold`.
// `fold` adds fixes to an in-flight ticket; it prints `FOLD-REFUSED` and exits 1, recording nothing, when the
// ticket or its writer's pull request would exceed the cap. board.mjs `unit` uses the same check.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, closeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { configuredStaleSeconds, readUsageReadings, usageIsHigh, usageStatuses } from "../../codex-fleet-monitor/scripts/usage-state.mjs";
import { slotHolders, within } from "./turn-end-check.mjs";
import { worktreeState } from "./board-view.mjs";
import { readBoard, readMergedPull } from "./board.mjs";
import { progressFiles, refreshProgramQueue, trackerFixture } from "./status-audit.mjs";
import { recordSnapshot } from "./progress-report.mjs";
import { parkedFindings } from "./pr-decisions.mjs";
import { budgetFindings } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { observeStaffing } from "./board-staffing.mjs";
import { leadWorkerFindings, liveLeadThreads } from "./lead-worker-advisory.mjs";
import { ownMergedPull, remoteWriterRead, worktreePresence } from "./writer-retirement.mjs";
import { runCleanupPass } from "./cleanup-pass.mjs";
import { worktreeOwnerCheckout } from "./writer-launch.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { LANE_RECORDS_FILE, LANE_RUNS_DIR, laneWaste } from "../../vibe/scripts/lane-outcomes.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { readConfig, resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { DEFAULT_WORKER_CHECK_SECONDS, positiveConfig, workerCheckSeconds, WORKER_CHECK_HEARTBEAT, WORKER_CHECK_LOCK, WORKER_CHECK_RELEASE, workerCheckHandoff, workerCheckLock, newerWorkerCheck, spawnWorkerCheckLoop } = await vibeCore("lib/fleet-orchestrator/scripts/worker-check-schedule.mjs");
const { currentProgram, programChats, pruneChatBindings, reclaimStaleLock } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
const { processStartStatus, readProcessStart } = await vibeCore("shared/process-identity.mjs");
const { processRunning } = await vibeCore("lib/vibe/scripts/process-group.mjs");
const { exclusiveReservation, EXCLUSIVE_RESERVATION, machineSlotLockDir } = await vibeCore("lib/vibe/scripts/owned-state.mjs");
const { acquire, release } = await vibeCore("lib/vibe/scripts/e2e-lock.mjs");
const { uncheckedLaunches } = await vibeCore("lib/fleet-orchestrator/scripts/rulings-lookup.mjs");
const { acquireLedgerLock, read: readHelpers } = await vibeCore("lib/fleet-orchestrator/scripts/helpers.mjs");

export const ETA_DRIFT_MINUTES = 30;
export const DEFAULT_FIX_CAP = 10;
export const DEFAULT_PUSH_READY_DAYS = 2;
const STATE = "worker-check-state.json";
const EVENT = path.join("events", "worker-check.md");
const ERROR_EVENT = path.join("events", "worker-check-error.md");
const ETA_FINDING = /^(?:- )?ETA-DRIFT (.+?): more than /;
const POLL_MS = 5_000;
const LOCK_WRITE_MS = 30_000;
const REPLACEMENT_START_MS = 30_000;
const ACTIVITY_FILES = 200;
const MERGE_READS_PER_PASS = 6;
const MERGE_READ_TIMEOUT_MS = 3_000;
const MERGE_RECHECK_MS = 60 * 60_000;
const mergeReadsByProgram = new Map();
const FLEET_SCRIPT = fileURLToPath(new URL("./fleet.sh", import.meta.url));

/** The program's caps: `{ cap, days }` from config.env (FLEET_FIX_CAP, FLEET_PUSH_READY_DAYS). */
export function workerCheckLimits(orchDir) {
  const config = readConfig(resolveWorkDir(orchDir));
  return { cap: positiveConfig(config, "FLEET_FIX_CAP", DEFAULT_FIX_CAP), days: positiveConfig(config, "FLEET_PUSH_READY_DAYS", DEFAULT_PUSH_READY_DAYS) };
}

/** worker-check-state.json: `{ tickets: {slug: {filed, start, fixes, closed}}, writers: {name: {eta, started}} }`. */
export function readWorkerCheckState(orchDir) {
  let state = {};
  try {
    state = JSON.parse(readFileSync(path.join(orchDir, STATE), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error(`${path.join(orchDir, STATE)} is unreadable: ${error.message}`);
  }
  return { tickets: state.tickets ?? {}, writers: state.writers ?? {} };
}

function writeAtomic(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** A writer still working: on the board, not retired and not DONE. */
function isLive(row) {
  return Boolean(row) && !row.retiredAt && row.status?.trim().toUpperCase() !== "DONE";
}

/** The tickets `name` delivers: its row's and its open units'. */
function ticketsOf(board, name) {
  const units = Object.values(board.units).filter((unit) => !unit.closed && unit.writer === name).flatMap((unit) => unit.tickets ?? []);
  return [...new Set([...(board.writers[name]?.tickets ?? []), ...units])];
}

/** The live writer delivering `ticket`, or null. */
function writerOf(board, ticket, live = name => isLive(board.writers[name])) {
  return Object.keys(board.writers).sort().find((name) => live(name) && ticketsOf(board, name).includes(ticket)) ?? null;
}

/** A ticket's recorded fix count; a ticket with none counts as one fix. */
function fixesOf(state, ticket) {
  const fixes = Number(state.tickets[ticket]?.fixes);
  return Number.isSafeInteger(fixes) && fixes > 0 ? fixes : 1;
}

/** Open tickets the program filed or holds; a ticket a retired or DONE writer or a closed unit delivered is finished. */
function openTickets(board, state, live) {
  const finished = new Set([
    ...Object.values(board.units).filter((unit) => unit.closed).flatMap((unit) => unit.tickets ?? []),
    ...Object.entries(board.writers).filter(([name]) => !live(name)).flatMap(([, row]) => row.tickets ?? []),
    ...Object.entries(state.tickets).filter(([, record]) => record.closed).map(([slug]) => slug),
  ]);
  const held = [
    ...Object.entries(state.tickets).filter(([, record]) => record.filed).map(([slug]) => slug),
    ...Object.keys(board.placements),
    ...Object.values(board.units).filter((unit) => !unit.closed).flatMap((unit) => unit.tickets ?? []),
    ...Object.entries(board.writers).filter(([name]) => live(name)).flatMap(([name]) => ticketsOf(board, name)),
  ];
  return [...new Set(held)].filter((slug) => !finished.has(slug) || writerOf(board, slug, live)).sort();
}

/** When `name` started: its board row's startedAt, else its recorded start, else its earliest open unit, else null. */
function startOf(board, state, name) {
  const unitStarts = Object.values(board.units).filter((unit) => !unit.closed && unit.writer === name).map((unit) => Date.parse(unit.at)).filter(Number.isFinite);
  const recorded = [board.writers[name]?.startedAt, state.writers[name]?.started].map((value) => Date.parse(value ?? "")).find(Number.isFinite);
  return recorded ?? (unitStarts.length ? Math.min(...unitStarts) : null);
}

/** The newest change time (ms) in `worktree`: its git index and up to 200 changed files; null when git cannot read it. */
export function worktreeActivity(worktree) {
  try {
    const git = (args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    const root = git(["rev-parse", "--show-toplevel"]).trim();
    const files = [path.resolve(root, git(["rev-parse", "--git-path", "index"]).trim()),
      ...git(["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"]).split("\0").filter(Boolean).slice(0, ACTIVITY_FILES).map((entry) => path.join(root, entry.slice(3)))];
    return Math.max(...files.map((file) => { try { return statSync(file).mtimeMs; } catch { return 0; } }));
  } catch {
    return null;
  }
}

/** The lane waste a worktree's records and background logs show (lane-outcomes.mjs laneWaste); none when git cannot read it. */
export function worktreeLaneWaste(worktree) {
  try {
    const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    return laneWaste(gitDir);
  } catch {
    return { reruns: [], retries: [] };
  }
}

const REMOTE_REPLY = "VIBE-WORKER-CHECK ";
const REMOTE_SLOTS = `
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { readdirSync, readFileSync, existsSync } = fs, SLOT_LOCK = /^(.+)-\\d+\\.lock$/;
const { spawnSync } = require("node:child_process");
const EXCLUSIVE_RESERVATION = ${JSON.stringify(EXCLUSIVE_RESERVATION)};
${[machineSlotLockDir, slotHolders, processRunning, exclusiveReservation].join("\n")}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };
`;
// Runs on a remote writer's host with this file's own readers; only lane reruns and refusal lines leave the host.
const REMOTE_STATE = `
${REMOTE_SLOTS}
const { execFileSync } = require("node:child_process");
const { realpathSync, statSync } = fs, ACTIVITY_FILES = ${ACTIVITY_FILES};
${[worktreeActivity, worktreeState, within].join("\n")}
const [worktree, recordsFile, runsDir] = process.argv.slice(1);
process.env.GIT_OPTIONAL_LOCKS = "0";
const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
const present = (read, none) => { try { return read(); } catch (error) { if (error.code === "ENOENT") return none; throw error; } };
const records = JSON.parse(present(() => readFileSync(path.join(gitDir, recordsFile), "utf8"), "[]"))
  .filter((record) => record?.rerunOf).map(({ command, rerunOf }) => ({ command, rerunOf }));
const logs = present(() => readdirSync(path.join(gitDir, runsDir)), []).filter((name) => name.endsWith(".log")).map((name) => {
  const file = path.join(gitDir, runsDir, name);
  return { at: statSync(file).mtimeMs, text: readFileSync(file, "utf8").split("\\n").filter((line) => line.startsWith("REFUSED-LANE ")).join("\\n") };
}).filter(({ text }) => text);
const holders = slotHolders(machineSlotLockDir(), alive).map(({ owner, cwd }) => ({ owner, inside: within(cwd, worktree) }));
console.log("\\n${REMOTE_REPLY}" + JSON.stringify({ activity: worktreeActivity(worktree), ...worktreeState(worktree), records, logs, holders }));
`;

/** What `row`'s worktree and slots show on its remote `host`; throws when any of it cannot be read. */
function remoteWorktree(host, row) {
  if (!path.isAbsolute(row.worktree ?? "")) throw new Error("no recorded worktree");
  return remoteObservation(host, REMOTE_STATE, row.worktree, LANE_RECORDS_FILE, LANE_RUNS_DIR);
}

/** Read heavy-slot owners without interpreting remote paths as local worktree paths. */
function remoteHeavyHolders(host) {
  const source = `${REMOTE_SLOTS}
console.log("\\n${REMOTE_REPLY}" + JSON.stringify({
  reserved: Boolean(exclusiveReservation()),
  holders: slotHolders(machineSlotLockDir(), alive).filter(({ lock }) => /^heavy-\\d+\\.lock$/.test(lock)).map(({ owner }) => ({ owner }))
}));`;
  const observed = remoteObservation(host, source);
  if (!Array.isArray(observed?.holders) || !observed.holders.every(holder => typeof holder?.owner === "string")
    || typeof observed.reserved !== "boolean") throw new Error("unreadable reply");
  return observed;
}

function remoteObservation(host, source, ...args) {
  const output = remoteWriterRead(host, ["node", "-e", source, ...args], 30_000);
  return JSON.parse(output.split("\n").find((line) => line.startsWith(REMOTE_REPLY))?.slice(REMOTE_REPLY.length) ?? "null");
}

/** Run the same narrow rollout query in the remote fleet tool shipment. */
function remoteLeadFindings(host, stateDir, explorerModel, names) {
  const source = `
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const [stateDir, explorerModel, ...names] = process.argv.slice(1);
const file = path.join(stateDir, ".fleet-orchestrator.current", "plugins/vibe/skills/fleet-orchestrator/scripts/lead-worker-advisory.mjs");
import(pathToFileURL(file)).then(async ({ leadWorkerFindings, liveLeadThreads }) => {
  console.log("\\n${REMOTE_REPLY}" + JSON.stringify(await leadWorkerFindings(liveLeadThreads(stateDir, names), { explorerModel })));
});`;
  try {
    const lines = remoteObservation(host, source, stateDir, explorerModel ?? "", ...names);
    if (Array.isArray(lines) && lines.every(line => typeof line === "string" && line.startsWith("LEAD-WORKER-ADVISORY "))) return lines;
  } catch { /* An old shipment or unavailable host cannot provide this observation. */ }
  return ["LEAD-WORKER-ADVISORY remote lead rollouts could not be read"];
}

/** A remote reply as the findings read it: lane waste comes from its records and logs, laid out as a git dir for laneWaste. */
function remoteState(read) {
  if (!Number.isFinite(read?.activity) || typeof read.clean !== "boolean" || ![read.records, read.logs, read.holders].every(Array.isArray)) throw new Error("unreadable reply");
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-worker-check-"));
  try {
    writeFileSync(path.join(dir, LANE_RECORDS_FILE), JSON.stringify(read.records));
    mkdirSync(path.join(dir, LANE_RUNS_DIR));
    for (const [index, { at, text }] of read.logs.entries()) {
      const file = path.join(dir, LANE_RUNS_DIR, `${index}.log`);
      writeFileSync(file, text);
      utimesSync(file, at / 1000, at / 1000);
    }
    return { ...read, waste: laneWaste(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Verify a removed writer has no surviving local branch commits beyond the merged PR head. */
function removedMergedWorktree(row, merged, { name, host, remoteStateDir } = {}) {
  if (worktreePresence(row, host, { name, remoteStateDir }) !== "absent") return false;
  const remote = row.where === "remote";
  const checkout = remote ? path.resolve(row.worktree, "../../..") : worktreeOwnerCheckout(row.worktree);
  if (!checkout || (remote && path.dirname(row.worktree) !== path.join(checkout, ".claude", "worktrees")) ||
      !merged.branch || !/^[a-f0-9]{40}$/.test(merged.head)) return false;
  const git = (...args) => {
    const argv = ["-C", checkout, ...args];
    return remote ? remoteWriterRead(host, ["git", ...argv], MERGE_READ_TIMEOUT_MS)
      : execFileSync("git", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: MERGE_READ_TIMEOUT_MS }).trim();
  };
  try {
    if (githubRepository(git("remote", "get-url", "origin"))?.toLowerCase() !== row.repo.toLowerCase()) return false;
    const ref = `refs/heads/${merged.branch}`;
    const tip = git("for-each-ref", "--format=%(refname) %(objectname)", ref).split("\n")
      .find(line => line.startsWith(ref + " "))?.slice(ref.length + 1);
    if (tip && tip !== merged.head) git("merge-base", "--is-ancestor", tip, merged.head);
    // Recheck absence in case a writer recreated the checkout during the branch read.
    return worktreePresence(row, host, { name, remoteStateDir }) === "absent";
  } catch { return false; }
}

/**
 * Observe terminal merges once per process. Open or failed reads expire and never count as delivered.
 * Every pass rechecks a merged writer's actual worktree before excluding it.
 */
export function mergedIdleWriters(board, { now, cache, tree, remote, readPull = readMergedPull, host, remoteStateDir }) {
  const candidates = Object.entries(board.writers).filter(([, row]) => isLive(row) && row.worktree &&
    /^[\w.-]+\/[\w.-]+$/.test(row.repo ?? "") && /^[1-9]\d*$/.test(String(row.pr)));
  const key = row => `${row.repo.toLowerCase()}#${row.pr}`;
  const keys = new Set(candidates.map(([, row]) => key(row)));
  for (const identity of cache.keys()) {
    if (!keys.has(identity)) cache.delete(identity);
  }
  let reads = 0;
  const idle = new Set();
  const lastRead = row => cache.get(key(row))?.at ?? -1;
  candidates.sort(([, a], [, b]) => lastRead(a) - lastRead(b));
  for (const [name, row] of candidates) {
    const identity = key(row);
    const cached = cache.get(identity);
    let merged = ownMergedPull(row) ?? cached?.merged;
    if (!merged && reads < MERGE_READS_PER_PASS && (!cached || now - cached.at >= MERGE_RECHECK_MS)) {
      reads++;
      try { merged = readPull(row, row.repo, MERGE_READ_TIMEOUT_MS); }
      catch { /* Unreadable GitHub state leaves the writer in the check. */ }
      cache.set(identity, { at: now, merged });
    }
    if (!merged?.head || (merged.state && merged.state !== "MERGED") || !Number.isFinite(Date.parse(merged.mergedAt)) ||
        (row.branch && merged.branch !== row.branch) ||
        (row.resumedAt && !(Date.parse(merged.mergedAt) > Date.parse(row.resumedAt)))) continue;
    let work;
    try { work = row.where === "remote" ? remote(row) : tree(row.worktree); }
    catch { /* A distinct presence read is required to establish that the checkout is gone. */ }
    if ((work?.clean === true && work.head === merged.head) ||
        (!work && removedMergedWorktree(row, merged, { name, host, remoteStateDir }))) idle.add(name);
  }
  return idle;
}

/**
 * The findings of one pass, in order: writers by name, then tickets by slug. Every input is passed in, so a
 * pass is the same function in the loop and in tests: `holders` are live slot holders ({owner, cwd}),
 * `activity(worktree)` the newest change time, `tree(worktree)` its `{ head, clean }`, `waste(worktree)` its lane reruns and retries.
 * `remote(row)` is the same for a remote writer, read on its host. `remoteHolders` are heavy-slot owners from that host.
 * `waiters` are observations of live heavy queue entries with spare capacity on their target.
 */
export function workerCheckFindings({ board, state, now, intervalSeconds, cap, days, holders = [], remoteHolders = [], waiters = [], activity = worktreeActivity, tree = worktreeState, waste = worktreeLaneWaste, remote = () => null, idle = new Set() }) {
  const live = name => isLive(board.writers[name]) && !idle.has(name);
  const interval = intervalSeconds * 1000;
  const lines = [];
  const waiting = new Set(Object.values(board.questions ?? {}).filter(question =>
    question.waitingOnOperator === true && !question.answeredAt).map(question => question.writer));
  for (const name of Object.keys(board.writers).sort()) {
    const row = board.writers[name];
    if (!live(name)) continue;
    const local = row.worktree && row.where !== "remote";
    let away = null;
    if (row.where === "remote") {
      try {
        away = remoteState(remote(row));
      } catch (error) { // A failed command's message holds the whole script, so its exit or code stands for it.
        const why = error.status ? `exit ${error.status}` : error.code ?? oneLine(error);
        lines.push(`REMOTE-UNREADABLE ${name}: its worktree could not be read on its host (${why}), so running work and waste are unchecked; check the host and the recorded worktree`);
      }
    }
    const touched = local ? activity(row.worktree) : away?.activity ?? null;
    const last = Math.max(...[Date.parse(row.updatedAt ?? ""), Date.parse(row.headAt ?? ""), touched ?? Number.NaN].filter(Number.isFinite), 0);
    const related = [...holders.map(({ owner, cwd }) => ({ owner, inside: Boolean(local && within(cwd, row.worktree)) })),
      ...remoteHolders.map(({ owner }) => ({ owner, inside: false })), ...(away?.holders ?? [])]
      .filter((holder) => holder.inside || holder.owner.split(/\s+/)[0] === name);
    if (!waiting.has(name) && !row.ready && now - last > 2 * interval) lines.push(`WRITER-QUIET ${name}: no board update, head move or worktree change for over ${2 * intervalSeconds / 60}m; check the writer is alive`);
    const inactive = (local || away) && !row.ready && (touched === null || now - touched > interval);
    if (!waiting.has(name) && inactive && related.length === 0) {
      lines.push(`NOTHING-RUNNING ${name}: no slot-held step and no worktree change for over ${intervalSeconds / 60}m; check work is running for it`);
    }
    if (related.some((holder) => holder.inside) && (away ?? tree(row.worktree))?.clean === false) {
      lines.push(`WASTE-UNCREDITED ${name}: a slot-held step runs in its dirty worktree; a lane record needs a clean worktree at the run's HEAD tree, so this run cannot be credited`);
    }
    const lanes = local ? waste(row.worktree) : away?.waste ?? { reruns: [], retries: [] };
    for (const { command, from } of lanes.reruns) {
      lines.push(`WASTE-RERUN ${name}: ${command} ran again although check --reuse-unaffected had reused it${from ? ` from ${from.slice(0, 12)}` : ""}; reuse unaffected lanes instead of running them again`);
    }
    for (const { command, code, count } of lanes.retries) {
      lines.push(`WASTE-RETRY ${name}: ${command} was refused ${count} times with exit ${code} on a route that cannot work until changed; fix or move the route before trying again`);
    }
    for (const { owner, host, free } of waiters) {
      if (owner.split(/\s+/)[0] === name) lines.push(`WASTE-QUEUED ${name}: a heavy lane is waiting on the ${host} host with ${free} free slot${free === 1 ? "" : "s"}; check excess serialization`);
    }
    const drift = row.ready ? null : etaFinding(name, state.writers[name]?.eta, now);
    if (drift) lines.push(drift);
    const tickets = ticketsOf(board, name);
    const total = tickets.reduce((sum, ticket) => sum + fixesOf(state, ticket), 0);
    if (total > cap) lines.push(`OVER-CAP-PR ${name}: its pull request carries ${total} fixes (${tickets.join(", ")}), over the cap of ${cap}; freeze it and file the rest as a new ticket`);
    const started = startOf(board, state, name);
    if (started === null) lines.push(`START-UNKNOWN ${name}: record when it started with worker-check.mjs writer <orchDir> ${name} --started <iso>`);
    else if (!row.ready && now - started > days * 86_400_000) lines.push(`SCOPE-FREEZE ${name}: over ${days} days without a push-ready head; freeze its scope and file the rest as new tickets`);
  }
  for (const ticket of openTickets(board, state, live)) {
    const writer = writerOf(board, ticket, live);
    const start = state.tickets[ticket]?.start;
    if (!writer && !start) lines.push(`UNWORKED ${ticket}: no live writer and no recorded start time; start a writer or record one with worker-check.mjs ticket <orchDir> ${ticket} --start <iso>`);
    else if (!writer && now > Date.parse(start)) lines.push(`UNWORKED ${ticket}: no live writer and its recorded start ${start} has passed; start a writer`);
    else if (!writer) lines.push(`WAITING ${ticket} starts ${start}: no live writer yet; tell the operator when it starts`);
    const fixes = fixesOf(state, ticket);
    if (fixes > cap) lines.push(`OVER-CAP ${ticket}: ${fixes} fixes, over the cap of ${cap}; freeze it and file the rest as a new ticket`);
  }
  return lines;
}

/** Render the existing ETA warning against the saved ETA and the clock of the check. */
function etaFinding(name, eta, now) {
  const time = Date.parse(eta ?? "");
  if (!(now - time > ETA_DRIFT_MINUTES * 60_000)) return null;
  return `ETA-DRIFT ${name}: more than ${ETA_DRIFT_MINUTES}m past its ETA ${new Date(time).toISOString()}; ask for a new ETA or unblock it`;
}

/** Give report publication and ETA edits a short turn with the lock, then allow atomic updates. */
async function withWorkerCheckFiles(orchDir, action) {
  const lock = path.join(orchDir, "worker-check-files.lock");
  const owner = { pid: process.pid, token: randomUUID(), purpose: "worker-check-files" };
  const { acquired } = await acquire(lock, owner, { waitSeconds: 3, pollMs: 50, createParent: false });
  try { return action(); } finally { if (acquired) release(lock, owner); }
}

/** Refresh existing ETA alerts without changing other findings or claiming a new pass ran. */
function refreshEtaReports(orchDir, name, eta, now) {
  for (const event of [EVENT, ERROR_EVENT]) {
    const file = path.join(orchDir, event);
    if (!existsSync(file)) continue;
    const original = readFileSync(file, "utf8");
    const drift = etaFinding(name, eta, now);
    const updated = original.split("\n").flatMap(line => ETA_FINDING.exec(line)?.[1] === name
      ? (drift ? [`- ${drift}`] : []) : [line]).join("\n");
    if (updated === original) continue;
    if (event === EVENT && !/^- /m.test(updated)) rmSync(file, { force: true });
    else writeAtomic(file, updated);
  }
}

/** Read each configured host's active queue and slot availability as one observation on that host. */
function slotQueues(orchDir) {
  const config = readConfig(resolveWorkDir(orchDir));
  const hosts = config.REMOTE_HOST && config.REMOTE_STATE_DIR ? ["local", "remote"] : ["local"];
  const waiters = [];
  const errors = [];
  for (const host of hosts) {
    try {
      const text = execFileSync("bash", [FLEET_SCRIPT, orchDir, host, "slot-waiters"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, maxBuffer: 128 * 1024 });
      for (const line of text.split("\n")) {
        const [owner, count] = line.split("\t");
        const free = Number(count);
        if (owner && Number.isSafeInteger(free) && free > 0) waiters.push({ owner, host, free });
      }
    } catch {
      errors.push(`could not read ${host} heavy-slot queue`);
    }
  }
  return { waiters, errors };
}

/** Serialize each observation and its snapshot so a direct run can overlap the worker loop. */
async function observeProgram(orchDir, board, tracker, now) {
  const release = await acquireLedgerLock(orchDir, { file: "progress-snapshots.lock" });
  try {
    const queue = await refreshProgramQueue(orchDir, board, { reader: tracker, now });
    if (queue.complete) {
      try {
        // The queue has one entry per repository. Progress counts the tracker ticket once.
        const bySlug = new Map(queue.tickets.filter(ticket => !ticket.excluded).map(ticket => [ticket.slug, {
          slug: ticket.slug, status: ticket.status, assignedToOperator: ticket.assigneeId === board.scope.operatorId,
        }]));
        recordSnapshot(progressFiles(orchDir, board.scope).snapshotFile, { tickets: [...bySlug.values()], now });
      } catch (failure) {
        queue.diagnostics.push(`PROGRESS-SNAPSHOT-FAILED ${oneLine(failure)}`);
      }
    }
    return queue;
  } finally {
    release();
  }
}

/** One pass over `orchDir`: findings, heartbeat and event file. Returns the findings. */
export async function runWorkerCheck(orchDir, { now = Date.now(), holders, waiters, passes = 1, problem = null,
  tracker, readRemoteSlots = remoteHeavyHolders, readPull } = {}) {
  let intervalSeconds = DEFAULT_WORKER_CHECK_SECONDS;
  let findings = [];
  let error = problem;
  let sampledState;
  try {
    intervalSeconds = workerCheckSeconds(orchDir);
    const { cap, days } = workerCheckLimits(orchDir);
    const resolved = resolveWorkDir(orchDir);
    const config = readConfig(resolved);
    const host = config.REMOTE_HOST;
    const queues = waiters === undefined ? slotQueues(orchDir) : { waiters, errors: [] };
    const board = boardOf(orchDir);
    const remember = (read, key) => {
      const values = new Map();
      return input => {
        const identity = key(input);
        if (!values.has(identity)) {
          try { values.set(identity, { result: read(input) }); }
          catch (error) { values.set(identity, { error }); }
        }
        const { result, error } = values.get(identity);
        if (error) throw error;
        return result;
      };
    };
    const tree = remember(worktreeState, file => file);
    const remote = remember(row => remoteWorktree(host, row), row => row.worktree);
    if (!mergeReadsByProgram.has(orchDir)) mergeReadsByProgram.set(orchDir, new Map());
    const idle = mergedIdleWriters(board, { now, cache: mergeReadsByProgram.get(orchDir), tree, remote, readPull,
      host, remoteStateDir: config.REMOTE_STATE_DIR });
    const live = Object.entries(board.writers).filter(([name, row]) => isLive(row) && !idle.has(name));
    let remoteSlots = null;
    if (host && (board.scope || live.some(([, row]) => row.where !== "remote" && row.worktree))) {
      try { remoteSlots = readRemoteSlots(host); }
      catch { queues.errors.push("could not read remote heavy-slot holders"); }
    }
    error = [problem, ...queues.errors].filter(Boolean).join(", ") || null;
    sampledState = readWorkerCheckState(orchDir);
    holders ??= slotHolders();
    findings = workerCheckFindings({ board, state: sampledState, now, intervalSeconds, cap, days, holders,
      remoteHolders: remoteSlots?.holders, waiters: queues.waiters, remote, tree, idle });
    try {
      findings.push(...parkedFindings(orchDir, { now, ageMinutes: board.parkedMinutes }));
    } catch (failure) {
      findings.push(`PARKED-PR-READ-FAILED ${oneLine(failure)}`);
    }
    try {
      findings.push(...budgetFindings(orchDir, now));
    } catch (failure) {
      findings.push(`EXPERIMENT-BUDGET-READ-FAILED ${oneLine(failure)}`);
    }
    if (board.scope || board.priority || existsSync(path.join(orchDir, "status-audit.json"))) {
      const rulingFile = path.join(orchDir, "rulings.md");
      const rulings = existsSync(rulingFile) ? readFileSync(rulingFile, "utf8") : "";
      const queue = await observeProgram(orchDir, { ...board, rulings }, tracker, now);
      findings.push(...queue.diagnostics);
      if (queue.complete) {
        const staffing = observeStaffing(orchDir, board, queue.tickets, { holders, remoteHolders: remoteSlots?.holders });
        findings.push(...staffing.diagnostics);
        const available = ["local", ...(host ? ["remote"] : [])].map(machine => {
          try {
            const outcome = execFileSync("bash", [FLEET_SCRIPT, orchDir, machine, "slot-capacity"],
              { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).trim().split("\n").at(-1);
            if (outcome === "available") return true;
            if (outcome === "unavailable") return false;
          } catch { /* An unreadable slot is unknown, never busy or free. */ }
          findings.push(`SLOT-CAPACITY-UNKNOWN ${machine}`);
          return false;
        });
        const unowned = queue.tickets.filter(ticket => ticket.assigned && !ticket.excluded && ticket.startable && staffing.ticket(ticket) === "unstaffed");
        if (unowned.length && (staffing.idle || available.some(Boolean))) {
          let guidance = "";
          try {
            const high = usageStatuses(readUsageReadings(orchDir), { now, staleSeconds: configuredStaleSeconds(orchDir) })
              .find((row) => row.runtime === "claude" && usageIsHigh(row));
            if (high) guidance = ` (Claude HIGH, ${/\bresets=\S+/.exec(high.line)?.[0] ?? "reset unknown"}; follow Monitoring's Claude HIGH rule)`;
          } catch { /* Keep reporting unstaffed work if the usage reading is unavailable. */ }
          findings.push(`IDLE-BACKLOG ${unowned.map(({ repo, slug }) => `${repo}:${slug}`).join(", ")}${guidance}`);
        }
      }
    }
    const local = live.filter(([, row]) => row.where !== "remote").map(([name]) => name);
    const localLeads = [...(resolved.home ? programChats(resolved.home, resolved.program) : []),
      ...liveLeadThreads(config.LOCAL_STATE_DIR ?? path.join(orchDir, "sessions"), local)];
    findings.push(...await leadWorkerFindings(localLeads, { explorerModel: config.CODEX_EXPLORER_MODEL }));
    const remoteNames = live.filter(([, row]) => row.where === "remote" && row.runtime !== "claude").map(([name]) => name);
    if (host && config.REMOTE_STATE_DIR && remoteNames.length) {
      findings.push(...remoteLeadFindings(host, config.REMOTE_STATE_DIR, config.CODEX_EXPLORER_MODEL, remoteNames));
    }
    findings.push(...uncheckedLaunches(orchDir, { board, helpers: readHelpers(orchDir), now }));
  } catch (failure) {
    error = [error, oneLine(failure)].filter(Boolean).join(", ");
  }
  // A program dir removed while this pass ran (closed and deleted) is never recreated.
  if (!existsSync(orchDir)) return { findings, error: error ?? `${orchDir} was removed` };
  return withWorkerCheckFiles(orchDir, () => {
    // A writer may have recorded a new ETA while this pass was reading fleet state.
    if (sampledState) {
      let current;
      try { current = readWorkerCheckState(orchDir); } catch (failure) { error ??= oneLine(failure); }
      if (current) findings = findings.flatMap(line => {
        const name = ETA_FINDING.exec(line)?.[1];
        if (!name || current.writers[name]?.eta === sampledState.writers[name]?.eta) return [line];
        const drift = etaFinding(name, current.writers[name]?.eta, now);
        return drift ? [drift] : [];
      });
    }
    // An error that only quotes another time or id is the earlier one, so the watcher does not wake for it again.
    let last = ""; try { last = String(JSON.parse(readFileSync(path.join(orchDir, WORKER_CHECK_HEARTBEAT), "utf8")).lastError); } catch { /* The first pass. */ }
    if (error && last.replace(/\d+/g, "") === error.replace(/\d+/g, "")) error = last;
    const listed = ["The recurring worker check found these; act on each (worker-check.mjs explains each kind).", "", ...findings.map((line) => `- ${line}`)];
    if (!error) writeEvent(orchDir, EVENT, findings.length ? listed : null);
    // A failed pass may have missed findings, so the earlier ones stay and this pass's go beside the error.
    writeEvent(orchDir, ERROR_EVENT, error ? [`The last worker check pass failed, so the earlier findings stand: ${error}`, ...(findings.length ? ["", ...listed] : [])] : null);
    writeAtomic(path.join(orchDir, WORKER_CHECK_HEARTBEAT), `${JSON.stringify({ at: new Date(now).toISOString(), pid: process.pid, intervalSeconds, passes, findings: findings.length, lastError: error })}\n`);
    return { findings, error };
  });
}

/** The board, with an error that names the file when it cannot be read. */
function boardOf(orchDir) {
  try {
    const file = path.join(orchDir, "board.json");
    const board = lstatSync(file, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (!board || typeof board !== "object" || Array.isArray(board)) throw new Error("it holds no object");
    return readBoard(orchDir);
  } catch (error) {
    throw new Error(`board.json is unreadable: ${error.message}`);
  }
}

/** An error as one bounded line. */
function oneLine(error) {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

/** Writes an event file when its text changed; `lines` null removes it. */
function writeEvent(orchDir, name, lines) {
  const event = path.join(orchDir, name);
  if (!lines) return rmSync(event, { force: true });
  if (!existsSync(path.dirname(event))) mkdirSync(path.dirname(event));
  const text = ["# Worker check", "", ...lines, ""].join("\n");
  if (!existsSync(event) || readFileSync(event, "utf8") !== text) writeAtomic(event, text);
}

/** Whether `programDir`'s program is still open: its dir exists and a chat holds it or it is the home's current program. */
export function programOpen(programDir, env = process.env) {
  if (!existsSync(programDir)) return false;
  const { home, program } = resolveWorkDir(programDir, { env, chat: null });
  if (!home) return false;
  return currentProgram(home) === program || programChats(home, program, env).length > 0;
}

/** Takes worker-check.lock for this process; null when a live loop holds it. Returns the release function. */
export function acquireLoopLock(programDir, { pid = process.pid, identity = readProcessStart(process.pid), status = processStartStatus } = {}) {
  const file = path.join(programDir, WORKER_CHECK_LOCK);
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, `${JSON.stringify({ pid, identity, release: WORKER_CHECK_RELEASE, script: fileURLToPath(import.meta.url), token, at: new Date().toISOString() })}\n`);
      closeSync(fd);
      return () => {
        try {
          if (workerCheckLock(programDir)?.token === token) unlinkSync(file);
        } catch { /* Already gone or replaced. */ }
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let holder = null, seen = null;
    try {
      seen = readFileSync(file, "utf8");
      holder = JSON.parse(seen);
    } catch {
      // Another loop may be between creating this lock and writing it; an older unreadable one is replaced.
      try { if (Date.now() - statSync(file).mtimeMs < LOCK_WRITE_MS) return null; } catch { /* Already released. */ }
    }
    if (holder && status(Number(holder.pid), holder.identity) !== "dead") return null;
    // Two loops can both find this holder dead. Only the exact lock read here is removed, never one taken since.
    if (seen !== null && !reclaimStaleLock(file, seen)) return null;
  }
  return null;
}

/**
 * The loop: a pass every interval until the program closes (or `passes` passes), polling every 5 seconds. After each
 * pass it runs `cleanup`, the worktree and Docker sweep (cleanup-pass.mjs), which only the `loop` command passes: a
 * caller that names none, a test included, sweeps nothing. A failed sweep never fails the pass. When a pass is due and
 * a newer release is installed, that release's loop is started to take over and run the pass; this loop runs it, and
 * goes on, unless the new one asks for the handoff.
 */
export async function workerCheckLoop(programDir, { passes = 0, env = process.env, pollMs = POLL_MS, clock = Date.now, cleanup = null, predecessor,
  newer = newerWorkerCheck, spawnLoop = spawnWorkerCheckLoop, startMs = REPLACEMENT_START_MS } = {}) {
  if (predecessor) {
    let holder;
    const request = workerCheckHandoff(programDir, predecessor);
    // An unreadable identity counts as live: this loop may already have asked the holder to stop.
    const held = () => (holder = workerCheckLock(programDir))?.token === predecessor && processStartStatus(holder.pid, holder.identity) !== "dead";
    const asked = JSON.stringify({ release: WORKER_CHECK_RELEASE, pid: process.pid, identity: readProcessStart(process.pid) });
    // Asked again when the request is gone: the holder drops one left by a replacement that died.
    while (held()) {
      try { if (request) writeFileSync(request, asked, { flag: "wx" }); }
      catch (error) { if (error?.code !== "EEXIST") throw error; }
      await sleep(pollMs);
    }
    if (request) rmSync(request, { force: true });
    if (holder && (holder.token !== predecessor || readProcessStart(holder.pid))) return 0;
  }
  const release = acquireLoopLock(programDir);
  if (!release) {
    process.stdout.write(`worker-check: another loop holds ${path.join(programDir, WORKER_CHECK_LOCK)}\n`);
    return 0;
  }
  const token = workerCheckLock(programDir)?.token;
  const handoff = workerCheckHandoff(programDir, token);
  /** Whether a replacement waits. A request from one that died is dropped, so this loop never stops for nobody. */
  const replacing = () => {
    if (!handoff || !existsSync(handoff)) return false;
    let asker;
    try { asker = JSON.parse(readFileSync(handoff, "utf8")); } catch { return true; }
    if (!asker?.pid || !asker.identity || processStartStatus(asker.pid, asker.identity) !== "dead") return true;
    rmSync(handoff, { force: true });
    return false;
  };
  let replacement = null;
  /** Start a newer installed release's loop and give it time to ask for the handoff. */
  const upgrade = async () => {
    const next = newer(programDir);
    if (!next || !handoff || (replacement && processStartStatus(replacement.pid, replacement.identity) === "live")) return;
    const log = line => process.stdout.write(`${new Date(clock()).toISOString()} ${line}\n`);
    try {
      const pid = spawnLoop(programDir, env, token, next.script);
      replacement = { pid, identity: readProcessStart(pid) };
    } catch (failure) { log(`release ${next.release} could not start: ${oneLine(failure)}`); return; }
    const deadline = performance.now() + startMs;
    while (!replacing() && performance.now() < deadline && readProcessStart(replacement.pid)) await sleep(Math.min(pollMs, 250));
    log(replacing() ? `release ${next.release} takes over` : `release ${next.release} did not start; staying on ${WORKER_CHECK_RELEASE}`);
  };
  const stop = () => { release(); process.exit(143); };
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    let count = 0, problem = null;
    let previousAmbiguous = new Set();
    const open = () => { try { problem = null; return programOpen(programDir, env); } catch (failure) { problem = oneLine(failure); return true; } };
    const pruneBindings = () => {
      if (!existsSync(programDir)) return;
      try {
        const { ambiguous } = pruneChatBindings([], env, { automatic: true });
        const newlyAmbiguous = ambiguous.filter(chat => !previousAmbiguous.has(chat));
        previousAmbiguous = new Set(ambiguous);
        if (newlyAmbiguous.length) policyAdvisory({ code: "BINDING_HOLDER_AMBIGUOUS", directory: programDir,
          found: `could not confirm safe binding removal for chat ${newlyAmbiguous.join(", ")}`, suggest: "check the native holder and transcript records" });
      } catch (failure) {
        process.stdout.write(`${new Date(clock()).toISOString()} binding prune failed: ${oneLine(failure)}\n`);
      }
    };
    while (!replacing() && open()) {
      count += 1;
      let error;
      try {
        const result = await runWorkerCheck(programDir, { now: clock(), passes: count, problem });
        error = result.error;
        for (const line of result.findings.filter(line => /^(?:IDLE-BACKLOG|TRACKER-READ-FAILED|PROGRESS-SNAPSHOT-FAILED|PARKED-PR(?:-READ-FAILED)?|EXPERIMENT-BUDGET(?:-READ-FAILED)?) /.test(line))) {
          process.stdout.write(`${new Date(clock()).toISOString()} ${line}\n`);
        }
      } catch (failure) {
        if (!existsSync(programDir)) break;
        error = failure instanceof Error ? failure.message : String(failure);
      }
      if (error) process.stdout.write(`${new Date(clock()).toISOString()} worker-check pass ${count} failed: ${error}\n`);
      pruneBindings();
      if (cleanup && existsSync(programDir)) {
        try { cleanup(programDir); }
        catch (failure) { process.stdout.write(`${new Date(clock()).toISOString()} cleanup sweep failed: ${oneLine(failure)}\n`); }
      }
      if (passes && count >= passes) break;
      let seconds = DEFAULT_WORKER_CHECK_SECONDS;
      try { seconds = workerCheckSeconds(programDir); } catch { /* The next pass reports it. */ }
      const due = clock() + seconds * 1000;
      // A replacement that was slow to start takes over at the next due time: this loop has run the pass before it.
      while (clock() < due && (replacement || !replacing()) && open()) await sleep(Math.min(pollMs, Math.max(0, due - clock())));
      if (!replacing() && open()) await upgrade();
    }
    if (!passes || count < passes) pruneBindings(); // The final holder may have exited between scheduled passes.
    return 0;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
    if (replacing()) rmSync(handoff, { force: true });
    release();
  }
}

/** Why folding `fixes` more fixes into in-flight `tickets` delivered by `writer` is refused, or null. */
export function foldProblem({ board, state, cap, writer, tickets, fixes }) {
  const row = board.writers[writer];
  if (!isLive(row)) return null;
  const current = ticketsOf(board, writer);
  const counts = Object.fromEntries([...new Set([...current, ...tickets])].map((ticket) => [ticket, fixesOf(state, ticket)]));
  for (const ticket of tickets) counts[ticket] = (current.includes(ticket) ? counts[ticket] : 0) + (fixes ?? fixesOf(state, ticket));
  const over = tickets.find((ticket) => counts[ticket] > cap);
  if (over) return `FOLD-REFUSED ${over}: it would carry ${counts[over]} fixes, over the cap of ${cap}; file it as a new ticket`;
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (total > cap) return `FOLD-REFUSED ${tickets.join(", ")}: writer ${writer}'s pull request would carry ${total} fixes, over the cap of ${cap}; file it as a new ticket`;
  return null;
}

/** For board.mjs `unit`: the refusal for folding `added` tickets into a unit `writer` already delivers, or null. */
export function unitFoldProblem(orchDir, board, writer, added) {
  if (!writer || added.length === 0) return null;
  return foldProblem({ board, state: readWorkerCheckState(orchDir), cap: workerCheckLimits(orchDir).cap, writer, tickets: added });
}

function updateState(orchDir, change) {
  const state = readWorkerCheckState(orchDir);
  change(state);
  writeAtomic(path.join(orchDir, STATE), `${JSON.stringify(state, null, 2)}\n`);
}

function isoOption(value, flag) {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`${flag} needs an ISO time`);
  return new Date(time).toISOString();
}

function countOption(value, flag) {
  if (value === undefined) return undefined;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`${flag} needs a whole number of at least 1`);
  return count;
}

async function main(argv) {
  const [command, target, name] = argv;
  const { values } = parseArgs({ args: argv.slice(1), allowPositionals: true, options: {
    now: { type: "string" }, passes: { type: "string" }, filed: { type: "boolean" }, start: { type: "string" }, fixes: { type: "string" },
    "tracker-fixture": { type: "string" }, predecessor: { type: "string" }, closed: { type: "boolean" }, eta: { type: "string" }, started: { type: "string" },
  } });
  if (!target) throw new Error("Usage: worker-check.mjs run|loop|ticket|writer|fold <orchDir> ...");
  if (command === "loop") return workerCheckLoop(path.resolve(target), { passes: countOption(values.passes, "--passes") ?? 0, cleanup: runCleanupPass, predecessor: values.predecessor });
  const { dir } = resolveWorkDir(target);
  if (command === "run") {
    const { findings, error } = await runWorkerCheck(dir, { now: values.now ? Date.parse(values.now) : Date.now(),
      tracker: values["tracker-fixture"] ? trackerFixture(values["tracker-fixture"]) : undefined });
    if (error) throw new Error(error);
    process.stdout.write([...findings, `worker-check: ${findings.length} finding(s)`].map((line) => `${line}\n`).join(""));
    return findings.some((line) => !/^(?:WAITING|LEAD-WORKER-ADVISORY) /.test(line)) ? 1 : 0;
  }
  if (!name) throw new Error(`Usage: worker-check.mjs ${command} <orchDir> <${command === "writer" ? "name" : "slug"}> ...`);
  if (command === "ticket") {
    const fixes = countOption(values.fixes, "--fixes");
    const board = readBoard(dir);
    await withWorkerCheckFiles(dir, () => updateState(dir, (state) => {
      const record = state.tickets[name] ?? {};
      const writer = writerOf(board, name);
      if (fixes !== undefined && writer && fixes > fixesOf(state, name)) throw new Error(`${name} is in flight with ${writer}; add fixes to it with worker-check.mjs fold, which checks the fix cap`);
      state.tickets[name] = { ...record, ...(values.filed ? { filed: true } : {}), ...(values.start ? { start: isoOption(values.start, "--start") } : {}),
        ...(fixes !== undefined ? { fixes } : {}), ...(values.closed ? { closed: true } : {}) };
    }));
    process.stdout.write(`recorded ticket ${name}\n`);
    return 0;
  }
  if (command === "writer") {
    const eta = isoOption(values.eta, "--eta");
    const started = isoOption(values.started, "--started");
    await withWorkerCheckFiles(dir, () => {
      updateState(dir, (state) => {
        state.writers[name] = { ...state.writers[name], ...(eta ? { eta } : {}), ...(started ? { started } : {}) };
      });
      if (eta) refreshEtaReports(dir, name, eta, Date.now());
    });
    process.stdout.write(`recorded writer ${name}\n`);
    return 0;
  }
  if (command === "fold") {
    const fixes = countOption(values.fixes, "--fixes") ?? 1;
    return withWorkerCheckFiles(dir, () => {
      const board = readBoard(dir);
      const state = readWorkerCheckState(dir);
      const writer = writerOf(board, name);
      if (!writer) throw new Error(`${name} has no live writer, so it is not in flight; record its fixes with worker-check.mjs ticket <orchDir> ${name} --fixes <n>`);
      const problem = foldProblem({ board, state, cap: workerCheckLimits(dir).cap, writer, tickets: [name], fixes });
      if (problem) {
        process.stdout.write(`${problem}\n`);
        return 1;
      }
      const total = fixesOf(state, name) + fixes;
      updateState(dir, (next) => { next.tickets[name] = { ...next.tickets[name], fixes: total }; });
      process.stdout.write(`folded ${fixes} fix(es) into ${name}: ${total} now\n`);
      return 0;
    });
  }
  throw new Error("Usage: worker-check.mjs run|loop|ticket|writer|fold <orchDir> ...");
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
