#!/usr/bin/env node
// Is the watcher for a work dir running? A watcher re-arm was lost in an
// interrupted tool batch and nobody noticed for about two hours, so pushes sat
// unhandled. watch.sh writes <workDir>/watcher.json at start, after every
// tick and on exit; this reads it.
//
// Usage: watcher.mjs <workDir> [--now <iso>] [--worker-check|--cloud-lock]
//
// Prints `watcher ok pid=<p> tick=<n>s ago`, or `watcher MISSING(<why>)` and
// exits 1. A watcher is live when watcher.json has no exitedAt, its pid is
// alive and its last tick is within twice its interval plus 120 seconds.
// For a program in a fleet home it also prints `WORKER-CHECK-MISSING(<why>)`
// while the recurring worker check's heartbeat is missing or older than two
// intervals (fleet-home.mjs start and resume schedule that check), or
// `WORKER-CHECK-FAILING(<reason>)` while its last pass failed; the exit
// status stays the watcher's. `--worker-check` prints only that line, with no
// age in it, for watch.sh's snapshot, so the armed watcher wakes on it.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { workerCheckHeartbeat } = await vibeCore("lib/fleet-orchestrator/scripts/worker-check-schedule.mjs");

const { cloudRoutineLockAlert } = await vibeCore("lib/vibe/scripts/cloud-routines.mjs");

const TICK_SLACK_SECONDS = 120;

/** The watcher's state for `workDir`: `{ ok, line }`. */
export function watcherState(workDir, now = Date.now()) {
  let state;
  try {
    state = JSON.parse(readFileSync(path.join(workDir, "watcher.json"), "utf8"));
  } catch {
    return missing("no watcher.json");
  }
  if (state.exitedAt) {
    return missing(`exited ${Math.max(0, Math.floor((now - Date.parse(state.exitedAt)) / 60_000))}m ago`);
  }
  if (!isAlive(state.pid)) {
    return missing(`pid ${state.pid} dead`);
  }
  const age = Math.max(0, Math.floor((now - Date.parse(state.lastTickAt ?? state.startedAt)) / 1000));
  const interval = Number(state.intervalSeconds) || 0;
  if (!Number.isFinite(age) || age > 2 * interval + TICK_SLACK_SECONDS) {
    return missing(`no tick for ${Number.isFinite(age) ? age : "?"}s`);
  }
  return { ok: true, line: `watcher ok pid=${state.pid} tick=${age}s ago` };
}

/** The worker check's heartbeat for `workDir`: `{ ok, line }`; null for a work dir that is not a program in a fleet home. */
export function workerCheckState(workDir, now = Date.now()) {
  const resolved = resolveWorkDir(workDir);
  return resolved.home ? workerCheckHeartbeat(resolved.dir, now) : null;
}

/**
 * Each live local or remote board writer (`{ name, where }`) the watcher reads nothing for: no `<where> <name>`
 * sessions.txt line, and, for a writer with no session record (a pane writer), no prs.txt writer column either.
 */
export function unwatchedWriters(workDir, writers) {
  const lines = (file) => {
    try { return readFileSync(path.join(workDir, file), "utf8").split("\n").map((line) => line.trim().split(/\s+/)); } catch { return []; }
  };
  const sessions = new Set(lines("sessions.txt").map(([where, name]) => `${where} ${name}`));
  const pulls = new Set(lines("prs.txt").map(([, , writer]) => writer));
  const recorded = (name, where) => existsSync(path.join(workDir, "sessions", where === "local" ? `${name}.json` : `${name}.remote.json`));
  return Object.entries(writers ?? {}).flatMap(([name, row]) => {
    if (!["local", "remote"].includes(row?.where) || row.retiredAt || row.status?.trim().toUpperCase() === "DONE") return [];
    const watched = sessions.has(`${row.where} ${name}`) || (pulls.has(name) && !recorded(name, row.where));
    return watched ? [] : [{ name, where: row.where }];
  });
}

function missing(why) {
  return { ok: false, line: `watcher MISSING(${why})` };
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { now: { type: "string" }, "worker-check": { type: "boolean" }, "cloud-lock": { type: "boolean" } } });
  const [workDir] = positionals;
  if (!workDir) {
    process.stderr.write("Usage: watcher.mjs <workDir: a fleet home, program dir or flat work dir> [--now <iso>] [--worker-check|--cloud-lock]\n");
    return 2;
  }
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (values["cloud-lock"]) {
    const alert = cloudRoutineLockAlert({ now });
    if (alert) process.stdout.write(alert + "\n");
    return 0;
  }
  const workerCheck = workerCheckState(workDir, now);
  const flagged = workerCheck && !workerCheck.ok ? [workerCheck.line] : [];
  if (values["worker-check"]) {
    process.stdout.write(flagged.map((line) => `${line}\n`).join(""));
    return 0;
  }
  const alert = cloudRoutineLockAlert({ now });
  if (alert) flagged.push(alert);
  const { ok, line } = watcherState(resolveWorkDir(workDir).dir, now);
  process.stdout.write([line, ...flagged].map((entry) => `${entry}\n`).join(""));
  return ok ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main();
}
