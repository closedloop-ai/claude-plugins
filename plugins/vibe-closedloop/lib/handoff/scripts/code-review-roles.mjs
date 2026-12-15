import { DATABASE_REVIEW_ROLE } from "./database-change-gate.mjs";

export const REVIEW_ROLES = Object.freeze([
  "vibe-guardrails-reviewer", "vibe-adversarial-reviewer", "vibe-storybook-decomposer", "vibe-verify-worker",
]);

/** Source-review launchers and the helper ledger use the same role list. */
export function isCodeReviewRole(role) {
  return REVIEW_ROLES.includes(role) || role === DATABASE_REVIEW_ROLE || role === "vibe-consolidated-reviewer";
}
