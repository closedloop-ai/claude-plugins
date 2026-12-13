/** Report and persist one advisory for the owning worktree or fleet program. */
export function policyAdvisory(advisory: {
  code: string;
  found: string;
  suggest: string;
  worktree?: string;
  directory?: string;
}, options?: { emit?: (message: string) => void; now?: () => number }): {
  code: string; found: string; suggest: string; at: number;
};

export const POLICY_ADVISORIES_FILE: string;
