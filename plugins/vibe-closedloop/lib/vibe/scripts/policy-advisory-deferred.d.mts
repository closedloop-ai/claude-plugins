/** Raises a policy advisory: a stderr warning plus one record in the program or worktree advisory log. */
export function deferredPolicyAdvisory(advisory: { code: string; found: string; suggest: string; worktree?: string; directory?: string }): unknown;
