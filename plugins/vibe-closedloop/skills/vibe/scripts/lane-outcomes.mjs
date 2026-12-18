// What a pre-pr-lanes.mjs lane run means when it does not simply pass or fail. A fleet heavy slot that
// refuses before the lane command starts (fleet.sh, slot-lock.sh and fleet-admission.sh document each exit) once
// recorded `fail` for a lane that never ran, so the writer chased a failure nobody had. A lane killed mid-run (a
// worker turn ending under it) once left a partial run that read as a pass or a failure; lanes now run as background
// jobs and a killed one is `interrupted`. And an environmental skip once waived a whole lane on a regex; it now names
// the exact timed-out test ids, and every other test in that run must have passed.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { FLEET_REFUSALS } from "../../../lib/vibe/scripts/fleet-lane-exits.mjs";
import { CACHED_RESULT } from "./lane-cache.mjs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startDetached } from "./setup-ctl.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { processStartStatus, readProcessStart } = await vibeCore("shared/process-identity.mjs");

/**
 * `{ result, reason }` for a finished lane process: `refused` for a documented fleet refusal exit (nothing ran),
 * `interrupted` for a run killed by a signal (128+n), else `pass` or `fail`. Fleet's command wrapper and workflow
 * replay map a started payload's reserved exit to ordinary failure, leaving these statuses for admission only.
 */
export function laneRunOutcome({ status, signal }, { fleet = false } = {}) {
  if (signal) return { result: "interrupted", reason: `killed by ${signal}` };
  if (status > 128 && status <= 128 + 64) return { result: "interrupted", reason: `killed by signal ${status - 128}` };
  if (fleet && FLEET_REFUSALS.has(status)) return { result: "refused", reason: `fleet slot exit ${status}: ${FLEET_REFUSALS.get(status)}` };
  return { result: status === 0 ? "pass" : "fail", reason: null };
}

/** Retry a busy host. The coordinator can refuse duplicate work with the same exit code. */
export async function retryRemoteAdmission(execute, { sleep = delay, notify = () => {} } = {}) {
  const backoff = [1000, 2000, 4000, 8000, 16000];
  for (const ms of backoff) {
    const run = await execute();
    if (run.status !== 75 || run.retryable === false) return run;
    await notify({ result: "not-started", reason: "busy fleet slot", retryInMs: ms });
    await sleep(ms);
  }
  return execute();
}

/** Let every selected lane reach admission, including after an earlier lane's bounded retry budget expires. */
export async function runRemoteLaneQueue(lanes, execute, report) {
  let exit = 0;
  for (const lane of lanes) {
    const status = await execute(lane);
    const outcome = laneRunOutcome({ status }, { fleet: true });
    report(lane, outcome.result === "refused" ? "not-started" : outcome.result);
    if (status !== 0 && (exit === 0 || exit === 75)) exit = status;
  }
  return exit;
}

/** The record a lane run writes while it runs, so a run killed with its process is reported interrupted. */
export function runningRecord(base, pid = process.pid) {
  return { ...base, result: "running", pid, identity: readProcessStart(pid), at: new Date().toISOString() };
}

/** `running` records whose process is gone: those lanes were killed mid-run. */
export function interruptedRuns(records, status = processStartStatus) {
  return records.filter((record) => record.result === "interrupted"
    || (record.result === "running" && status(record.pid, record.identity) === "dead"));
}

/** The lane records file and the background runs' log dir, both in the worktree's git dir. */
export const LANE_RECORDS_FILE = "vibe-lane-results.json";
export const LANE_RUNS_DIR = "vibe-lane-runs";

/** Starts `pre-pr-lanes.mjs run <args>` detached, logging to `<gitDir>/vibe-lane-runs/`; `{ pid, log }`. */
export function startLaneInBackground(gitDir, args, { detach = startDetached, now = Date.now } = {}) {
  const script = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
  const log = path.join(gitDir, LANE_RUNS_DIR, `${now()}-${process.pid}.log`);
  return { pid: detach(process.execPath, [script, "run", ...args], { cwd: process.cwd(), logFile: log }), log };
}

const OUTCOME_STATUSES = new Set(["pass", "fail", "timeout", "skip", "todo"]);

/** A Playwright JSON report as outcomes: only a test whose every attempt timed out, with no other error, is a timeout, and a flaky test, one that never ran or a suite error failed. */
function playwrightOutcomes({ suites, errors, stats }) {
  const outcomes = errors.map((error) => ({ id: `suite error: ${String(error?.message).split("\n")[0]}`, status: "fail" }));
  const timedOut = (attempt) => attempt.status === "timedOut" && attempt.errors.length > 0
    && attempt.errors.every((error) => /^(?:Error: (?!expect\b)[a-z]\w*\.\w+: )?Test timeout of \d+ms exceeded(?:\.(?:\nCall log:|\n*$)| while running )/.test(stripVTControlCharacters(error.message ?? "")));
  const statusOf = ({ status, expectedStatus, results }) => {
    if (status === "expected") return "pass";
    if (status === "skipped" && expectedStatus === "skipped") return "skip";
    return expectedStatus === "passed" && results.length && results.every(timedOut) ? "timeout" : "fail";
  };
  const walk = (suite, names) => {
    for (const spec of suite.specs ?? []) outcomes.push(...spec.tests.map((test) => ({ id: [test.projectName, ...names, spec.title].filter(Boolean).join(" > "), status: statusOf(test) })));
    for (const inner of suite.suites ?? []) walk(inner, [...names, inner.title]);
  };
  for (const suite of suites) walk(suite, [suite.title]);
  if (stats.expected + stats.unexpected + stats.flaky + stats.skipped !== outcomes.length - errors.length) throw new Error("the report is partial");
  return outcomes;
}

