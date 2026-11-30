import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acceptCannotReproduce, acceptFeature, classifyWork, proofGateProblems, pushReadyProofProblems, readProofReceipt, recordCannotReproduce, recordCommandRun,
  recordMutationProof, recordQuotedCommand, recordReproduction, refreshProofs, writeMutantInventory,
} from "./proof-receipts.mjs";
import { boundReviewContext } from "./review-context.mjs";
import { reviewBrief } from "./review-context-test-support.mjs";
import { localPlanPaths } from "../../vibe/scripts/session-artifact-paths.mjs";

const TICKET = "## Bug report\nSteps to reproduce: open the Sessions list with two archived sessions; it shows none.\n";
const AUTHORING = { request: "r1-build", grant: "tests-required" };
const ADD_TEST = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './add.mjs';\n\ntest('adds two numbers', () => {\n  assert.equal(add(1, 2), 3);\n});\n";

/** A repository at the buggy parent with the fix and its new test uncommitted, as a writer leaves it. */
function fixture(t, { flagKeys = { surfaces: [] }, summary = "Sessions list shows archived sessions", liveTicket = "ISS-1" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/fix", worktree]);
  writeFileSync(path.join(worktree, "src", "add.mjs"), "export const add = (a, b) => a - b;\n");
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base");
  const parent = git("rev-parse", "HEAD");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ status: "active", ...(liveTicket ? { liveTicket } : {}), summary, ...(flagKeys ? { flagKeys } : {}) }));
  writeFileSync(path.join(worktree, "src", "add.mjs"), "export const add = (a, b) => a + b;\n");
  writeFileSync(path.join(worktree, "src", "add.test.mjs"), ADD_TEST);
  const evidence = (name, text) => { const file = path.join(root, name); writeFileSync(file, text); return file; };
  const commit = () => {
    git("add", ".");
    git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "fix");
    return git("rev-parse", "HEAD");
  };
  return { root, worktree, gitDir, parent, git, evidence, commit };
}

function reproduce(f, overrides = {}) {
  return recordReproduction(f.worktree, {
    parent: f.parent, surface: "Sessions list", data: "seed derived from the reporter's two archived sessions",
    steps: "open the Sessions list with the seed loaded", parentEvidence: f.evidence("parent.txt", "Sessions list: 0 rows\n"),
    fixEvidence: f.evidence("fix.txt", "Sessions list: 2 rows\n"), ...overrides,
  });
}

function proveAddTest(f) {
  return recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "add subtracts", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs", ...AUTHORING });
}

/** The gate as handoff runs it, after the writer records the table's mutant inventory from the log (inventory: false keeps a hand-written table). */
const gate = (f, { inventory = true, ...options } = {}) => {
  if (inventory) writeMutantInventory(f.worktree);
  return proofGateProblems(f.worktree, { base: f.parent, ticketText: TICKET, bodyText: "", ...options });
};

test("AC-10 AC-1 a bug-fix session with no reproduction receipt is refused", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  proveAddTest(f);
  assert.deepEqual(gate(f), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
});

test("AC-10 AC-2 red-then-green on the named surface passes and records parent, fix, surface, data, steps and both runs", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  assert.deepEqual(gate(f), []);
  const { reproduction } = readProofReceipt(f.worktree);
  assert.equal(reproduction.parent, f.parent);
  assert.equal(reproduction.fix.head, f.parent);
  assert.match(reproduction.fix.treeSha256, /^[a-f0-9]{64}$/);
  assert.equal(reproduction.surface, "Sessions list");
  assert.equal(reproduction.data, "seed derived from the reporter's two archived sessions");
  assert.equal(reproduction.steps, "open the Sessions list with the seed loaded");
  assert.match(reproduction.parentRun.evidence.sha256, /^[a-f0-9]{64}$/);
  assert.match(reproduction.fixRun.evidence.sha256, /^[a-f0-9]{64}$/);
});

test("AC-10 AC-2 a reproduction receipt for a different head is refused, and committing the same tree keeps it", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  const head = f.commit();
  assert.deepEqual(gate(f), [], "ROOT committing the recorded tree keeps the receipt");
  assert.deepEqual(gate(f, { head }), [], "push-check reads the committed tree");
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "export const add = (a, b) => b + a;\n");
  assert.ok(gate(f).includes("bug fix: the reproduction receipt covers a different head; reproduce again on this one"));
});

