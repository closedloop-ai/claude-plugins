import { spawn } from "node:child_process";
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

/** A process group whose only member has exited and is never reaped, on every platform, until `release` ends its parent. */
export async function unreapedGroup() {
  const parent = spawn("python3", ["-c",
    "import os,time\npid=os.fork()\nif pid==0:\n os.setpgid(0,0)\n os._exit(0)\ntime.sleep(0.3)\nprint(pid,flush=True)\ntime.sleep(60)"]);
  const pid = Number(await new Promise((resolve) => parent.stdout.once("data", (chunk) => resolve(String(chunk)))));
  return { pid, release: () => parent.kill("SIGKILL") };
}
