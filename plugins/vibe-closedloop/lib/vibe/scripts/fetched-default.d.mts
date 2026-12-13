type GitRead = (...args: string[]) => string | null;

export const FALLBACK_BRANCH: string;
type TrackingOptions = { useConfigured?: boolean; queryOrigin?: false };
export function defaultBranchName(git: GitRead, options?: TrackingOptions): string;
export function defaultBranchName(git: GitRead, options: { useConfigured?: boolean; queryOrigin: true }): string | null;
export function comparisonRef(git: GitRead, options?: TrackingOptions): string;
export function fetchedDefaultBranch(git: GitRead, options?: TrackingOptions): { ref: string; oid: string } | null;