test("AC-1 a reproduction on a surface the report does not name is refused", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f, { surface: "Settings page" });
  proveAddTest(f);
  assert.deepEqual(gate(f), ["bug fix: the reproduction surface \"Settings page\" is not named in the ticket"]);
});

test("AC-1 a feature ticket whose plan classifies the work as a bug fix is refused without a reproduction receipt", (t) => {
  const f = fixture(t, { summary: "Archived filter on the Sessions list" });
  const ticketText = "## Feature\nAdd an archived filter to the Sessions list.\n";
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText }), [], "a feature ticket and summary with no plan classification need no reproduction");
  const { plans } = localPlanPaths(f.worktree);
  mkdirSync(plans, { recursive: true });
  writeFileSync(path.join(plans, "wt.md"), "# Implementation Plan: archived filter\n\n## Summary\n\n- **Kind:** bug fix\n");
  assert.deepEqual(gate(f, { ticketText }), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
  reproduce(f);
  assert.deepEqual(gate(f, { ticketText }), []);
});

test("AC-1 the plan line the writer instructions name classifies the work, and its feature form does not", (t) => {
  const instructions = readFileSync(fileURLToPath(new URL("../../../agents/vibe-change-worker.md", import.meta.url)), "utf8");
  const named = /`classify` the work as the ticket or plan does and record it in the plan as `(Kind: bug fix)` or `(Kind: feature)`/.exec(instructions.replace(/\s+/g, " "));
  assert.ok(named, "vibe-change-worker.md names the plan's kind line in its classify sentence");
  const f = fixture(t, { summary: "Archived filter on the Sessions list" });
  const ticketText = "## Feature\nAdd an archived filter to the Sessions list.\n";
  proveAddTest(f);
  const { plans } = localPlanPaths(f.worktree);
  mkdirSync(plans, { recursive: true });
  writeFileSync(path.join(plans, "wt.md"), `# Implementation Plan: archived filter\n\n## Summary\n\n- ${named[2]}\n`);
  assert.deepEqual(gate(f, { ticketText }), [], "the feature line does not classify the work as a bug fix");
  writeFileSync(path.join(plans, "wt.md"), `# Implementation Plan: archived filter\n\n## Summary\n\n- ${named[1]}\n`);
  assert.deepEqual(gate(f, { ticketText }), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
});

test("AC-10 AC-4 a surface named like a lane is reproduced on, at record time and at the gate; a test-file surface is still refused", (t) => {
  for (const surface of ["GitHub integration settings", "the status mutation toast", "e2e status page"]) {
    const f = fixture(t);
    classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
    reproduce(f, { surface });
    proveAddTest(f);
    assert.deepEqual(gate(f, { ticketText: `## Bug report\nSteps to reproduce: open ${surface}; it shows none.\n` }), [], surface);
  }
  const f = fixture(t);
  assert.throws(() => reproduce(f, { surface: "src/add.test.mjs" }), /test lane result is never a reproduction/);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  editReceipt(f, (receipt) => { receipt.reproduction.surface = "src/add.test.mjs"; });
  assert.ok(gate(f, { ticketText: `${TICKET}Seen in src/add.test.mjs.\n` }).some((problem) => problem.startsWith("bug fix: a test lane result is never a reproduction (src/add.test.mjs)")));
});

test("AC-4 a unit, integration, mutation or e2e lane run is never a reproduction", (t) => {
  const f = fixture(t);
  const lanes = ["pnpm vitest run src/add.test.ts", "node --test src/add.test.mjs", "pnpm test:e2e", "uv run pytest tools", "npx playwright test",
    "dagger call api-integration-tests", "pnpm test:integration", "dagger call e-2-e", "npx stryker run"];
  for (const command of lanes) {
    assert.throws(() => reproduce(f, { parentCommand: command, fixCommand: command }), /test lane result is never a reproduction/, command);
  }
  assert.throws(() => reproduce(f, { surface: "src/add.test.mjs" }), /test lane result is never a reproduction/);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  for (const command of ["dagger call api-integration-tests", "dagger call e-2-e"]) {
    editReceipt(f, (receipt) => { receipt.reproduction.fixRun.command = command; });
    assert.ok(gate(f).some((problem) => problem.startsWith(`bug fix: a test lane result is never a reproduction (${command})`)), command);
  }
});

test("AC-10 AC-3 AC-7 a cannot-reproduce reason passes only with an acceptance citing a rulings line that names the ticket", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  proveAddTest(f);
  assert.throws(() => recordCannotReproduce(f.worktree, { missing: "time", reason: "no time" }), /missing must be data, service or platform/);
  recordCannotReproduce(f.worktree, { missing: "platform", reason: "the report is from Windows Desktop; no Windows host here" });
  assert.deepEqual(gate(f), ["bug fix: the cannot-reproduce reason (platform) has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept)"]);
  const rulings = f.evidence("rulings.md", "# rulings\n- Decision: ISS-1 accepted\n- Ruling (operator, chat 2026-11-25): ISS-2 is out of scope.\n"
    + "- Ruling (operator, chat 2026-11-25): ISS-1 cannot be reproduced here; accept the Windows reason.\n- Ruling (writer): ISS-1 accepted.\n");
  const accept = (ruling, by = "operator") => acceptCannotReproduce(f.worktree, { by, source: "the operator in the session, 2026-11-25", ruling });
  assert.throws(() => accept(`${rulings}:4`, "writer"), /not from the operator or the fleet orchestrator/);
  assert.throws(() => accept(undefined), /--ruling must be <absolute rulings file>:<line>/, "a self-written acceptance with no rulings citation is refused");
  assert.throws(() => accept(`${rulings}:2`), /is not a `- Ruling \(<who>\): <decision>` line/);
  assert.throws(() => accept(`${rulings}:5`), /is not a `- Ruling \(<who>\): <decision>` line/, "a ruling by an agent is no ruling");
  assert.throws(() => accept(`${rulings}:3`), /does not name ISS-1/);
  assert.throws(() => accept(`${rulings}:9`), /does not exist/);
  const decisions = f.evidence("orchestrator-decisions.md", "# Orchestrator decisions\n- Ruling 2026-11-25 (orchestrator message): \"ISS-1 cannot be reproduced on this host.\" ISS-1\n"
    + "- Ruling 2026-11-25 (operator message): \"ISS-1 accepted.\" ISS-1\n");
  assert.throws(() => accept(`${rulings}:4`, "fleet-orchestrator"), /the fleet-orchestrator acceptance must cite the program's orchestrator-decisions\.md, not rulings\.md/, "the source must match the file");
  assert.throws(() => accept(`${decisions}:2`), /the operator acceptance must cite the program's rulings\.md, not orchestrator-decisions\.md/);
  assert.throws(() => accept(`${decisions}:3`, "fleet-orchestrator"), /is not a `- Ruling \(<who>\): <decision>` line/, "an orchestrator decision names the orchestrator as its source");
  accept(`${decisions}:2`, "fleet-orchestrator");
  assert.deepEqual(gate(f), [], "an orchestrator decision line, dated before its source, accepts");
  accept(`${rulings}:4`);
  assert.deepEqual(gate(f), []);
  editReceipt(f, (receipt) => { delete receipt.cannotReproduce.accepted.ruling; });
  assert.deepEqual(gate(f), ["bug fix: the cannot-reproduce reason (platform): its acceptance cites no rulings line (--ruling <rulings file>:<line>)"]);
});

const ISS_14626 = "## Problem\nFixed missing creation attributions reported from a user's Codex session.\n";
const CLASSIFY = "the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)";

test("AC-1 a feature kind recorded over a bug-report signal needs an acceptance citing a ruling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [CLASSIFY], "the motivating ticket's wording reads as a bug report");
  classifyWork(f.worktree, { kind: "feature", source: "typed FEATURE" });
  const unaccepted = "the work is recorded as a feature over the ticket's bug-report signal: it has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept --for feature)";
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [unaccepted]);
  f.evidence("rulings.md", "# rulings\n");
  const decisions = f.evidence("orchestrator-decisions.md", "- Ruling 2026-11-25 (orchestrator message): \"ISS-1 is a feature; its bug words quote another ticket.\" ISS-1\n");
  acceptFeature(f.worktree, { by: "fleet-orchestrator", source: "orchestrator message 2026-11-25", ruling: `${decisions}:1` });
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), []);
  classifyWork(f.worktree, { kind: "feature", source: "reclassified" });
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [unaccepted], "a new classification drops the acceptance");
});

