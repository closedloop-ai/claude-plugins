// Every check that can refuse a writer's branch at the fleet push-check, the handoff gate or PR create, keyed by the
// function its gate calls or the refusal prefix push-check prints (refusing-checks.test.mjs enumerates both from the gate
// sources and fails on one missing here). A check with `replay` is run in Node Tests against a branch shaped like real
// long-lived work (long-lived-branch-fixture.mjs) and must refuse nothing that branch already had accepted; with
// refusing-check-replay.mjs it runs against real worktrees, and a pull request changing one of its `files` needs that
// run's receipt (pr-create-guard.mjs). Operator rulings, 2026-12-02 about 9:10 and 9:15 PM CST: a push guard that
// refused 551 tests on its first real branch "should have been caught before a PR was even raised"; "use
// prevent-recurrence so that we really fix that from ever happening again".
//
// UNREPLAYED holds the checks that predate this registry and have no replay yet. It only shrinks: give an entry a
// replay and move it to REFUSING_CHECKS, never add one.

import { incidentPublicationProblem } from "../../../skills/fleet-orchestrator/scripts/incident.mjs";
import { databasePublicationProblems } from "./database-publication.mjs";
import { e2eGateProblems } from "./e2e-gate-check.mjs";
import { prCiLaneStatus } from "./full-ci-check.mjs";
import { proofGateProblems, pushReadyProofProblems } from "./proof-receipts.mjs";
import { refusalReplayProblem } from "./refusing-check-replay.mjs";

const HANDOFF = "plugins/vibe/lib/handoff/scripts";
const LANE_SCRIPTS = "plugins/vibe/skills/vibe/scripts";
const HOST_SCRIPTS = "plugins/vibe/lib/vibe/scripts";
const PR_CREATE = "plugins/vibe/hooks/pr-create-guard.mjs";
const FETCHED_DEFAULT = `${HOST_SCRIPTS}/fetched-default.mjs`;
const PROOF_FILES = [`${HANDOFF}/proof-receipts.mjs`, `${HANDOFF}/proof-scope.mjs`, `${HANDOFF}/proof-parsers.mjs`, FETCHED_DEFAULT];
const LANE_RECORDERS = [`${LANE_SCRIPTS}/pre-pr-lanes.mjs`, `${LANE_SCRIPTS}/lane-record-store.mjs`,
  `${LANE_SCRIPTS}/lane-run-witness.mjs`, `${LANE_SCRIPTS}/lane-witness-check.mjs`, `${HANDOFF}/lane-execution-evidence.mjs`];
const NATIVE_LANES = `${HANDOFF}/native-lane-evidence.mjs`;
const E2E_FILES = [`${HANDOFF}/e2e-gate-check.mjs`, `${LANE_SCRIPTS}/e2e-requirement.mjs`, NATIVE_LANES, ...LANE_RECORDERS];

// These receipts gate a new PR. Replay accepted work as an in-flight update, for which findings are advisory.
const alreadyAccepted = (head, pushed = [], passed = []) => pushed.includes(head) || passed.includes(head);

/**
 * Each replayed check: the source files that define it and `replay(input)`, its refusals for a branch at `head`, given
 * `{ worktree, base, head, pushed, passed, bodyText, binding }` (pushed and passed are the heads the branch already had
 * accepted). `via` names the entry a push-check prefix or a wrapper reports through.
 */
