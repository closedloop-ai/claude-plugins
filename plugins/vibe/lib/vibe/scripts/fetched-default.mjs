const TRACKING = "refs/remotes/origin/";
export const FALLBACK_BRANCH = "main";

/** Select the configured branch, then the tracked default. Replay can query origin when no tracking ref exists. */
export function defaultBranchName(git, { useConfigured = true, queryOrigin = false } = {}) {
  const configured = useConfigured ? optionalGit(git, "config", "--get", "vibe.baseRef") : "";
  if (configured) return configured.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
  const symbolic = optionalGit(git, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  if (symbolic.startsWith(TRACKING) && symbolic.length > TRACKING.length) return symbolic.slice(TRACKING.length);
  if (!queryOrigin) return FALLBACK_BRANCH;
  const remote = optionalGit(git, "ls-remote", "--symref", "origin", "HEAD");
  return /^ref: refs\/heads\/([^\s]+)\tHEAD$/m.exec(remote)?.[1] ?? null;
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
