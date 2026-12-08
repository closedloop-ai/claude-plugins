// The one default-branch resolver for vibe and fleet scripts: the branch a session starts from, merges and opens its
// pull request against. In order: git config `vibe.baseRef` when the checkout sets it, else the branch the remote's
// `origin/HEAD` names, else `main` as the last fallback. A repository whose default branch is `master` therefore
// reaches `master` everywhere this is used, and `vibe.baseRef` still overrides it.
//
// The pull request guard's own lookup (hooks/pr-create-guard.mjs defaultBranchCommit) moved here so there is one copy.

import { execFileSync } from "node:child_process";

/** The last fallback when neither `vibe.baseRef` nor `origin/HEAD` names a branch. */
export const FALLBACK_DEFAULT_BRANCH = "main";
const REMOTE_PREFIX = "refs/remotes/origin/";

function gitOutput(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

/** The default branch's name for the checkout at `cwd`: `vibe.baseRef`, else `origin/HEAD`'s branch, else `main`. */
export function defaultBranch(cwd) {
  const configured = gitOutput(cwd, ["config", "--get", "vibe.baseRef"]);
  if (configured) return configured;
  const head = gitOutput(cwd, ["symbolic-ref", "--quiet", `${REMOTE_PREFIX}HEAD`]);
  const name = head.startsWith(REMOTE_PREFIX) ? head.slice(REMOTE_PREFIX.length) : "";
  return name && name !== "HEAD" ? name : FALLBACK_DEFAULT_BRANCH;
}

/** The remote-tracking ref of the default branch, such as `refs/remotes/origin/master`. */
export function defaultBranchRef(cwd) {
  return `${REMOTE_PREFIX}${defaultBranch(cwd)}`;
}

/** The fetched default branch's commit, or null when the checkout has not fetched it. */
export function defaultBranchCommit(cwd) {
  return gitOutput(cwd, ["rev-parse", "--verify", "--quiet", `${defaultBranchRef(cwd)}^{commit}`]) || null;
}
