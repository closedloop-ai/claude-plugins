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
// A loop outlives plugin updates. When its next pass is due it looks for a newer installed release and starts that
// release's loop with `--predecessor <its lock token>`. The new loop asks for the handoff only once it is running, then
// waits; the old loop runs no further pass, frees the lock and exits, and the new one takes the lock and runs that
// pass. Without a handoff request the old loop keeps going, so a release that cannot start never ends the check.
//
// workerCheckHeartbeat reads that heartbeat for `fleet-home.mjs resume` (and the compaction hook through
// resumeLines) and for codex-fleet-monitor's watcher: no heartbeat, an unreadable one, or one older than two
// of its recorded intervals is `WORKER-CHECK-MISSING`; a fresh one whose pass failed is `WORKER-CHECK-FAILING`.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginInstall, pluginManifest, siblingPluginInstall } from "../../../shared/plugin-roots.mjs";
import { processStartStatus, readProcessStart } from "../../../shared/process-identity.mjs";
import { ownTree, stopOwnedPid } from "../../../hooks/kill-guard.mjs";
import { compareSkillVersions } from "../../vibe/scripts/loaded-skill.mjs";
import { regularJson, writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { installedVibeVersion } from "../../vibe/scripts/startup-record.mjs";
import { readConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { reclaimStaleLock } from "./chat-binding.mjs";

export const DEFAULT_WORKER_CHECK_SECONDS = 900;
export const WORKER_CHECK_HEARTBEAT = "worker-check.json";
export const WORKER_CHECK_LOCK = "worker-check.lock";
export const WORKER_CHECK_LOG = "worker-check.log";
/** How a missing check is brought back: `resume` in the orchestrator chat schedules it again. */
export const RECREATE = "re-create the schedule: run fleet-home.mjs resume in the orchestrator chat, which starts it again";
export const WORKER_CHECK_RELEASE = JSON.parse(readFileSync(new URL("../../../.codex-plugin/plugin.json", import.meta.url), "utf8")).version;
const SCRIPT_IN_PLUGIN = "skills/fleet-orchestrator/scripts/worker-check.mjs";
const WORKER_CHECK_SCRIPT = fileURLToPath(new URL(`../../../${SCRIPT_IN_PLUGIN}`, import.meta.url));
/** Read once: an update can delete this release while its loop runs. */
const SELF = pluginInstall(import.meta.url);
const LEGACY_OBSERVATION_MS = 250;
const LEGACY_STOP_WAIT_MS = 2_000;
const PAUSE = new Int32Array(new SharedArrayBuffer(4));

const pause = ms => Atomics.wait(PAUSE, 0, 0, ms);
function savedJson(file) {
  try { return regularJson(file); } catch { return null; }
}

function lockMatches(left, right) {
  return left?.pid === right.pid && left?.identity === right.identity && left?.at === right.at;
}

const scriptRelease = /(?:^|\/)plugins\/cache\/[^/]+\/vibe(?:-generic)?\/(\d+\.\d+\.\d+)\/skills\/fleet-orchestrator\/scripts\/worker-check\.mjs(?=\s|$)/;

/** Resolve the release from existing program records. Never query a process command line. */
function legacyRelease(programDir, holder, release) {
  const schedule = savedJson(path.join(programDir, "worker-check-schedule.json"));
  const script = holder.script ?? (lockMatches(schedule, holder) ? schedule.script : null);
  const fromSchedule = scriptRelease.exec(script ?? "")?.[1];
  if (fromSchedule) return fromSchedule;
  const version = savedJson(path.join(programDir, "plugin-version.json"));
  let installed;
  try { installed = installedVibeVersion(version, version?.runtime); } catch { /* A malformed version record proves nothing. */ }
  const recorded = [version?.loadedSkill?.version, installed].find(value => compareSkillVersions(value, release) === -1);
  return recorded ?? scriptRelease.exec(holder.identity ?? "")?.[1] ?? null;
}

function sleepingWithoutChildren(pid, ownership) {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 });
  return state.status === 0 && /^S/.test(state.stdout.trim()) && ownTree(pid, ownership).length === 1;
}