test("AC-5 a ticket command quoted rather than given as an instruction passes only with an acceptance citing a ruling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const quoted = "node scripts/attribution-backfill.mjs --all";
  const ticketText = `## Problem\nThe earlier release shipped one recovery step: run \`${quoted}\` on each host.\n`;
  const noRun = (command) => `operator command \`${command}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`;
  assert.deepEqual(gate(f, { ticketText }), [noRun(quoted)]);
  assert.throws(() => recordQuotedCommand(f.worktree, { command: quoted, by: "operator", source: "chat" }), /--ruling must be/);
  const decisions = f.evidence("orchestrator-decisions.md", "- Ruling 2026-11-25 (orchestrator message): \"The backfill command in ISS-1's Problem section is quoted, not an instruction.\" ISS-1\n");
  const record = () => recordQuotedCommand(f.worktree, { command: quoted, by: "fleet-orchestrator", source: "orchestrator message 2026-11-25", ruling: `${decisions}:1` });
  assert.throws(record, /is not in a program directory beside its rulings\.md/);
  f.evidence("rulings.md", "# rulings\n");
  record();
  assert.deepEqual(gate(f, { ticketText }), []);
  const bodyText = `## Post-deploy\nAfter deploy, run \`${quoted}\` once.\n`;
  assert.deepEqual(gate(f, { ticketText, bodyText }), [noRun(quoted)], "a ticket's quoted record does not cover the same command in the PR body");
  assert.equal(readProofReceipt(f.worktree).quoted[0].in, "ticket");
  const other = "node scripts/other.mjs --all";
  assert.deepEqual(gate(f, { ticketText: `${ticketText}Then run \`${other}\`.\n` }), [noRun(other)], "the record covers only its own command");
});

