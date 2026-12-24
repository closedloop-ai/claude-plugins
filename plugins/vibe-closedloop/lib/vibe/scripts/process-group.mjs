import { spawnSync } from "node:child_process";

/** Zombies can keep a process group addressable after its last runnable process has stopped; macOS then answers EPERM. */
export function groupRunning(pid) {
  if (!(pid > 1)) return false;
  try { process.kill(-pid, 0); }
  catch (error) { if (error.code === "ESRCH") return false; if (error.code !== "EPERM") throw error; }
  const ps = spawnSync("ps", ["-Ao", "pgid=,stat="], { encoding: "utf8", timeout: 500 });
  if (ps.status !== 0) return true;
  return ps.stdout.split("\n").some((line) => {
    const [group, state] = line.trim().split(/\s+/, 2);
    return Number(group) === pid && state && !state.startsWith("Z");
  });
}
