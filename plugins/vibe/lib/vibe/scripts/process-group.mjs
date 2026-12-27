import { spawnSync } from "node:child_process";

/** Test whether a group still runs, keeping it live when the probe is denied and its members are hidden. */
export function groupRunning(pid, { run = spawnSync, signal = process.kill } = {}) {
  if (!(pid > 1)) return false;
  let denied = false;
  try { signal(-pid, 0); }
  catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM") throw error;
    denied = true;
  }
  const ps = run("ps", ["-Ao", "pgid=,stat="], { encoding: "utf8", timeout: 500 });
  if (ps.status !== 0) return true;
  let visible = false;
  for (const line of ps.stdout.split("\n")) {
    const [group, state] = line.trim().split(/\s+/, 2);
    if (Number(group) !== pid || !state) continue;
    if (!state.startsWith("Z")) return true;
    visible = true;
  }
  return denied && !visible;
}

/** Every running process by id, with its parent and the birth time that tells it from a later one, or null when unreadable. */
export function runningProcesses({ run = spawnSync } = {}) {
  const ps = run("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "lstart="],
    { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
  if (ps.error || ps.status !== 0) return null;
  const rows = new Map();
  for (const line of ps.stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/.exec(line);
    // A zombie has exited and only waits for its parent to collect it.
    if (row && !row[3].startsWith("Z")) rows.set(Number(row[1]), { parent: Number(row[2]), started: row[4] });
  }
  return rows;
}

/** `pid` and every process under it in `rows`, deepest first, so children stop before the parent that would restart them. */
export function processTree(pid, rows) {
  const found = new Set();
  const walk = (parent) => {
    if (found.has(parent)) return;
    for (const [child, row] of rows) if (row.parent === parent && child !== parent) walk(child);
    found.add(parent);
  };
  if (rows.has(pid)) walk(pid);
  return [...found];
}
