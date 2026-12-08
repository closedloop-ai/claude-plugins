type GitRead = (...args: string[]) => string | null;

export const FALLBACK_BRANCH: string;
export function defaultBranchName(git: GitRead): string;
export function comparisonRef(git: GitRead): string;
export function fetchedDefaultBranch(git: GitRead): { ref: string; oid: string } | null;
