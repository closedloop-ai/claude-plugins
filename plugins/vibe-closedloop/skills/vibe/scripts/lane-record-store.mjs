import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { launchedReviewerOrVerifier } from "./agent-models.mjs";
import { LANE_RECORDS_FILE } from "./lane-outcomes.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { git } = await vibeCore("lib/vibe/scripts/session-record.mjs");

export function recordsFile(worktree) {
  return path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), LANE_RECORDS_FILE);
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 60_000;

/** Writes the records through a temp file and a rename, so a reader never sees half a file. */
export function writeRecords(worktree, records) {
  const file = recordsFile(worktree);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`);
  renameSync(temp, file);
}

/** Runs `change` holding the records lock (an atomic mkdir beside the file); a lock older than LOCK_STALE_MS is a dead holder's and is taken over. */
export function withRecordsLock(worktree, change) {
  const lock = `${recordsFile(worktree)}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // The holder released it between the two calls.
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`the lane records lock ${lock} stayed held for ${LOCK_WAIT_MS / 1000}s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return change();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Who owns the session's lane records, for a refusal: the writer recorded in the git dir, by worker id when known. */
function laneRecordOwner(worktree) {
  try {
    const ledger = JSON.parse(readFileSync(path.join(path.dirname(recordsFile(worktree)), "vibe-writer.json"), "utf8"));
    if (typeof ledger?.workerId === "string" && ledger.workerId) return `the session's writer (${ledger.workerId})`;
  } catch {
    // No writer is recorded for this worktree.
  }
  return "the session's writer";
}

/**
 * Why this process may not write lane records, or null: a launched reviewer or verifier, or a git dir it cannot
 * write (a read-only sandbox, such as a Codex reviewer thread's).
 */
export function laneWriteRefusal(worktree, env = process.env) {
  const tell = "; report the lane to the writer, who runs, witnesses and records it";
  const agent = launchedReviewerOrVerifier(env);
  if (agent) return `${agent} cannot write lane records: they belong to ${laneRecordOwner(worktree)}${tell}`;
  const probe = `${recordsFile(worktree)}.probe-${process.pid}`;
  try {
    mkdirSync(probe);
    rmSync(probe, { recursive: true, force: true });
    return null;
  } catch (error) {
    if (!["EACCES", "EPERM", "EROFS"].includes(error?.code)) throw error;
    return `this process cannot write the session's lane records (${error.code}): they belong to ${laneRecordOwner(worktree)}${tell}`;
  }
}

/** Writes `check`'s records, or leaves them to the writer when this process may not write them. */
export function storeRecords(values, records) {
  if (values.recordsRefusal) {
    values.recordsLeft = true;
    return;
  }
  writeRecords(values.worktree, records);
}

/** The session's recorded lane results (`vibe-lane-results.json` in the worktree's git dir), or [] when none exist. */
export function readRecords(worktree) {
  const file = recordsFile(worktree);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}
