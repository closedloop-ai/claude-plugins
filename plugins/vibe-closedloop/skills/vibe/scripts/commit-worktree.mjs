#!/usr/bin/env node
// Commits a worktree's changes for an orchestrator (vibe, handoff, or
// vibe-seed-refresh). No worker commits: committing runs the repository's
// commit hooks, so the orchestrator owns it and gets back one short JSON line
// instead of the hook output.
//
// Usage:
//   commit-worktree.mjs --worktree <path> --subject <text> [--body <text>] [--exclude <path>]...
//   commit-worktree.mjs --worktree <path> --amend [--subject <text>] [--body <text>]
//
// Stages everything, then leaves out the session's `localFixes` (from the
// vibe session record, when the worktree has one), files that never belong
// in a commit (`.env` files and `.control/`, `node_modules/`, `.next/`,
// `.turbo/`, `storybook-static/`) and each untracked file or folder named by
// `--exclude`: a person's own files the session did not write, which the
// inventory lists as foreign. A person's 17 untracked skill files once held a
// commit for 1 h 37 min while a question about moving them waited
// (2026-10-26). `--exclude` never drops a tracked change, and a path that
// names no untracked file is refused, so a typo cannot hide work. A staged
// merge (MERGE_HEAD) is concluded, and a file left out of it stays as Git
// merged it, so main's own change to that file is kept.
// Hooks always run; a refused commit commits nothing and reports the end of
// the hook output. `--amend` is only for a repaired commit that no remote
// contains yet and still runs hooks. Never squashes
// or skips hooks.
// Prints one JSON object on stdout. Errors print {"ok":false,"error":...} and
// exit non-zero.

import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { isLocalFix, localFixPaths } from "../../../lib/vibe/scripts/local-fix-paths.mjs";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { committedLocalPlans, isLocalPlanPath, sessionLocalPlanPrefix } from "./local-plans.mjs";
import { mainSyncFailure, prepareMainSync, readMainSyncInput } from "./dist/main-sync.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { verifySeedWalkWorktree } from "../../vibe-seed-refresh/scripts/seed-walk-guard.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { pushReviewEvidence } from "../../../lib/handoff/scripts/test-expectation-evidence.mjs";

const { git, readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");

const MAX_SUBJECT_LENGTH = 72;
const HOOK_OUTPUT_LINES = 40;
// A commit hook can run an affected typecheck; give it room before giving up.
const COMMIT_TIMEOUT_MS = 30 * 60 * 1000;
const NEVER_COMMITTED_SEGMENTS = new Set([".control", "node_modules", ".next", ".turbo", "storybook-static"]);
const ENV_FILE = /^\.env(?:\..+)?$/;
const ENV_EXAMPLE = /^\.env\.example$/;

const { values } = parseArgs({
  options: {
    worktree: { type: "string" },
    subject: { type: "string" },
    body: { type: "string" },
    exclude: { type: "string", multiple: true, default: [] },
    amend: { type: "boolean", default: false },
    "prepare-main-sync": { type: "boolean", default: false },
  },
});

try {
  const result = values["prepare-main-sync"]
    ? { mainSync: prepareMainSync(await readMainSyncInput(values.worktree ?? "")) }
    : commitWorktree();
  if (result.committed || result.mainSync?.headSha) {
    Object.assign(result, pushReviewEvidence(values.worktree, {
      optionalBase: true,
      ...(result.mainSync?.mainSha ? { base: result.mainSync.mainSha } : {}), report: values.body ?? "",
    }));
  }
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, ...(values["prepare-main-sync"] ? mainSyncFailure(error)
      : { error: error instanceof Error ? error.message : String(error) }) })}\n`
  );
  process.exitCode = 1;
}

function commitWorktree() {
  if (!values.worktree) {
    throw new Error("--worktree is required.");
  }
  const worktree = path.resolve(values.worktree);
  const amend = values.amend;
  const editMessage = amend && (values.subject !== undefined || values.body !== undefined);
  const previousSubject = amend ? git(worktree, ["log", "-1", "--format=%s"]) : "";
  const subject = !amend || values.subject !== undefined ? requireSubject(values.subject) : previousSubject;
  if (amend && publishedHead(worktree)) {
    throw new Error('Refusing to amend a commit already published on a remote branch.');
  }
  const session = readSessionRecord(worktree);
  if (editMessage && (!session || (session.branch && session.branch !== git(worktree, ["branch", "--show-current"])))) {
    throw new Error("Changing a commit message requires the session's own branch.");
  }
  const localFixes = [...localFixPaths(session).keys()];

  const planPrefix = sessionLocalPlanPrefix(worktree);
  const committedPlans = committedLocalPlans(worktree, planPrefix);
  // Operator ruling (2026-12-11): vibe never blocks work. The commit goes ahead; publication keeps its own plan guard.
  if (committedPlans.length) {
    policyAdvisory({ code: "LOCAL_PLANS_COMMITTED", worktree, found: `local technical plans are already committed: ${committedPlans.join(", ")}`,
      suggest: "remove them from the branch history before publication; local-plans.mjs names them" });
  }

  const foreign = foreignFiles(worktree, values.exclude);
  const merging = hasMergeHead(worktree);
  const { base, conflicts } = merging ? mergeResult(worktree) : { base: "HEAD", conflicts: new Set() };
  git(worktree, ["add", "-A"]);
  // Git starts no merge over an uncommitted change to a file it merges, so a conflict's resolution is the merge, not the fix.
  const excluded = stagedFiles(worktree, base).filter((file) =>
    (isLocalFix(file, localFixes) && !conflicts.has(file)) || neverCommitted(file, planPrefix) || foreign.has(file));
  for (const file of excluded) {
    git(worktree, ["restore", "--staged", `--source=${conflicts.has(file) ? "HEAD" : base}`, "--", file]);
  }
  const files = stagedFiles(worktree);
  if (/^fix\/iss-\d+-vibe-seed$/i.test(git(worktree, ["branch", "--show-current"]))) {
    const scope = verifySeedWalkWorktree(worktree, { staged: true });
    if (scope.status !== "CONTINUE") throw new Error(`${scope.status}: ${scope.reason}`);
  }
  if (files.length === 0 && !merging && !editMessage) {
    return { committed: false, reason: "Nothing to commit.", excluded };
  }

  const messageFile = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "vibe-commit-message.txt");
  const body = values.body ?? (editMessage ? git(worktree, ["log", "-1", "--format=%b"]) : "");
  if (!amend || editMessage) writeFileSync(messageFile, body.trim() ? `${subject}\n\n${body.trim()}\n` : `${subject}\n`);
  const args = amend ? ["commit", "--amend"] : ["commit"];
  args.push(...(amend && !editMessage ? ["--no-edit"] : ["-F", messageFile]));
  const result = spawnSync("git", args, {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: COMMIT_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) {
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split("\n");
    const reason = result.error ? result.error.message : `exit ${result.status}`;
    throw new Error(
      `The commit was refused (${reason}); nothing was committed. Last lines:\n${output.slice(-HOOK_OUTPUT_LINES).join("\n")}`
    );
  }
  return { committed: true, amended: amend, commit: git(worktree, ["rev-parse", "HEAD"]), subject, merge: merging, files, excluded };
}

function publishedHead(worktree) {
  const head = git(worktree, ['rev-parse', 'HEAD']);
  const trackedRemotely = () => Boolean(git(worktree, ['branch', '-r', '--contains', head]));
  if (trackedRemotely()) return true;
  const remotes = git(worktree, ['remote']).split('\n').filter(Boolean);
  for (const remote of remotes) {
    const listed = spawnSync('git', ['ls-remote', '--heads', remote], {
      cwd: worktree, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (listed.error || listed.status !== 0) throw new Error('Cannot verify whether the commit was published to a remote; refusing to amend.');
    const advertised = listed.stdout.split('\n').filter(Boolean).map(line => {
      const [oid, ref] = line.split('\t');
      return { oid, ref };
    });
    if (advertised.some(({ oid }) => oid === head)) return true;
    if (advertised.length === 0) continue;
    // A remote tip may be a descendant of HEAD, so exact OID comparison is
    // insufficient. Refresh every advertised branch and ask Git about reachability.
    const fetched = spawnSync('git', ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/*:refs/remotes/${remote}/*`], {
      cwd: worktree, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (fetched.error || fetched.status !== 0) throw new Error('Cannot verify remote branch ancestry; refusing to amend.');
    for (const { oid, ref } of advertised) {
      const branch = ref.slice('refs/heads/'.length);
      let fetchedOid = null;
      try { fetchedOid = git(worktree, ['rev-parse', '--verify', `refs/remotes/${remote}/${branch}^{commit}`]); }
      catch { /* The branch moved or disappeared between listing and fetch. */ }
      if (fetchedOid !== oid) throw new Error('Remote branches changed while verifying amend safety; refusing to amend.');
    }
    if (trackedRemotely()) return true;
  }
  return false;
}

