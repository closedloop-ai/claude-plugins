export function claimReviewMember(worktree: string, file: string | undefined, role: string, owner: string, stage?: "launch" | "register", options?: { approval?: string; program?: string }): { file?: string };

/** Reserve a branch pass and return its private receipt location when recorded. */
export function beginReviewPass(input: { worktree: string; base?: string; team?: boolean }): { file?: string };
