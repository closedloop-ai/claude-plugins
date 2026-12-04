import { bitbucketHost } from "./bitbucket-host.mjs";
import { githubHost } from "./github-host.mjs";
import { checkoutCodeHost, checkoutOrigin, isBitbucketRemote, parseGitRemote } from "./code-host-remote.mjs";

export { checkoutCodeHost, checkoutOrigin, isBitbucketRemote, parseGitRemote, parsePullRequestUrl } from "./code-host-remote.mjs";

/**
 * Delivery commands share the checkout's host identity. Adapters normalize PR facts, thread
 * identities and CI results while retaining the provider's merge and authentication behavior.
 */
export function codeHost({ worktree = process.cwd(), remote, runGh, deadline } = {}) {
  const target = remote === undefined ? checkoutCodeHost(worktree) : parseGitRemote(remote);
  const options = { ...target, worktree, runGh, deadline };
  const adapter = target.kind === "github" ? githubHost(options) : bitbucketHost(options);
  return { ...target, ...adapter };
}

/** Return an adapter only for a Bitbucket Cloud origin. */
export function checkoutBitbucket(worktree = process.cwd(), { deadline } = {}) {
  const remote = checkoutOrigin(worktree);
  return isBitbucketRemote(remote) ? codeHost({ worktree, remote, deadline }) : null;
}