test("AC-10 a non-bug feature session is unaffected by criterion 1", (t) => {
  const feature = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(feature);
  assert.deepEqual(gate(feature, { ticketText: "## Summary\nAdd an archived filter to Sessions.\n" }), [], "an unclassified session with no bug signal");
  classifyWork(feature.worktree, { kind: "feature", source: "plan: new filter" });
  assert.deepEqual(gate(feature), ["the work is recorded as a feature over the ticket's bug-report signal: it has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept --for feature)"],
    "a recorded feature with bug words in its ticket needs an accepted record (team-lead ruling, 2026-11-25)");
});

test("AC-1 an unclassified session whose ticket reads as a bug report must record its kind", (t) => {
  const f = fixture(t);
  proveAddTest(f);
  assert.deepEqual(gate(f), ["the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)"]);
});

test("AC-10 AC-5 an operator command with no recorded run is refused, a differing run is refused and a matching run passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const bodyText = "## Post-deploy\n```bash\nnode -e \"console.log('backfilled')\"\n```\n";
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e \"console.log('backfilled')\"` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  recordCommandRun(f.worktree, { command: "node -e \"console.log('backfilled' )\"" });
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e \"console.log('backfilled')\"` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"], "a run whose text differs never matches");
  const run = recordCommandRun(f.worktree, { command: "node -e \"console.log('backfilled')\"" });
  assert.equal(run.exitCode, 0);
  assert.match(run.output, /backfilled/);
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), []);
});

const TICKET_COMMAND = "node -e \"console.log('reindexed')\"";
const COMMAND_TICKET = `## Acceptance criteria\n- [ ] Sessions can be filtered by owner.\n\n## Rollout\nAfter deploy, reindex the sessions:\n\`\`\`bash\n${TICKET_COMMAND}\n\`\`\`\n`;
const NO_TICKET_RUN = `operator command \`${TICKET_COMMAND}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`;

test("AC-5 a command the ticket tells a person to run with no recorded run is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), [NO_TICKET_RUN]);
});

test("AC-5 a recorded run whose text differs from the ticket's command is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCommandRun(f.worktree, { command: "node -e \"console.log('reindexed' )\"" });
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), [NO_TICKET_RUN]);
});

test("AC-5 a recorded run of the ticket's exact command passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCommandRun(f.worktree, { command: TICKET_COMMAND });
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), []);
});

