const TRACKING = "refs/remotes/origin/";
export const FALLBACK_BRANCH = "main";

/** Select the configured comparison branch when permitted, then the remote default and historical fallback. */
export function defaultBranchName(git, { useConfigured = true } = {}) {
  const configured = useConfigured ? optionalGit(git, "config", "--get", "vibe.baseRef") : "";
  if (configured) return configured.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
  const symbolic = optionalGit(git, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  return symbolic.startsWith(TRACKING) ? symbolic.slice(TRACKING.length) : FALLBACK_BRANCH;
}

/** Return the comparison branch's full remote-tracking ref, without requiring it to be fetched. */
export function comparisonRef(git, options) {
  return TRACKING + defaultBranchName(git, options);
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
