/** Whether a PID is running or unreadable, excluding zombies. */
export const processRunning: typeof groupRunning;
/** Whether any member of this process group still runs; exited, unreaped members do not count. */
export function groupRunning(pid: number, options?: {
  run?: typeof import("node:child_process").spawnSync;
  signal?: typeof process.kill;
}): boolean;
/** Every running process by id, with its parent and birth time, or null when the process list cannot be read. */
export function runningProcesses(options?: { run?: typeof import("node:child_process").spawnSync }): Map<number, { parent: number; started: string }> | null;
/** `pid` and every process under it in `rows`, deepest first. */
export function processTree(pid: number, rows: Map<number, { parent: number; started: string }>): number[];