export const REFUSING_CHECKS = Object.freeze({
  proofGateProblems: { files: PROOF_FILES, gates: ["PR create"],
    replay: ({ worktree, base, head, passed, bodyText }) => proofGateProblems(worktree, { base, head, bodyText, ticketText: "", accepted: { passed } }) },
  pushReadyProofProblems: { files: [...PROOF_FILES, "plugins/vibe/skills/fleet-orchestrator/scripts/push-proof.mjs"], gates: ["push-check"],
    replay: ({ worktree, base, head, pushed }) => pushReadyProofProblems(worktree, { base, head, pushed }) },
  e2eGateProblems: { files: E2E_FILES, gates: ["PR create"],
    replay: ({ worktree, base, head, pushed, passed, bodyText, binding }) => alreadyAccepted(head, pushed, passed)
      ? [] : e2eGateProblems(worktree, { base, head, bodyText, binding }) },
  prReadinessProblem: { files: [`${HANDOFF}/full-ci-check.mjs`, FETCHED_DEFAULT, `${HOST_SCRIPTS}/bitbucket-ci.mjs`, `${HOST_SCRIPTS}/bitbucket-host.mjs`,
    `${HOST_SCRIPTS}/code-host.mjs`, `${HOST_SCRIPTS}/code-host-remote.mjs`, NATIVE_LANES, ...LANE_RECORDERS, PR_CREATE,
    `${LANE_SCRIPTS}/session-questions.mjs`, "plugins/vibe/hooks/skill-transcript.mjs"], gates: ["PR create"],
    replay: ({ worktree, head, pushed, passed, bodyText, binding }) => {
      if (alreadyAccepted(head, pushed, passed)) return [];
      const { problem, missing } = prCiLaneStatus(worktree, head, { bodyText, binding });
      if (problem) return [problem];
      return missing.length ? [`CI decision required. Missing witnessed checks: ${missing.map(({ name }) => name).join(", ")}`] : [];
    } },
  refusalReplayProblem: { files: [`${HANDOFF}/refusing-check-replay.mjs`, `${HANDOFF}/refusing-checks.mjs`], gates: ["PR create"],
    replay: ({ worktree, base, head, bodyText, binding }) => [refusalReplayProblem(worktree, { base, head, bodyText, binding })].filter(Boolean) },
  databasePublicationProblems: { files: ["database-change-gate.mjs", "database-publication.mjs", "operator-reply.mjs"]
      .map(file => `${HANDOFF}/${file}`), gates: ["handoff", "push-check"],
    replay: ({ worktree, base, head, pushed, passed, bodyText, binding }) => alreadyAccepted(head, pushed, passed)
      ? [] : databasePublicationProblems({ worktree, base, head, bodyText, binding }).problems },
  databaseFindingProblems: { via: "databasePublicationProblems" },
  incidentPublicationProblem: { files: ["incident.mjs", "incident-preflight.mjs"]
      .map(file => `plugins/vibe/skills/fleet-orchestrator/scripts/${file}`), gates: ["PR create"],
    replay: ({ worktree, head, pushed, passed }) => alreadyAccepted(head, pushed, passed)
      ? [] : [incidentPublicationProblem(worktree, head, null)].filter(Boolean),
  },
  "DATABASE-EVIDENCE": { via: "databasePublicationProblems" },
  "PROOF-MISSING": { via: "pushReadyProofProblems" },
  "E2E-NOT-RUN": { via: "e2eGateProblems" },
  "CI-NOT-RUN": { via: "prReadinessProblem" },
});

/** Refusing checks that predate the registry and have no replay (shrink-only). */
export const UNREPLAYED = Object.freeze([
  "bodyCommandProblems", "checkedMergeProblem", "cloudPrProblem", "decisionTableProblems", "deliveryPlacementProblem",
  "handoffGateProblem", "inventoryGateProblem", "memberNameProblems", "mergeabilityProblem", "pathCitationProblem",
  "placementLineProblem", "prVisualQaProblem", "reviewFindingProblems", "reviewReceiptProblems", "visualQaFindingsProblems",
  "HANDOFF-MISSING", "HANDOFF-UNVERIFIED", "NO-HEAD", "NOT-READY", "PR-HELD-NOT-DRAFT", "PR-HOLD-UNKNOWN", "PROOF-UNCHECKED",
  "PUSH-READY-UNKNOWN", "UNIT-UNREVIEWED", "UNREADY-COMMIT", "VISUAL-QA-MISSING",
]);

/**
 * The gate sources whose refusal producers the registry must cover. board.mjs runs many board actions besides
 * push-check, so only its push-check refusal prefixes count there; every push-check refusal prints one.
 */
export const GATE_SOURCES = Object.freeze([
  { path: "plugins/vibe/skills/handoff/scripts/handoff-gate.mjs" }, { path: `${HANDOFF}/handoff-gate-check.mjs` },
  { path: "plugins/vibe/skills/fleet-orchestrator/scripts/push-proof.mjs" }, { path: "plugins/vibe/hooks/pr-create-guard.mjs" },
  { path: "plugins/vibe/skills/fleet-orchestrator/scripts/board.mjs", prefixesOnly: true },
  { path: "plugins/vibe/skills/fleet-orchestrator/scripts/board-release.mjs", prefixesOnly: true },
]);

const PRODUCER = /\b([a-z][A-Za-z0-9]*Problems?)\(/g;
const PUSH_CHECK_PREFIX = /`([A-Z0-9]+(?:-[A-Z0-9]+)+) \$\{name\}/g;

/** The refusal producers a gate source calls or prints: `*Problem(s)(` calls and push-check's `PREFIX ${name}` lines. */
export function refusalProducers(source, { prefixesOnly = false } = {}) {
  return new Set([...(prefixesOnly ? [] : source.matchAll(PRODUCER)), ...source.matchAll(PUSH_CHECK_PREFIX)].map((match) => match[1]));
}

/** The replayed checks whose files a change touches. */
export function replayedChecksTouched(paths) {
  const changed = new Set(paths);
  return Object.entries(REFUSING_CHECKS).filter(([, entry]) => entry.replay && entry.files.some((file) => changed.has(file))).map(([name]) => name);
}