/** The old heartbeat is written before cleanup. Also witness the owned loop sleeping without children before its next pass can start. */
function stopLegacyLoop(programDir, holder, { seconds, now, startOf, status, idle, stop, wait }) {
  const lockFile = path.join(programDir, WORKER_CHECK_LOCK);
  const reservation = `${lockFile}.legacy-${holder.pid}`;
  const heartbeat = path.join(programDir, WORKER_CHECK_HEARTBEAT);
  const started = startOf(holder.pid);
  if (!started || !(holder.identity === started || holder.identity.startsWith(`${started} `))) return "lock identity could not be verified";
  const ownership = { cwd: programDir, ledger: { [holder.pid]: { cwd: programDir, started } }, startOf };
  const beat = savedJson(heartbeat);
  const at = Date.parse(beat?.at);
  const end = at + seconds * 1000;
  const safe = () => beat?.pid === holder.pid && Number.isSafeInteger(beat.passes) && beat.passes > 0 &&
    at >= Date.parse(holder.at) && beat.intervalSeconds === seconds && workerCheckSeconds(programDir) === seconds &&
    now() >= at && now() + LEGACY_OBSERVATION_MS < end &&
    lockMatches(savedJson(lockFile), holder) && JSON.stringify(savedJson(heartbeat)) === JSON.stringify(beat);
  const owner = { pid: process.pid, identity: readProcessStart(process.pid), token: randomUUID() };
  try {
    const seen = existsSync(reservation) ? readFileSync(reservation, "utf8") : null;
    if (seen) {
      const prior = JSON.parse(seen);
      if (processStartStatus(prior.pid, prior.identity) !== "dead" || !reclaimStaleLock(reservation, seen)) {
        return "a legacy replacement is already reserved";
      }
    }
    writeAtomic(reservation, owner, { exclusive: true, createParent: false });
  } catch (error) {
    return error.code === "EEXIST" ? "a legacy replacement is already reserved" : "the replacement could not be reserved";
  }
  try {
    if (!safe() || !idle(holder.pid, ownership)) return "the pass boundary could not be verified";
    wait(LEGACY_OBSERVATION_MS);
    if (!idle(holder.pid, ownership) || !safe()) return "the pass boundary could not be verified";
    stop(holder.pid, ownership);
    const deadline = performance.now() + LEGACY_STOP_WAIT_MS;
    while (status(holder.pid, holder.identity) === "live" && performance.now() < deadline) wait(25);
    if (status(holder.pid, holder.identity) !== "dead" || startOf(holder.pid)) return "the old loop's exit could not be verified";
    const current = workerCheckLock(programDir);
    if (current && !lockMatches(current, holder)) return "another loop already took ownership";
    return null;
  } catch {
    return "the pass boundary or owned stop could not be verified";
  } finally {
    try {
      if (savedJson(reservation)?.token === owner.token) unlinkSync(reservation);
    } catch { /* The program may have closed. */ }
  }
}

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

/** Read the holder without treating a malformed in-flight write as a missing lock. */
export function workerCheckLock(programDir) {
  try { return JSON.parse(readFileSync(path.join(programDir, WORKER_CHECK_LOCK), "utf8")) ?? {}; }
  catch (error) { return error.code === "ENOENT" ? null : {}; }
}

/** The live loop holding the lock, or null when its PID is absent or was reused. */
export function workerCheckLoopPid(programDir, { status = processStartStatus } = {}) {
  const lock = workerCheckLock(programDir);
  return lock && status(Number(lock.pid), lock.identity) !== "dead" ? Number(lock.pid) || null : null;
}

/** The request a running replacement gives the exact holder, which honors it only at the boundary between passes. */
export function workerCheckHandoff(programDir, token) {
  return /^[0-9a-f-]{36}$/.test(token ?? "") ? path.join(programDir, WORKER_CHECK_LOCK + ".handoff-" + token) : null;
}

