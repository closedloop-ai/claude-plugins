import { runManagedReviewer } from "./codex-review-runtime.mjs";

type ReviewInput = Parameters<typeof runManagedReviewer>[0] & { target?: string };
type ReviewStatus = { status: "started" | "running" | "unknown" | "completed" | "failed" };
export function launchDetachedReview(input: ReviewInput, entry: string): Promise<ReviewStatus>;
export function detachedReviewStatus(orchDir: string, directory: string): ReviewStatus;
export function runDetachedReview(directory: string, run: (input: ReviewInput, directory: string) =>
  ReturnType<typeof runManagedReviewer>): Promise<ReviewStatus>;
