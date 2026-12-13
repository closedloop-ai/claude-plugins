export const POLICY_ADVISORIES_FILE: string;

export function policyAdvisory(input: { code: string; found: string; suggest: string; worktree?: string; directory?: string },
  options?: { emit?: (line: string) => void; now?: () => number }): { code: string; found: string; suggest: string; at: number };
