/** Fleet ledger and the unique helper name for one independent review. */
interface ReviewOwner { orchDir: string; helper: string }

/** The canonical definition and input files bound to the read-only thread. */
interface LaunchReview extends ReviewOwner {
  worktree: string;
  role: string;
  agentDefinition?: string;
  pass?: string;
  approval?: string;
  model: string;
  effort?: string;
  capabilities: string;
  brief: string;
}

export function runManagedReviewer(input: LaunchReview, client?: undefined, options?: { directory?: string }): Promise<{ threadId: string; report: string; deliverable: string } | { threadId: string; visualQa: string; report: string }>;
export function acceptManagedReviewer(input: ReviewOwner & { report: string; pass?: string }): Promise<{ threadId: string; receipt: string }>;

export function followUpManagedReviewer(input: { orchDir: string; threadId: string; brief: string; approval?: string; base?: string }): Promise<{
  threadId: string; turnId: string; record: string; answer: string;
}>;

/** Begin an independent QA guide and return its operator-resumable thread and durable state. */
export function launchQaGuide(input: ReviewOwner & {
  worktree: string; writerThread: string; model: string; brief: string;
}): Promise<{ threadId: string; turnId: string; stateFile: string }>;

export function runManagedReviewTeam(input: Omit<LaunchReview, "role" | "agentDefinition" | "pass"> & {
  base: string; approval?: string;
}): Promise<{ pass?: string; head?: string; status: "completed" | "incomplete"; members: ({ role: string; receipt: string } | { role?: string; error: string })[] }>;
