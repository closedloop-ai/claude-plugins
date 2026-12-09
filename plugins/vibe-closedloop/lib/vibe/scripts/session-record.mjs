import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolatedTestRead } from "./test-state-isolation.mjs";

/** Executes bounded git reads and operations for the session's exact worktree. */
export function git(cwd, args, options = {}) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"], timeout: options.timeout, env: options.env,
  }).trim();
}

// Each worktree's git directory, with the `.git` entry it was resolved through. A provider read resolves it on
// every call, and one inventory spent 143 of its 169 seconds spawning `git rev-parse` for the same answer.
const gitDirs = new Map();

/** Resolves the private record shared by vibe and handoff, never tracked files. */
function recordPath(worktree) {
  return path.join(absoluteGitDir(worktree), "vibe-session.json");
}

/** The worktree's absolute git directory, reused while its `.git` entry and that directory are unchanged. */
export function absoluteGitDir(worktree) {
  const key = path.resolve(worktree);
  const entry = gitEntry(key);
  const known = gitDirs.get(key);
  if (known && entry !== null && known.entry === entry && existsSync(path.join(known.gitDir, "HEAD"))) return known.gitDir;
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  if (entry === null) gitDirs.delete(key);
  else gitDirs.set(key, { entry, gitDir });
  return gitDir;
}

/** A checkout root's `.git`: a linked worktree's pointer text, `directory` for a main checkout, or null elsewhere. */
function gitEntry(root) {
  const file = path.join(root, ".git");
  try {
    const stat = lstatSync(file);
    if (stat.isDirectory()) return "directory";
    return stat.isFile() ? readFileSync(file, "utf8") : null;
  } catch { return null; }
}

/** Where `worktree`'s session record lives (its private git directory); throws outside a git checkout. */
export function sessionRecordPath(worktree) {
  return recordPath(worktree);
}

/** Reads the persisted record without adding surface-specific defaults. Proof worktrees have no record. */
export function readSessionRecord(worktree) {
  return readSessionRecordFile(recordPath(worktree));
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SESSION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Verify the lead's session id, commit and tree against a clean proof worktree.
 * The tuple gives a proof location an identity without granting session-record access.
 */
export function proofSession(worktree, identity) {
  const { sessionId, head, tree } = identity ?? {};
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)
    || typeof head !== "string" || !COMMIT.test(head) || typeof tree !== "string" || !COMMIT.test(tree)
    || Object.keys(identity).length !== 3) {
    throw new Error("proof session requires a session id, exact commit and tree hash");
  }
  if (realpathSync(worktree) !== realpathSync(git(worktree, ["rev-parse", "--show-toplevel"]))) {
    throw new Error("proof session requires the exact proof worktree root");
  }
  if (existsSync(recordPath(worktree))) throw new Error(`proof session refused: ${worktree} has its own session record`);
  const [actual, actualTree] = git(worktree, ["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n");
  if (actual !== head) throw new Error(`proof worktree ${worktree} is at ${actual}, not the session's exact commit ${head}`);
  if (actualTree !== tree) throw new Error(`proof worktree ${worktree} does not match the session's exact tree ${tree}`);
  if (git(worktree, ["status", "--porcelain", "--untracked-files=normal"])) {
    throw new Error("proof worktree has changes outside the session's exact tree");
  }
  return { sessionId, head, tree, branch: `vibe/${sessionId}` };
}

/**
 * Capture only the proof identity from the originating session's own worktree: clean by default, or with `committed`
 * its last commit and that commit's tree, whatever it has not committed yet.
 */
export function exportProofSession(worktree, { committed = false } = {}) {
  const record = readSessionRecord(worktree);
  if (!SESSION_ID.test(record?.slug ?? "") || git(worktree, ["branch", "--show-current"]) !== `vibe/${record.slug}`) {
    throw new Error("proof session requires the originating vibe worktree");
  }
  if (!committed && git(worktree, ["status", "--porcelain", "--untracked-files=normal"])) {
    throw new Error("proof session requires a clean originating worktree");
  }
  const [head, tree] = git(worktree, ["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n");
  return { sessionId: record.slug, head, tree };
}

/** Read the current contents of a session record previously resolved for this worktree. */
export function readSessionRecordFile(file) {
  assertIsolatedTestRead(file);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** Keeps Desktop bridge URLs and all ownership data readable only by the owner. */
export function writeSessionRecord(worktree, record) {
  const file = recordPath(worktree);
  mkdirSync(path.dirname(file), { recursive: true });
  // Written whole and renamed into place, so a reader never sees a half-written record (provider.mjs reads one as broken).
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

/** Reads older ticket records (`handoffTicket`) without inventing a ticket when neither field exists. */
export function sessionLiveTicket(record) {
  return record.liveTicket ?? record.handoffTicket ?? null;
}

/** A follow-up branch that can be stored in canonical session history. */
export function isSessionFollowUpBranch(branch) {
  return /^vibe\/[a-z0-9][a-z0-9/-]*$/.test(branch ?? "");
}

/** Check that each recorded move continues from the original branch to the current one. */
function recordedSessionBranch(session) {
  let branch = `vibe/${session.slug}`;
  for (const move of session.branchHistory ?? []) {
    if (move?.from !== branch || !isSessionFollowUpBranch(move.to)
      || !/^[a-f0-9]{40}$/i.test(move.pullRequest?.head ?? "") || !Number.isFinite(Date.parse(move.movedAt))) return false;
    branch = move.to;
  }
  return branch === session.branch;
}

/** Verify the linked, canonical worktree and private creation evidence written by `vibe new`. */
export function assertVibeCreatedWorktree(worktree, record) {
  if (typeof worktree !== "string" || !path.isAbsolute(worktree)) throw new Error("an absolute Vibe worktree is required");
  const root = git(worktree, ["rev-parse", "--show-toplevel"]);
  if (realpathSync(root) !== realpathSync(worktree)) throw new Error("use the exact Vibe worktree root");
  const privateDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  const commonDir = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!existsSync(path.join(privateDir, "commondir")) || !lstatSync(path.join(worktree, ".git")).isFile()) {
    throw new Error("a Vibe-created linked worktree is required");
  }
  const session = record ?? readSessionRecord(worktree);
  if (!session || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(session.slug ?? "") || !recordedSessionBranch(session)) {
    throw new Error("a Vibe-created session record and branch are required");
  }
  const canonical = path.join(path.dirname(realpathSync(commonDir)), ".claude", "worktrees", `vibe-${session.slug}`);
  if (realpathSync(worktree) !== canonical) throw new Error("Vibe worktree is outside its canonical creation path");
  if (git(worktree, ["branch", "--show-current"]) !== session.branch) throw new Error("Vibe branch and worktree disagree");
  if (session.worktree && realpathSync(session.worktree) !== realpathSync(worktree)) throw new Error("Vibe record belongs to another worktree");
  if (typeof session.liveTicketCreatedBySession !== "boolean") throw new Error("Vibe ticket ownership provenance is missing");
  if (!session.operator?.id || !session.operator?.email) throw new Error("Vibe operator identity is missing");
  if (!/^[a-f0-9]{40}$/i.test(session.baseCommit ?? "") || !Number.isFinite(Date.parse(session.createdAt ?? ""))) {
    throw new Error("Vibe creation base and time are missing");
  }
  try { git(worktree, ["merge-base", "--is-ancestor", session.baseCommit, "HEAD"]); }
  catch { throw new Error("Vibe creation base is not an ancestor of this worktree"); }
  return session;
}