test("AC-5 a recorded operator command that fails, or ran on another head, is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const bodyText = "Then run `node -e 'process.exit(3)'` once.\n";
  recordCommandRun(f.worktree, { command: "node -e 'process.exit(3)'" });
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e 'process.exit(3)'` failed when run on this head (exit 3)"]);
  const other = "Then run `node -e 0` once.\n";
  recordCommandRun(f.worktree, { command: "node -e 0" });
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.ok(gate(f, { bodyText: other, ticketText: "" }).includes("operator command `node -e 0` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"));
});

test("AC-10 AC-6 a new test without a mutation proof is refused, a proof for a different head is refused and a recorded proof passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\" has no mutation proof on this head (proof-receipts.mjs mutation)"]);
  const proof = proveAddTest(f);
  assert.equal(proof.mutation, "add subtracts");
  assert.notEqual(proof.mutatedExit, 0);
  assert.equal(proof.restoredPass, true);
  assert.equal(readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8"), "export const add = (a, b) => a + b;\n", "the mutation is restored");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "// sums\nexport const add = (a, b) => a + b;\n");
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\" has no mutation proof on this head (proof-receipts.mjs mutation)"]);
  refreshProofs(f.worktree);
  assert.deepEqual(gate(f, { ticketText: "" }), [], "refresh reruns the recorded mutation at the current head");
});

test("AC-6 a mutation the test survives is not a proof", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /the test did not fail under the mutation/);
  assert.equal(readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8"), "export const add = (a, b) => a + b;\n");
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.test.mjs",
    mutation: "break the test", find: "3)", replace: "4)", command: "node --test src/add.test.mjs", ...AUTHORING }), /mutate the code under test, not the test/);
});

test("AC-6 a mutant is credited only to the case that failed, never to a passing sibling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), `${ADD_TEST}\ntest('label is a string', () => {\n  assert.equal(typeof 'sum', 'string');\n});\n`);
  const sibling = { path: "src/add.test.mjs", case: "label is a string", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b", ...AUTHORING };
  assert.throws(() => recordMutationProof(f.worktree, { ...sibling, command: "node --test src/add.test.mjs" }), /the failing run does not name the case "label is a string"/);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map((run) => run.outcome), ["unattributed"]);
  assert.equal(recordMutationProof(f.worktree, { ...sibling, case: "adds two numbers", command: "node --test src/add.test.mjs" }).mutatedExit, 1);
});

const CARD_TEST = "import { expect, test } from 'vitest';\n\ntest('renders one summary card', () => {\n  const cards = ['summary card'];\n  expect(cards).toHaveLength(1);\n});\n";

test("AC-6 a verifier layout proof stands in only for its recomputed candidate on the tested tree", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "card.test.mjs"), CARD_TEST);
  proveAddTest(f);
  const head = f.commit();
  const layout = { candidate: "layout:src/card.test.mjs:5", path: "src/card.test.mjs", case: "renders one summary card", class: "layout", commit: head,
    restoredPass: true, mutation: "render two cards", command: "pnpm exec vitest run src/card.test.mjs", observedFailure: "expected length 1, got 2",
    baseline: "one card in the summary grid", layoutAssertion: "expect(cards).toHaveLength(1)" };
  const noCardProof = "test src/card.test.mjs case \"renders one summary card\" has no mutation proof on this head (proof-receipts.mjs mutation)";
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [layout] } }), []);
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [{ ...layout, commit: f.parent }] } }), [noCardProof], "a proof for another tree does not stand in");
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [{ ...layout, baseline: "" }] } }), [noCardProof], "a proof the verifier's own check refuses does not stand in");
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), ADD_TEST.replace("3);", "3, 'sum');"));
  const changed = f.commit();
  const onChanged = { ...layout, commit: changed };
  const ordinary = { ...onChanged, candidate: "absence:src/add.test.mjs:6", path: "src/add.test.mjs", case: "adds two numbers", class: "absence" };
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [onChanged, ordinary] } }),
    ["test src/add.test.mjs case \"adds two numbers\" changed since its mutation proof; record a new one (proof-receipts.mjs mutation)"], "an ordinary case is no integrity candidate, even on the tested tree");
});

test("AC-10 AC-7 a missing flag-keys record is refused and an explicit none passes", (t) => {
  const missing = fixture(t, { flagKeys: null, summary: "Add a Sessions filter" });
  proveAddTest(missing);
  assert.deepEqual(gate(missing, { ticketText: "" }), ["flag keys: no keys to see the work are recorded (flag-keys.mjs record)"]);
  const none = fixture(t, { flagKeys: { surfaces: [] }, summary: "Add a Sessions filter" });
  proveAddTest(none);
  assert.deepEqual(gate(none, { ticketText: "" }), []);
});

test("AC-7 a review cannot start for a vibe session with no flag-keys record; an explicit none lets it start", (t) => {
  const f = fixture(t, { flagKeys: null, liveTicket: null });
  const brief = reviewBrief(f.root);
  assert.throws(() => boundReviewContext(brief, f.worktree), /record the session's flag keys before review starts \(flag-keys\.mjs record; an empty surfaces list records none\)/);
  const sessionFile = path.join(f.gitDir, "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(sessionFile, "utf8")), flagKeys: { surfaces: [] } }));
  assert.equal(boundReviewContext(brief, f.worktree).ticket, "TASK-42");
});

test("AC-1 recording a reproduction or a cannot-reproduce reason marks the work a bug fix when no kind was recorded", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCannotReproduce(f.worktree, { missing: "service", reason: "the reporter's billing provider has no local stub" });
  assert.equal(readProofReceipt(f.worktree).kind.value, "bug-fix");
  assert.deepEqual(gate(f, { ticketText: "" }), ["bug fix: the cannot-reproduce reason (service) has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept)"]);
});

test("AC-5 commands in a changed runbook need a recorded run; the push-check form reads the gate witness body", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  mkdirSync(path.join(f.worktree, "docs"));
  writeFileSync(path.join(f.worktree, "docs", "recovery-runbook.md"), "## Recover\n```sh\nnode -e 'console.log(1)'\n```\n");
  writeFileSync(path.join(f.worktree, "docs", "guide.md"), "```sh\nnode -e 'console.log(2)'\n```\n");
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: "" }), ["operator command `node -e 'console.log(1)'` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  recordCommandRun(f.worktree, { command: "node -e 'console.log(1)'" });
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  const body = f.evidence("body.md", "After deploy, run `node scripts/backfill.mjs --all` once.\n");
  const witness = f.evidence("witness.json", JSON.stringify({ evidence: { body: { path: body }, ticket: { path: f.evidence("ticket.md", "## Summary\nAdd a filter.\n") } } }));
  assert.deepEqual(pushReadyProofProblems(f.worktree, { base: f.parent, witness }),
    ["operator command `node scripts/backfill.mjs --all` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
});

test("AC-1 AC-5 the gate refuses when the live ticket's body is not supplied, and reads each member ticket like the session's own", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: undefined }), ["the live ticket ISS-1's body was not supplied (--ticket <file>); its commands and bug-report signal cannot be checked"]);
  const body = f.evidence("body.md", "Adds the filter.\n");
  const ticket = f.evidence("ticket.md", "## Summary\nAdd an owner filter.\n");
  const witness = (...members) => f.evidence("witness.json", JSON.stringify({ evidence: { body: { path: body }, ticket: { path: ticket }, members: members.map((file) => ({ path: file })) } }));
  const pushCheck = (...members) => pushReadyProofProblems(f.worktree, { base: f.parent, witness: witness(...members) });
  assert.deepEqual(pushCheck(), []);
  assert.deepEqual(pushCheck(f.evidence("member.md", "## Rollout\n```bash\nnode -e 0\n```\n")),
    ["operator command `node -e 0` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  assert.deepEqual(pushCheck(f.evidence("member-bug.md", ISS_14626)), [CLASSIFY]);
});

test("AC-10 the CLI check exits 1 with the problems and 0 once they are met", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "proof-receipts.mjs");
  const ticket = f.evidence("ticket.md", "## Summary\nAdd a filter.\n");
  const check = () => spawnSync(process.execPath, [cli, "check", "--worktree", f.worktree, "--base", f.parent, "--ticket", ticket], { encoding: "utf8" });
  const refused = check();
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout).result.problems, ["test src/add.test.mjs case \"adds two numbers\" has no mutation proof on this head (proof-receipts.mjs mutation)"]);
  const recorded = spawnSync(process.execPath, [cli, "mutation", "--worktree", f.worktree, "--path", "src/add.test.mjs", "--case", "adds two numbers",
    "--target", "src/add.mjs", "--mutation", "add subtracts", "--find", "a + b", "--replace", "a - b", "--command", "node --test src/add.test.mjs",
    "--request", "r1-build", "--grant", "tests-required"], { encoding: "utf8" });
  assert.equal(recorded.status, 0, recorded.stdout);
  assert.equal(check().status, 1, "the table's mutant inventory is not written yet");
  assert.equal(spawnSync(process.execPath, [cli, "inventory", "--worktree", f.worktree], { encoding: "utf8" }).status, 0);
  assert.equal(check().status, 0);
});

test("AC-8 the writer and the verify worker say to reproduce first, prove each new test can fail and run operator commands as written", () => {
  const agents = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents");
  const writer = readFileSync(path.join(agents, "vibe-change-worker.md"), "utf8").replace(/\s+/g, " ");
  const verifier = readFileSync(path.join(agents, "vibe-verify-worker.md"), "utf8").replace(/\s+/g, " ");
  for (const phrase of ["Record proof as you build, not only at handoff", "build a bug's reproduction first, red before the fix, whenever the means exist",
    "prove each new test can fail as you write it", "run every operator-facing command as written", "proof-receipts.mjs", "`classify`"]) {
    assert.ok(writer.includes(phrase), phrase);
  }
  for (const phrase of ["confirm the reproduction was built first (red before the fix) whenever the means existed",
    "each new test was proved able to fail as it was written", "each operator-facing command ran as written",
    "proof-receipts.mjs check --worktree <wt> --base <sha> --body <file> --ticket <file> --runs <file>"]) {
    assert.ok(verifier.includes(phrase), phrase);
  }
});

const NO_PROOF = "test src/add.test.mjs case \"adds two numbers\" has no mutation proof on this head (proof-receipts.mjs mutation)";
const receiptFile = (f) => path.join(f.gitDir, "vibe-proof-receipt.json");
const editReceipt = (f, change) => { const receipt = JSON.parse(readFileSync(receiptFile(f), "utf8")); change(receipt); writeFileSync(receiptFile(f), JSON.stringify(receipt)); };

test("AC-6a every mutation run is logged with its outcome, a surviving mutant included", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /did not fail/);
  proveAddTest(f);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map((run) => [run.mutation, run.outcome]), [["reorder operands", "survived"], ["add subtracts", "killed"]]);
});

test("AC-6a a receipt inventory that does not match the mutation log is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  editReceipt(f, (receipt) => { receipt.mutationLog = []; });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\": its proof (mutant \"add subtracts\") does not match the mutation log; record it again (proof-receipts.mjs mutation)"]);
});

test("AC-6a the decision table's mutant inventory must name the same mutants with the same outcomes as the log", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /did not fail/);
  proveAddTest(f);
  const table = localPlanPaths(f.worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  const write = (rows) => writeFileSync(table, `# Table\n\n## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n|---|---|---|---|\n${rows.map((row) => `| ${row.join(" | ")} |`).join("\n")}\n\n## Checks\n`);
  const killed = ["src/add.test.mjs", "adds two numbers", "add subtracts", "killed"];
  const survived = ["src/add.test.mjs", "adds two numbers", "reorder operands", "survived"];
  write([killed, survived]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [], "the same mutants with the same outcomes");
  write([killed, survived, ["src/add.test.mjs", "adds two numbers", "drop the return", "killed"]]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the decision table's mutant inventory lists \"drop the return\" for src/add.test.mjs case \"adds two numbers\", which the mutation log never ran on this head"]);
  write([killed]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the mutation log ran \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" on this head, but the decision table's mutant inventory does not list it"]);
  write([killed, [...survived.slice(0, 3), "killed"]]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the decision table says \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" was killed; the mutation log shows survived"]);
});

