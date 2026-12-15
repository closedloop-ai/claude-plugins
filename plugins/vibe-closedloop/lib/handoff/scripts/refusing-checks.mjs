// Registry of handoff checks and replays against long-lived work. The test enumerates the handoff
// sources so a removed check leaves the registry and new checks include replay coverage.
import { e2eGateProblems } from "./e2e-gate-check.mjs";
import { proofGateProblems } from "./proof-receipts.mjs";

const HANDOFF = "plugins/vibe/lib/handoff/scripts";

// Replay accepted work as an in-flight update, for which missing run evidence is advisory.
const alreadyAccepted = (head, pushed = [], passed = []) => pushed.includes(head) || passed.includes(head);

/**
 * Each replay reads evidence for a specific branch head.
 */
export const REFUSING_CHECKS = Object.freeze({
  proofGateProblems: {
    replay: ({ worktree, base, head, passed, bodyText }) => proofGateProblems(worktree, { base, head, bodyText, ticketText: "", accepted: { passed } }) },
  e2eGateProblems: {
    replay: ({ worktree, base, head, pushed, passed, bodyText, binding }) => alreadyAccepted(head, pushed, passed)
      ? [] : e2eGateProblems(worktree, { base, head, bodyText, binding }) },
});

/** Handoff checks that predate the registry and have no replay (shrink-only). */
export const UNREPLAYED = Object.freeze([
  "checkedMergeProblem", "decisionTableProblems", "handoffGateProblem", "inventoryGateProblem", "memberNameProblems",
  "mergeabilityProblem", "pathCitationProblem", "placementLineProblem", "reviewFindingProblems", "reviewReceiptProblems",
]);

/** Sources whose handoff checks are represented in the registry. */
export const GATE_SOURCES = Object.freeze([
  "plugins/vibe/skills/handoff/scripts/handoff-gate.mjs", `${HANDOFF}/handoff-gate-check.mjs`,
]);

const PRODUCER = /\b([a-z][A-Za-z0-9]*Problems?)\(/g;

/** The handoff checks a source calls through `*Problem` or `*Problems` functions. */
export function refusalProducers(source) {
  return new Set([...source.matchAll(PRODUCER)].map((match) => match[1]));
}