/** The `--outcomes` file: the lane run's Playwright JSON report, or `[{ id, status }]` with status pass, fail, timeout, skip or todo. */
export function readLaneOutcomes(file) {
  let outcomes;
  try {
    outcomes = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(outcomes)) outcomes = playwrightOutcomes(outcomes);
  } catch (error) { throw new Error(`--outcomes is not a readable report: ${error.message}`); }
  if (!Array.isArray(outcomes) || outcomes.length === 0
    || !outcomes.every((item) => typeof item?.id === "string" && item.id.trim() && OUTCOME_STATUSES.has(item.status))) {
    throw new Error("--outcomes needs a nonempty list of {id, status} with status pass, fail, timeout, skip or todo");
  }
  const twice = outcomes.find((item, index) => outcomes.findIndex((other) => other.id === item.id) !== index);
  if (twice) throw new Error(`--outcomes names ${twice.id} more than once`);
  return outcomes;
}

/**
 * Why an environmental skip naming `timedOut` is refused for the run that produced `outcomes`, or null when every named
 * id timed out, no other test timed out, and every other test, at least one, passed.
 */
export function environmentalSkipProblem(timedOut, outcomes) {
  if (!Array.isArray(timedOut) || timedOut.length === 0 || !timedOut.every((id) => typeof id === "string" && id.trim())) {
    return "an environmental skip names the exact timed-out test ids";
  }
  const status = new Map(outcomes.map((item) => [item.id, item.status]));
  const named = new Set(timedOut);
  for (const id of named) {
    if (status.get(id) !== "timeout") return `${id} did not time out in this run (${status.get(id) ?? "not in the run"})`;
  }
  const others = outcomes.filter((item) => !named.has(item.id) && item.status !== "pass");
  if (others.length === 0) return outcomes.some((item) => item.status === "pass") ? null : "an environmental skip needs at least one test that passed in this run";
  const failed = others.filter((item) => item.status === "fail");
  if (failed.length) return `a deterministic failure outside the named timeouts: ${failed.map((item) => item.id).join(", ")}`;
  return `every other test must run green, but ${others.map((item) => `${item.id} (${item.status})`).join(", ")} did not`;
}

/** `{ reusedFrom }` when a new result replaces a `cached` record of the same lane and scope: the lane ran again although it was reused. */
export function rerunOf(replaced) {
  const cached = replaced.find((record) => record.result === CACHED_RESULT);
  return cached ? { reusedFrom: cached.reusedFrom?.head ?? null } : null;
}

// Refusals that repeat on a route that cannot work until someone changes it: a barred machine, a missing remote plugin,
// a remote HEAD or disk refusal (78) or a remote shipment that failed (74). A load refusal (4) or a busy slot (75) clears
// by itself, so trying again is not waste.
const BROKEN_ROUTE = /^REFUSED-LANE (.+?)(?: \(fleet slot exit (74|78): |: LOCAL_HEAVY_BARRED=1)/;
const RETRY_WINDOW_MS = 24 * 3_600_000;

/**
 * The lane waste one worktree's git dir shows: `reruns` (a fresh run that replaced a reused, `cached` lane) from the
 * records, and `retries` (the same lane refused on the same broken route more than once in the last 24 hours) from the
 * background runs' logs.
 */
export function laneWaste(gitDir, { now = Date.now() } = {}) {
  let records = [];
  try { records = JSON.parse(readFileSync(path.join(gitDir, LANE_RECORDS_FILE), "utf8")); } catch { /* no records yet */ }
  const reruns = (Array.isArray(records) ? records : []).filter((record) => record?.rerunOf).map((record) => ({ command: record.command, from: record.rerunOf.reusedFrom }));
  const counts = new Map();
  let logs = [];
  try { logs = readdirSync(path.join(gitDir, LANE_RUNS_DIR)).filter((name) => name.endsWith(".log")); } catch { /* no background runs */ }
  for (const name of logs) {
    const file = path.join(gitDir, LANE_RUNS_DIR, name);
    try {
      if (now - statSync(file).mtimeMs > RETRY_WINDOW_MS) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const match = BROKEN_ROUTE.exec(line);
        if (!match) continue;
        const key = `${match[1]}\u0000${match[2] ?? "78"}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    } catch { /* a log removed while read */ }
  }
  const retries = [...counts].filter(([, count]) => count > 1).map(([key, count]) => {
    const [command, code] = key.split("\u0000");
    return { command, code: Number(code), count };
  });
  return { reruns, retries };
}