test("AC-6a a missing Mutant Inventory section is refused once the log has proofs; inventory records it from the log", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const missing = "the session decision table has no ## Mutant Inventory section for the mutation log's runs on this head (proof-receipts.mjs inventory)";
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [missing]);
  writeMutantInventory(f.worktree);
  assert.match(readFileSync(localPlanPaths(f.worktree).decisionTable, "utf8"), /\| `src\/add\.test\.mjs` \| adds two numbers \| add subtracts \| killed \|/);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), []);
});

test("AC-6b a test changed after its proof, as in a review-fix turn, needs a new proof; refresh will not re-bind it", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), ADD_TEST.replace("assert.equal(add(1, 2), 3);", "assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);"));
  const changed = "test src/add.test.mjs case \"adds two numbers\" changed since its mutation proof; record a new one (proof-receipts.mjs mutation)";
  assert.deepEqual(gate(f, { ticketText: "" }), [changed]);
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": the case changed since its proof; record a new mutation proof"]);
  assert.deepEqual(gate(f, { ticketText: "" }), [changed]);
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6b every mutation proof carries a test-authoring record: the turn and its grant", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const bare = { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs" };
  assert.throws(() => recordMutationProof(f.worktree, { ...bare, grant: "tests-required" }), /test-authoring record needs the turn/);
  assert.throws(() => recordMutationProof(f.worktree, { ...bare, request: "r2-fix", grant: "anything" }), /grant must be pull-request, tests-required or repair/);
  writeFileSync(path.join(f.gitDir, "vibe-writer.json"), JSON.stringify({ active: { id: "r2-fix" } }));
  assert.deepEqual(recordMutationProof(f.worktree, { ...bare, grant: "pull-request" }).authoring.requestId, "r2-fix", "the writer ledger's active turn");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  editReceipt(f, (receipt) => { delete receipt.mutations[0].authoring; });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\": its mutation proof has no test-authoring record (turn and grant)"]);
});

