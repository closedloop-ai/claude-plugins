export const reviewDoctrine: string;
export function formatReviewContext(ticket: string | string[], readPath: string | string[], rulingPath?: string): string;
interface ReviewBinding { ticket: string; version: number; sha256: string; criteria: string[]; rulings: string[];
  tickets?: { ticket: string; version: number; sha256: string }[] }
export function boundReviewContext(brief: string, worktree: string, orchDir?: string, ticket?: string,
  options?: { ticketless?: boolean }): ReviewBinding | null;
export function reviewQuestions(result: Record<string, unknown>, binding: ReviewBinding): Record<string, unknown>;
