let owner = {};

/** The `uid`, `gid` and `env` of the shared Git reads; empty unless the caller reads another user's checkout. */
export const gitOwner = () => owner;

/**
 * Make every shared Git read in `action` as the user that owns the checkout, so Git has no other owner to refuse. Each
 * child gets the environment as an option: Node 26.11 to 26.13 ignore a replaced `process.env` when they start one.
 */
export function withGitOwner(settings, action) {
  const previous = owner;
  owner = settings;
  try { return action(); } finally { owner = previous; }
}