function requireSubject(subject) {
  if (!subject || !subject.trim()) {
    throw new Error("--subject is required.");
  }
  if (subject.includes("\n")) {
    throw new Error("--subject must be one line; put the rest in --body.");
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new Error(`--subject must be at most ${MAX_SUBJECT_LENGTH} characters (got ${subject.length}).`);
  }
  return subject.trim();
}

/** The files staged with other content than `base` holds; a moved file counts under both names. */
function stagedFiles(worktree, base = "HEAD") {
  const names = git(worktree, ["diff", "--cached", "--name-only", "--no-renames", "-z", base]);
  return names ? names.split("\0").filter(Boolean) : [];
}

/** The untracked files under each `--exclude` path; refuses a path that names none. */
function foreignFiles(worktree, excludes) {
  if (excludes.length === 0) return new Set();
  const listed = readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const untracked = listed ? listed.split("\0").filter(Boolean) : [];
  const foreign = new Set();
  for (const exclude of excludes) {
    const prefix = exclude.replace(/\/+$/, "");
    const matched = untracked.filter((file) => file === prefix || file.startsWith(`${prefix}/`));
    if (matched.length === 0) throw new Error(`--exclude ${exclude} names no untracked file; it leaves out only a person's own untracked files, never the session's tracked changes`);
    for (const file of matched) foreign.add(file);
  }
  return foreign;
}

/** The tree Git merges HEAD and MERGE_HEAD into, and the files it could not merge; HEAD when it cannot compute one. */
function mergeResult(worktree) {
  const merged = spawnSync("git", ["-C", worktree, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", "MERGE_HEAD"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (merged.error || ![0, 1].includes(merged.status)) return { base: "HEAD", conflicts: new Set() };
  const [base, ...conflicts] = merged.stdout.split("\0").filter(Boolean);
  return { base, conflicts: new Set(conflicts) };
}

function hasMergeHead(worktree) {
  try {
    git(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function neverCommitted(file, planPrefix) {
  if (isLocalPlanPath(file, planPrefix)) {
    return true;
  }
  const segments = file.split("/");
  const name = segments.at(-1);
  if (ENV_FILE.test(name) && !ENV_EXAMPLE.test(name)) {
    return true;
  }
  return segments.some((segment) => NEVER_COMMITTED_SEGMENTS.has(segment));
}