test("AC-6a refresh reruns every logged mutant, survivors and extra mutants of one case included, so the table inventory stays true", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const mutant = (mutation, replace) => ({ path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation, find: "a + b", replace,
    command: "node --test src/add.test.mjs", ...AUTHORING });
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  recordMutationProof(f.worktree, mutant("return zero", "0"));
  proveAddTest(f);
  const table = localPlanPaths(f.worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n|---|---|---|---|\n"
    + "| src/add.test.mjs | adds two numbers | reorder operands | survived |\n| src/add.test.mjs | adds two numbers | return zero | killed |\n"
    + "| src/add.test.mjs | adds two numbers | add subtracts | killed |\n");
  writeFileSync(path.join(f.worktree, "notes.txt"), "a later commit, such as a version bump\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [], "the hand-written table still matches the refreshed log");
});

test("AC-6a refresh retires the proof of a renamed case, so the mutants of its tree leave the inventory", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const twoCases = `${ADD_TEST}\ntest('adds zero', () => {\n  assert.equal(add(0, 0), 0);\n});\n`;
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds zero", target: "src/add.mjs", mutation: "add one", find: "a + b", replace: "a + b + 1",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases.replace("adds two numbers", "sums two numbers"));
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "sums two numbers", target: "src/add.mjs", mutation: "return zero", find: "a + b", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  const refreshed = refreshProofs(f.worktree);
  assert.deepEqual(refreshed.problems, []);
  assert.deepEqual(refreshed.mutations.map((proof) => proof.case).sort(), ["adds zero", "sums two numbers"], "the renamed case's old proof is retired");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6b refresh drops the superseded mutants of a re-proved case while a sibling's proof keeps their tree", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const twoCases = `${ADD_TEST}\ntest('adds zero', () => {\n  assert.equal(add(0, 0), 0);\n});\n`;
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds zero", target: "src/add.mjs", mutation: "add one", find: "a + b", replace: "a + b + 1",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases.replace("assert.equal(add(1, 2), 3);", "assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);"));
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "return zero", find: "a + b", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6a refresh replays the mutants of the current proofs, not ones an earlier tree superseded", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "label.mjs"), "export const label = () => \"sum\";\n");
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), `${ADD_TEST.replace("import { add } from './add.mjs';", "import { add } from './add.mjs';\nimport { label } from './label.mjs';")}\ntest('labels the sum', () => {\n  assert.equal(label(), 'sum');\n});\n`);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "labels the sum", target: "src/label.mjs", mutation: "other label", find: "\"sum\"", replace: "\"total\"",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "export const add = (a, b) => b + a;\n");
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "return zero", find: "b + a", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "notes.txt"), "a later commit, such as a version bump\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});
