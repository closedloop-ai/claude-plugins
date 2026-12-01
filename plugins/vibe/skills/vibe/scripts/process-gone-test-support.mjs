import { setTimeout as sleep } from "node:timers/promises";

/**
 * Whether a process is gone, waiting at most `timeoutMs` for it. A killed process whose parent ended first still
 * answers a liveness probe until it is reaped, so an assertion right after the kill fails on a loaded machine.
 */
export async function processGone(pid, timeoutMs = 5000) {
  for (const deadline = Date.now() + timeoutMs; ; ) {
    try { process.kill(pid, 0); } catch (error) { if (error?.code === "ESRCH") return true; }
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}
