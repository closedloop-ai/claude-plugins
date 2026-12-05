/** Resolve the repository's fetched default tracking branch, with origin/main for checkouts without origin/HEAD. */
export function fetchedDefaultBranch(git) {
  let ref;
  try { ref = git("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD").trim(); }
  catch { ref = "refs/remotes/origin/main"; }
  if (!ref.startsWith("refs/remotes/origin/")) return null;
  try {
    return { ref, oid: git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim() };
  } catch { return null; }
}
