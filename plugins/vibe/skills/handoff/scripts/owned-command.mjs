// Runs the frozen-render check's own child commands (its slot wait and build, its base worktree's bootstrap) so that
// stopping the check stops them too. A command run with spawnSync blocks Node, so a stop signal ends the check at once
// and leaves the command and the base worktree behind.

import { spawn } from "node:child_process";
import { processTree, runningProcesses } from "../../../lib/vibe/scripts/process-group.mjs";

const GRACE_MS = 5_000;
const POLL_MS = 100;
const STOP_EXIT_CODES = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 });

/** The check was told to stop; `exitCode` is the shell's code for that signal. */
export class StoppedBySignal extends Error {
  constructor(name) {
    super(`stopped by ${name}`);
    this.exitCode = STOP_EXIT_CODES[name];
  }
}

/** Throws when a stop has arrived. A stop during synchronous work reaches its listener only once the event loop turns. */
export async function throwIfStopped(signal) {
  if (!signal) return;
  // From an I/O callback the first turn runs before the loop looks for signals again; the second one does not.
  for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
  signal.throwIfAborted();
}

/**
 * Runs `action(signal)`, whose signal aborts on the first SIGHUP, SIGINT or SIGTERM. The process stays alive until
 * `action` has settled, so its cleanup finishes; a stopped action then rejects with StoppedBySignal.
 */
export async function withStopSignal(action, { emitter = process } = {}) {
  const controller = new AbortController();
  // One listener per signal that takes no arguments: withVerifyStorybook calls earlier listeners again without any.
  const listeners = Object.keys(STOP_EXIT_CODES).map((name) => [name, () => controller.abort(new StoppedBySignal(name))]);
  for (const [name, listener] of listeners) emitter.on(name, listener);
  try {
    const result = await action(controller.signal);
    await throwIfStopped(controller.signal);
    return result;
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    for (const [name, listener] of listeners) emitter.off(name, listener);
  }
}

/**
 * Runs one command and resolves `{ status, signal, error, stdout }` as spawnSync would, with stdout only when it is
 * piped. When `signal` aborts, it stops the command and everything under it, waits for them and rejects with the reason.
 */
export async function runOwnedCommand(command, args, { signal, graceMs = GRACE_MS, ...options } = {}) {
  signal?.throwIfAborted();
  const child = spawn(command, args, options);
  const chunks = [];
  child.stdout?.on("data", (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve) => {
    child.once("error", (error) => resolve({ status: null, signal: null, error }));
    child.once("close", (status, endedBy) => resolve({ status, signal: endedBy, ...(child.stdout ? { stdout: Buffer.concat(chunks).toString("utf8") } : {}) }));
  });
  if (!signal) return finished;
  let onAbort;
  const aborted = new Promise((resolve) => { onAbort = () => resolve(null); signal.addEventListener("abort", onAbort, { once: true }); });
  try {
    const result = await Promise.race([finished, aborted]);
    if (result) return result;
    if (child.pid) await stopTree(child, graceMs);
    throw signal.reason;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Stops `child` and its descendants: SIGTERM once, then SIGKILL for any still there after `graceMs`. Every process is
 * recorded with its birth time from this child's own tree and signalled only while that time still matches. One that
 * appears after the SIGTERM may be a stopping command's own cleanup, so it gets the same grace. While the process list
 * cannot be read it waits, because ending the child alone would hide what the child started; after `graceMs` it does.
 */
export async function stopTree(child, graceMs, { processes = runningProcesses, kill = process.kill } = {}) {
  const recorded = new Map();
  const send = (pids, name) => { for (const pid of pids) { try { kill(pid, name); } catch { /* It exited since the list was read. */ } } };
  let deadline = Date.now() + graceMs;
  for (let told = false; ;) {
    // The child's id cannot be reused before Node collects it.
    const running = child.exitCode === null && child.signalCode === null;
    const rows = processes();
    if (running && rows?.has(child.pid)) recorded.set(child.pid, rows.get(child.pid).started);
    const live = new Set(!rows && running ? [child.pid] : []);
    for (const [pid, started] of rows ? recorded : []) {
      if (rows.get(pid)?.started === started) for (const member of processTree(pid, rows)) live.add(member);
    }
    for (const pid of rows ? live : []) recorded.set(pid, rows.get(pid).started);
    if (live.size === 0 && (rows || recorded.size === 0)) return;
    const late = Date.now() >= deadline;
    if (told && late) {
      send(live, "SIGKILL");
      if (Date.now() >= deadline + graceMs) return;
    } else if (!told && (rows || late)) {
      send(live, "SIGTERM");
      told = true;
      deadline = Date.now() + graceMs;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
