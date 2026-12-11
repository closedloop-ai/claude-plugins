// Registry of handoff checks and replays against long-lived work. The test enumerates the handoff
// sources so a removed check leaves the registry and new checks include replay coverage.
import { readFileSync } from "node:fs";
import { gatePath, readReviewReceipts } from "./handoff-gate-check.mjs";
import { publicationReviewProblems } from "./review-receipts.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { e2eGateProblems } from "./e2e-gate-check.mjs";
import { proofGateProblems } from "./proof-receipts.mjs";

const HANDOFF = "plugins/vibe/lib/handoff/scripts";
const LANE_SCRIPTS = "plugins/vibe/skills/vibe/scripts";
const HOST_SCRIPTS = "plugins/vibe/lib/vibe/scripts";
const FETCHED_DEFAULT = `${HOST_SCRIPTS}/fetched-default.mjs`;
const PROOF_FILES = [`${HANDOFF}/proof-receipts.mjs`, `${HANDOFF}/proof-scope.mjs`, `${HANDOFF}/proof-parsers.mjs`, FETCHED_DEFAULT];
const LANE_RECORDERS = [`${LANE_SCRIPTS}/pre-pr-lanes.mjs`, `${LANE_SCRIPTS}/lane-record-store.mjs`,
  `${LANE_SCRIPTS}/lane-run-witness.mjs`, `${LANE_SCRIPTS}/lane-witness-check.mjs`, `${HANDOFF}/lane-execution-evidence.mjs`];
const NATIVE_LANES = `${HANDOFF}/native-lane-evidence.mjs`;
const E2E_FILES = [`${HANDOFF}/e2e-gate-check.mjs`, `${LANE_SCRIPTS}/e2e-requirement.mjs`, NATIVE_LANES, ...LANE_RECORDERS];

// Replay accepted work as an in-flight update, for which missing run evidence is advisory.
const alreadyAccepted = (head, pushed = [], passed = []) => pushed.includes(head) || passed.includes(head);

/**
 * Each replayed check lists its source files and reads evidence for a specific branch head.
 */
export const REFUSING_CHECKS = Object.freeze({
  proofGateProblems: { files: PROOF_FILES,
    replay: ({ worktree, base, head, passed, bodyText }) => proofGateProblems(worktree, { base, head, bodyText, ticketText: "", accepted: { passed } }) },
  publicationReviewProblems: {
    files: [`${HANDOFF}/code-review-pass.mjs`, `${HANDOFF}/review-receipts.mjs`],
    replay: ({ worktree, base, head, pushed, passed }) => {
      if (alreadyAccepted(head, pushed, passed)) return [];
      try {
        const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
        return publicationReviewProblems(worktree, readReviewReceipts(witness.receipts), committedSourceIdentity(worktree, head), { base });
      } catch { return ["Complete one code review team pass before opening the pull request"]; }
    },
  },
  e2eGateProblems: { files: E2E_FILES,
    replay: ({ worktree, base, head, pushed, passed, bodyText, binding }) => alreadyAccepted(head, pushed, passed)
      ? [] : e2eGateProblems(worktree, { base, head, bodyText, binding }) },
});

/** Handoff checks that predate the registry and have no replay (shrink-only). */
export const UNREPLAYED = Object.freeze([
  "checkedMergeProblem", "decisionTableProblems", "handoffGateProblem", "inventoryGateProblem", "memberNameProblems",
  "mergeabilityProblem", "pathCitationProblem", "placementLineProblem",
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

/** The replayed checks whose files a change touches. */
export function replayedChecksTouched(paths) {
  const changed = new Set(paths);
  return Object.entries(REFUSING_CHECKS).filter(([, entry]) => entry.replay && entry.files.some((file) => changed.has(file))).map(([name]) => name);
}
