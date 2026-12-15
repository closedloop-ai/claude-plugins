// Whether a PR title or body names a ticket: the slug as a whole word, so
// `ABC-12` is not named by `ABC-123`. Shared by handoff-gate.mjs (a session's
// member tickets) and fleet-orchestrator's ticket-units.mjs pr-check.

/** The slugs `text` does not name. */
export function missingTicketNames(text, slugs) {
  return slugs.filter((slug) => !new RegExp(`(^|[^A-Za-z0-9-])${slug}(?![0-9])`).test(text ?? ""));
}

/** Every recorded member ticket the PR body leaves unnamed; the title is required only so the gate can bind it. */
export function memberNameProblems(memberTickets, title, bodyText) {
  if (memberTickets.length === 0) return [];
  if (typeof title !== "string") return [`the session delivers member tickets ${memberTickets.join(", ")}; pass --title so the gate checks the PR names them`];
  return missingTicketNames(bodyText, memberTickets).map((slug) => `the PR body does not name member ticket ${slug}`);
}
