import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readSlotProcessStart } from "../../../plugins/vibe/lib/vibe/scripts/owned-state.mjs";
import { processStartStatus, readProcessStart } from "../../../plugins/vibe/shared/process-identity.mjs";

export const RECORD_TURN_LOCK = "vibe-record-turn.lock";
export const CLAUDE_OPERATION_OWNER = "claude-operation-owner.json";
/** Kept beside the owner file: a writer still bound to an earlier release refuses any new key in that one. */
export const RECORD_LAUNCHER = "claude-launcher.json";
const MAX_OWNER_BYTES = 1024 * 1024;
const LINUX_TICKS = "linux-ticks:";

/** The process holding a Claude record turn, and its worker: a launch in progress, then that worker's process group. */
const launcherSchema = z.object({ pid: z.number().int().min(2),
  startedAt: z.string().max(128).refine(text => /^linux-ticks:\d+$/.test(text) || !Number.isNaN(Date.parse(text))),
  worker: z.union([z.literal("starting"), z.number()]).optional() }).strict();
const ownerSchema = z.object({ context: z.object({ requestId: z.string() }).passthrough() }).passthrough();

/** The start of `pid` in the form of `identity`. Wall-clock forms are text, so every reader uses one time zone. */
function startOf(pid: number, identity: string) {
  return readSlotProcessStart(pid, identity, { readStart: id => readProcessStart(id, { env: { ...process.env, TZ: "UTC" } }) });
}

/** Save this process as the lock's launcher. A start time that cannot be read leaves the lock without one, never released. */
export function recordLauncher(lock: string) {
  const startedAt = startOf(process.pid, process.platform === "linux" ? LINUX_TICKS : "wall clock");
  if (startedAt) writeFileSync(join(lock, RECORD_LAUNCHER), JSON.stringify({ pid: process.pid, startedAt }), { mode: 0o600, flag: "wx" });
}

/** Keep the lock held by a worker that outlives its launcher: mark each launch first, then name its process group. */
export function recordLaunchedWorker(lock: string, worker: "starting" | number) {
  const file = join(lock, RECORD_LAUNCHER);
  if (!existsSync(file)) return;
  const launcher = launcherSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ ...launcher, worker }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

/**
 * Release the record lock in `dir` only when its exact launcher is gone and so is the worker's process group.
 * The caller holds the writer mutex. Returns why a lock was kept, or nothing when none remains.
 */
export function releaseDeadRecordLock(dir: string): { kept?: string; released?: { requestId: string | null } } {
  const lock = join(dir, RECORD_TURN_LOCK);
  if (!existsSync(lock)) return {};
  const requestId = readPrivate(lock, CLAUDE_OPERATION_OWNER, ownerSchema)?.context.requestId ?? null;
  const holder = requestId ? `Request "${requestId}" holds it` : "Its holder recorded no request";
  const launcher = readPrivate(lock, RECORD_LAUNCHER, launcherSchema);
  if (!launcher) {
    return { kept: `${holder} and no launcher process, so it is never released automatically. When that worker has stopped, its parent closes the record turn it started.` };
  }
  const state = launcherState(launcher);
  if (state === "live") return { kept: `${holder} and its worker is still running. Wait for that turn to end, then try again.` };
  if (state === "unknown") return { kept: `${holder} and its worker cannot be checked, so it was kept. Confirm that worker has stopped before its parent closes the record turn.` };
  rmSync(lock, { recursive: true });
  process.stderr.write(`Released the record lock${requestId ? ` of request "${requestId}"` : ""}: its launcher process is gone.\n`);
  return { released: { requestId } };
}

function readPrivate<T extends z.ZodTypeAny>(lock: string, name: string, schema: T): z.infer<T> | undefined {
  try {
    const file = join(lock, name);
    const stat = lstatSync(file);
    if (!lstatSync(lock).isDirectory() || !stat.isFile() || stat.size > MAX_OWNER_BYTES) return;
    return schema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch { return; }
}

function launcherState({ pid, startedAt, worker }: z.infer<typeof launcherSchema>) {
  const launcher = processStartStatus(pid, startedAt, { startOf: id => startOf(id, startedAt) });
  if (launcher !== "dead" || worker === undefined) return launcher;
  // The launcher ended between starting a worker and naming its group, so nothing proves that worker stopped.
  if (worker === "starting") return "unknown";
  // Signalling -1 reaches every process this user owns, so a group that is not above 1 is never signalled.
  if (!(Number.isSafeInteger(worker) && worker > 1)) return "unknown";
  try { process.kill(-worker, 0); return "live"; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "dead" : "unknown"; }
}
