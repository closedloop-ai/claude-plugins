/** Tool calls and runtime identities recovered from the owned worker's JSONL trace. */
export function reviewTraceFacts(traceText: string): { toolCalls: string[]; sessionId: string | null; model: string | null };
/** Tool calls made through a graph capability explicitly granted to the worker. */
export function graphCalls(result: { graphToolAliases: string[] }, trace: { toolCalls: string[] }): string[];

/** Warn and record missing graph evidence for a completed review. */
export function reviewGraphAdvisory(input: { role: string; worktree: string; problem?: string; recorded?: boolean }):
  { code: string; found: string; suggest: string; at?: number };

/** Resolve a CLI role or alias to the canonical review agent. */
export function resolveReviewRole(role: string): string;
