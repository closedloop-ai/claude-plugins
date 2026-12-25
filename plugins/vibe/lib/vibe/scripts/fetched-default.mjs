import { readFileSync } from "node:fs";
import path from "node:path";

const TRACKING = "refs/remotes/origin/";
export const FALLBACK_BRANCH = "main";
/** What to do about a base branch origin does not have; a merged base is usually deleted. */
export const GONE_BASE = "push it first, or if it was merged, set the session's base with vibe-sessions.mjs touch --worktree <wt> --base <branch>";

/** Select the session's own base, then the configured branch, then the tracked default. Replay can query origin when no tracking ref exists. */
export function defaultBranchName(git, { useConfigured = true, queryOrigin = false } = {}) {
  const chosen = useConfigured ? chosenBase(git) : "";
  if (chosen) return chosen;
  const symbolic = optionalGit(git, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  if (symbolic.startsWith(TRACKING) && symbolic.length > TRACKING.length) return symbolic.slice(TRACKING.length);
  if (!queryOrigin) return FALLBACK_BRANCH;
  const remote = optionalGit(git, "ls-remote", "--symref", "origin", "HEAD");
  return /^ref: refs\/heads\/([^\s]+)\tHEAD$/m.exec(remote)?.[1] ?? null;
}

/** The base someone chose: the session's own, else git config `vibe.baseRef`, else "". */
export function chosenBase(git) {
  return sessionBase(git) || branchName(optionalGit(git, "config", "--get", "vibe.baseRef"));
}

/** A branch's plain name, from its name or its local or origin ref. */
export function branchName(ref) {
  return ref.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
}

/** The base this worktree's session recorded (`vibe-sessions.mjs new --base`), until origin's branch is gone. */
function sessionBase(git) {
  let base;
  try { base = JSON.parse(readFileSync(path.join(git("rev-parse", "--absolute-git-dir").trim(), "vibe-session.json"), "utf8")).baseBranch; }
  catch { return ""; } // No session here, or one with no base of its own.
  return typeof base === "string" && optionalGit(git, "rev-parse", "--verify", "--quiet", "--end-of-options", `${TRACKING}${base}^{commit}`) ? base : "";
}

/** Return the comparison branch's full remote-tracking ref, without requiring it to be fetched. */
export function comparisonRef(git, { useConfigured } = {}) {
  return TRACKING + defaultBranchName(git, { useConfigured });
}

/** Resolve the exact fetched commit for the configured or default branch. */
export function fetchedDefaultBranch(git, options) {
  const ref = comparisonRef(git, options);
  const oid = optionalGit(git, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  return oid ? { ref, oid } : null;
}

function optionalGit(git, ...args) {
  try { return git(...args)?.trim() ?? ""; }
  catch { return ""; }
}
