// The recurring worker check's schedule and heartbeat. The check once lived only as a prose instruction to
// start a loop or cron while the operator was away; the harness schedule died with the chat, a reboot dropped
// it, and nothing noticed (2026-11-30: two writers planned full reruns and a filed ticket sat with no writer).
// Operator, 2026-11-30: "obviously should make its way into vibe as a bug fix so we don't rely on a cron we
// created in prose. it should happen even on new fleet-orchestrator sessions".
//
// No harness lets a command create a harness schedule (Claude Code's loop and cron are model tools, Codex has
// none), so the schedule is a vibe-owned background process, as setup-ctl.mjs and verify-background.mjs start
// theirs: `fleet-home.mjs start` and `resume` call scheduleWorkerCheck, which starts
// skills/fleet-orchestrator/scripts/worker-check.mjs `loop <program dir>` detached unless a live loop already
// holds the program's lock. The loop runs one pass every WORKER_CHECK_SECONDS (config.env, default 900),
// writes the timestamped heartbeat worker-check.json, and exits on its own once its program is closed.
//
// workerCheckHeartbeat reads that heartbeat for `fleet-home.mjs resume` (and the compaction hook through
// resumeLines) and for codex-fleet-monitor's watcher: no heartbeat, an unreadable one, or one older than two
// of its recorded intervals is `WORKER-CHECK-MISSING`; a fresh one whose pass failed is `WORKER-CHECK-FAILING`.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processStartStatus } from "../../../shared/process-identity.mjs";
import { readConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";

export const DEFAULT_WORKER_CHECK_SECONDS = 900;
export const WORKER_CHECK_HEARTBEAT = "worker-check.json";
export const WORKER_CHECK_LOCK = "worker-check.lock";
export const WORKER_CHECK_LOG = "worker-check.log";
/** How a missing check is brought back: `resume` in the orchestrator chat schedules it again. */
export const RECREATE = "re-create the schedule: run fleet-home.mjs resume in the orchestrator chat, which starts it again";
const WORKER_CHECK_SCRIPT = fileURLToPath(new URL("../../../skills/fleet-orchestrator/scripts/worker-check.mjs", import.meta.url));

/** A positive whole number from config `key`, else `fallback`. */
export function positiveConfig(config, key, fallback) {
  const value = Number(config?.[key]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** The check's interval in seconds for `programDir` (WORKER_CHECK_SECONDS, default 900). */
export function workerCheckSeconds(programDir) {
  return positiveConfig(readConfig(resolveWorkDir(programDir)), "WORKER_CHECK_SECONDS", DEFAULT_WORKER_CHECK_SECONDS);
}

/**
 * The heartbeat state of `programDir`: `{ ok, why, line }`. `why` is `no heartbeat`, `unreadable heartbeat` or
 * `stale heartbeat` (older than two of the intervals it recorded) or `failing` (the pass failed). `line` carries no age, so a snapshot holding
 * it changes only when the state does.
 */
export function workerCheckHeartbeat(programDir, now = Date.now()) {
  let beat;
  try {
    beat = JSON.parse(readFileSync(path.join(programDir, WORKER_CHECK_HEARTBEAT), "utf8"));
  } catch (error) {
    return missing(error?.code === "ENOENT" ? "no heartbeat" : "unreadable heartbeat");
  }
  const at = Date.parse(beat?.at);
  const interval = Number(beat?.intervalSeconds);
  if (!Number.isFinite(at) || !(interval > 0)) return missing("unreadable heartbeat");
  if (now - at > 2 * interval * 1000) return missing("stale heartbeat");
  if (beat.lastError) {
    const reason = String(beat.lastError).replace(/\s+/g, " ");
    return { ok: false, why: "failing", line: `WORKER-CHECK-FAILING(${reason}): the last worker check pass failed and its earlier findings stand; fix the cause, then run worker-check.mjs run <orchDir>` };
  }
  return { ok: true, why: null, line: "WORKER-CHECK ok" };
}

function missing(why) {
  return { ok: false, why, line: `WORKER-CHECK-MISSING(${why}): the recurring worker check is not running; ${RECREATE}` };
}

/** The live loop holding `programDir`'s lock: its pid, or null. A lock whose identity cannot be read counts as live. */
export function workerCheckLoopPid(programDir, { status = processStartStatus } = {}) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(path.join(programDir, WORKER_CHECK_LOCK), "utf8"));
  } catch {
    return null;
  }
  return status(Number(lock?.pid), lock?.identity) === "dead" ? null : Number(lock?.pid) || null;
}

/** Starts `worker-check.mjs loop <programDir>` detached, its output appended to worker-check.log; returns its pid. */
export function spawnWorkerCheckLoop(programDir, env = process.env) {
  mkdirSync(programDir, { recursive: true });
  const log = openSync(path.join(programDir, WORKER_CHECK_LOG), "a");
  try {
    const child = spawn(process.execPath, [WORKER_CHECK_SCRIPT, "loop", programDir], { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
    return child.pid;
  } finally {
    closeSync(log);
  }
}

/** Schedules the check for `programDir` unless a live loop holds it; returns the line `start` or `resume` prints. */
export function scheduleWorkerCheck(programDir, { env = process.env, spawnLoop = spawnWorkerCheckLoop, status = processStartStatus } = {}) {
  if (!existsSync(programDir)) throw new Error(`no program dir ${programDir} to schedule the worker check for`);
  const seconds = workerCheckSeconds(programDir);
  const every = seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
  const live = workerCheckLoopPid(programDir, { status });
  if (live) return `WORKER-CHECK-LIVE ${live}: the recurring worker check already runs for this program every ${every}`;
  const pid = spawnLoop(programDir, env);
  return `WORKER-CHECK-SCHEDULED ${pid} every ${every}: it runs until this program is closed; its findings arrive as events/worker-check.md, which the watcher reports`;
}
