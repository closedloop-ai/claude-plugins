export const CreationKind: Readonly<{
  Proof: "proof";
  QaMain: "qa-main";
  LaneRun: "lane-run";
  Takeover: "takeover";
  Scratch: "scratch";
  Writer: "writer";
}>;

export interface CreatedWorktree {
  worktree: string;
  repo: string;
  kind: string;
  ticket: string | null;
  pr: { repo: string; number: number } | null;
  createdAt: string;
}

export function parsePrRef(value: string | null | undefined): { repo: string; number: number };
export function recordCreatedWorktree(
  created: { worktree: string; repo: string; kind: string; ticket?: string | null; pr?: string | null },
  options?: { home?: string },
): CreatedWorktree;
export function noteCreatedWorktree(
  created: { worktree: string; repo: string; kind: string; ticket?: string | null },
  options?: { home?: string },
): CreatedWorktree | null;
export function createdWorktrees(options?: { home?: string }): Map<string, CreatedWorktree & { file: string }>;