/** The installed release's worker check, `{ release, script }`, when it is newer than this one, else null. */
export function newerWorkerCheck(programDir, { self = SELF, release = WORKER_CHECK_RELEASE } = {}) {
  try {
    const { root } = siblingPluginInstall(self.name, { self, cwd: programDir });
    const installed = pluginManifest(root)?.version;
    return compareSkillVersions(release, installed) === -1 ? { release: installed, script: path.join(root, SCRIPT_IN_PLUGIN) } : null;
  } catch { return null; } // Mid-update there may be no readable install. The next pass looks again.
}

/** Starts `worker-check.mjs loop <programDir>` detached, its output appended to worker-check.log; returns its pid. */
export function spawnWorkerCheckLoop(programDir, env = process.env, predecessor, script = WORKER_CHECK_SCRIPT) {
  mkdirSync(programDir, { recursive: true });
  const log = openSync(path.join(programDir, WORKER_CHECK_LOG), "a");
  try {
    const child = spawn(process.execPath, [script, "loop", programDir, ...(predecessor ? ["--predecessor", predecessor] : [])], { detached: true, stdio: ["ignore", log, log], env });
    child.once("error", () => {}); // Reported below; unhandled, it would end the caller's process.
    child.unref();
    if (!child.pid) throw new Error("the worker check loop could not be started");
    return child.pid;
  } finally {
    closeSync(log);
  }
}

/** Schedules the check for `programDir` unless a live loop holds it; returns the line `start` or `resume` prints. */
export function scheduleWorkerCheck(programDir, { env = process.env, spawnLoop = spawnWorkerCheckLoop, status = processStartStatus, startOf = readProcessStart,
  release = WORKER_CHECK_RELEASE, now = Date.now, idle = sleepingWithoutChildren, stop = stopOwnedPid, wait = pause } = {}) {
  if (!existsSync(programDir)) throw new Error(`no program dir ${programDir} to schedule the worker check for`);
  const seconds = workerCheckSeconds(programDir);
  const every = seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
  const holder = workerCheckLock(programDir);
  if (holder) {
    const state = status(Number(holder.pid), holder.identity);
    const help = "check the worker-check lock with its owning session, then run fleet-home.mjs resume";
    if (state === "unknown" || (state === "dead" && startOf(holder.pid))) {
      return `WORKER-CHECK-LIVE ${holder.pid ?? "unknown"}: lock identity could not be verified; ${help}`;
    }
    if (state === "live") {
      if (holder.release === release) return `WORKER-CHECK-LIVE ${holder.pid}: the recurring worker check already runs for this program every ${every}`;
      const handoff = workerCheckHandoff(programDir, holder.token);
      if (!handoff || !holder.release) {
        const legacy = legacyRelease(programDir, holder, release);
        const stale = compareSkillVersions(legacy, release);
        if (stale !== -1) return `WORKER-CHECK-LIVE ${holder.pid}: a stale release could not be verified; ${help}`;
        const problem = stopLegacyLoop(programDir, holder, { seconds, now, startOf, status, idle, stop, wait });
        if (problem) return `WORKER-CHECK-LIVE ${holder.pid}: ${problem}; ${help}`;
        const replacement = spawnLoop(programDir, env);
        return `WORKER-CHECK-REPLACED ${holder.pid}: ${replacement} takes over on ${release} after the legacy ${legacy} loop exited between passes`;
      }
      if (existsSync(handoff)) return `WORKER-CHECK-REPLACING ${holder.pid}: replacement waits for the current pass to finish`;
      try {
        const replacement = spawnLoop(programDir, env, holder.token);
        return `WORKER-CHECK-REPLACING ${holder.pid}: ${replacement} takes over on ${release} at the pass boundary`;
      } catch {
        return `WORKER-CHECK-LIVE ${holder.pid}: could not start a replacement; run fleet-home.mjs resume once this pass ends`;
      }
    }
  }
  const pid = spawnLoop(programDir, env);
  return `WORKER-CHECK-SCHEDULED ${pid} every ${every}: it runs until this program is closed; its findings arrive as events/worker-check.md, which the watcher reports`;
}
