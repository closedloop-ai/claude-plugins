import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { visualQaBodySection } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { localPlanPaths } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { gatePath } from "../../../lib/handoff/scripts/handoff-gate-check.mjs";
import { prCreateGuard } from "../../../hooks/pr-create-guard.mjs";
import { bindProviderInProcess, seedAlignedDecisionTable } from "../../vibe/scripts/test-fixtures.mjs";
import { overflowSession } from "./visual-qa-overflow-test-fixture.mjs";
import { criteriaSession, NO_VERDICT, TICKET } from "./visual-qa-overflow-criteria-test-fixture.mjs";

// The bound provider declares the repository's UI paths (recipes.areas.ui) each caller reads through the session.
bindProviderInProcess(after);

test("ISS-14883 AC-7 a criterion of the ticket or a member body verifies at the gate and in the brief, and every later reader takes the gate's verdict", async (t) => {
  const session = criteriaSession(t);
  for (const id of ["AC-1", "ISS-1:AC-1"]) {
    const file = session.findings(session.base, `intended: ${id}`);
    assert.equal(await session.gate(file), "", `the gate verifies ${id} from the bodies it was given`);
    assert.deepEqual(await session.later(file), { merge: "", create: "", board: "", remoteBoard: "" }, id);
    const brief = session.brief(file, "--worktree", session.worktree, ...session.bodies);
    assert.equal(brief.status, 0, `the brief verifies ${id} from the bodies it was given: ${brief.stderr}`);
    const bare = session.brief(file, "--worktree", session.worktree);
    assert.match(bare.stderr, /unintended overflow.*no ticket body given holds that criterion \(--ticket, --member\)/, "with no body the brief refuses, whatever the gate recorded");
  }
});

test("ISS-14883 AC-7 the PR-create guard takes a gated criterion with the gate's witness and no override", async (t) => {
  const session = criteriaSession(t);
  appendFileSync(seedAlignedDecisionTable(session.worktree), "\n| DT-BOARD-2 | The board scrolls |\n");
  const file = session.findings(session.base, "intended: AC-1");
  assert.equal(await session.gate(file), "");
  assert.equal(prCreateGuard({ cwd: session.worktree, session_id: process.env.CLAUDE_CODE_SESSION_ID, transcript_path: null,
    tool_input: { command: `gh pr create --base main --title "ISS-123: Board" --body-file ${path.join(session.root, "gate-body.md")}` } }), null);
});

test("ISS-14883 AC-7 a criterion no body holds is refused by every reader", async (t) => {
  const session = criteriaSession(t);
  for (const id of ["AC-9", "ISS-1:AC-2", "ISS-2:AC-1"]) {
    const file = session.findings(session.base, `intended: ${id}`);
    assert.match(await session.gate(file), /unintended overflow.*no ticket body given holds that criterion/, id);
    await session.refused(file, NO_VERDICT, id);
    assert.match(session.brief(file, "--worktree", session.worktree, ...session.bodies).stderr, /no ticket body given holds that criterion/, id);
  }
});

test("ISS-14883 AC-7 a gated criterion is refused once the gate record names another head or branch, or cannot be read", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: AC-1");
  assert.equal(await session.gate(file), "");
  const witness = gatePath(session.worktree);
  const saved = readFileSync(witness, "utf8");
  const record = JSON.parse(saved);
  const moved = { "a moved head": JSON.stringify({ ...record, source: { ...record.source, head: session.base } }),
    "another branch": JSON.stringify({ ...record, branch: "vibe/other" }), "no branch": JSON.stringify({ ...record, branch: undefined }),
    "an unreadable record": "{" };
  for (const [why, text] of Object.entries(moved)) {
    writeFileSync(witness, text);
    await session.refused(file, NO_VERDICT, why);
  }
  rmSync(witness);
  await session.refused(file, NO_VERDICT, "a missing record");
  writeFileSync(witness, saved);
  assert.deepEqual(await session.later(file), { merge: "", create: "", board: "", remoteBoard: "" }, "the untouched record is accepted again");
});

test("ISS-14883 AC-7 with no branch only the recorded verdict is denied; rows, base captures and findings with no disposition still verify", async (t) => {
  const session = criteriaSession(t);
  const criterion = session.findings(session.base, "intended: AC-1");
  const row = session.findings(session.base, "intended: DT-BOARD-2");
  const captured = session.findings(session.base);
  const plain = session.findings(session.base, null);
  const record = JSON.parse(readFileSync(plain, "utf8"));
  for (const round of record.rounds) for (const capture of round.captures) capture.overflow.entries = [];
  writeFileSync(plain, JSON.stringify(record));
  const local = async (file) => {
    const { create, board } = await session.later(file);
    return { create, board };
  };
  session.git("checkout", "-q", "--detach");
  assert.equal(await session.gate(criterion), "", "a detached gate still verifies the criterion itself");
  for (const [reader, refusal] of Object.entries(await local(criterion))) assert.match(refusal, NO_VERDICT, `${reader}: a record with no branch and a caller with none never match`);
  for (const [why, file] of Object.entries({ row, captured, plain })) assert.deepEqual(await local(file), { create: "", board: "" }, `${why}, detached, with a branchless record`);
  session.git("checkout", "-q", "vibe/board");
  for (const branch of ["", null, undefined]) {
    const witness = JSON.parse(readFileSync(gatePath(session.worktree), "utf8"));
    writeFileSync(gatePath(session.worktree), JSON.stringify({ ...witness, branch }));
    for (const [why, file] of Object.entries({ row, captured, plain })) assert.deepEqual(await local(file), { create: "", board: "" }, `${why} with a record that names no branch`);
  }
});

test("ISS-14883 AC-7 a gated criterion is refused once the findings file changes, even to another criterion the ticket holds", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: AC-1");
  for (const [why, from, to] of [["changed bytes", '"findings":[]', '"findings": []'], ["another citation", "intended: AC-1", "intended: AC-2"]]) {
    const text = readFileSync(file, "utf8");
    assert.equal(await session.gate(file), "");
    writeFileSync(file, text.replace(from, to));
    session.accept(file);
    await session.refused(file, NO_VERDICT, why);
    // A record rewritten to bind the new bytes still lists only the citation the gate verified.
    if (why === "another citation") {
      const witness = JSON.parse(readFileSync(gatePath(session.worktree), "utf8"));
      const recordFile = witness.visualQa.dispositions.path;
      const findings = evidenceFingerprint(file);
      writeFileSync(recordFile, JSON.stringify({ ...JSON.parse(readFileSync(recordFile, "utf8")), findingsSha256: findings.sha256 }));
      writeFileSync(gatePath(session.worktree), JSON.stringify({ ...witness, visualQa: { ...witness.visualQa, findings, dispositions: evidenceFingerprint(recordFile) } }));
      await session.refused(file, NO_VERDICT, "a citation the rebound record does not list");
    }
    writeFileSync(file, text);
  }
});

test("ISS-14883 AC-7 a criterion id the decision table holds only under Current Code is never taken from a body or a recorded verdict", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: AC-1");
  assert.equal(await session.gate(file), "");
  const table = localPlanPaths(session.worktree).decisionTable;
  writeFileSync(table, "## Current Code\n| AC-1 | existing |\n## Intended Change\n| DT-BOARD-2 | designed |\n");
  const refusal = /unintended overflow.*AC-1, which the session decision table does not hold/;
  const later = await session.later(file);
  for (const reader of ["create", "board"]) assert.match(later[reader], refusal, reader);
  assert.match(session.brief(file, "--worktree", session.worktree, ...session.bodies).stderr, refusal);
  assert.match(await session.gate(file), refusal);
});

test("ISS-14883 AC-7 the criteria of a member the session did not record verify nothing at the gate or in the brief", async (t) => {
  const session = criteriaSession(t);
  const invented = path.join(session.root, "invented.md");
  writeFileSync(invented, "## Acceptance criteria\n\n- [ ] The board may scroll sideways.\n");
  const file = session.findings(session.base, "intended: ISS-2:AC-1");
  const member = path.join(session.root, "member.md");
  assert.match(await session.gate(file, [`ISS-1=${member}`, `ISS-2=${invented}`]), /unintended overflow.*no ticket body given holds that criterion/);
  await session.refused(file, NO_VERDICT, "an unrecorded member");
  assert.match(session.brief(file, "--worktree", session.worktree, ...session.bodies, "--member", `ISS-2=${invented}`).stderr, /no ticket body given holds that criterion/);
  const recorded = session.findings(session.base, "intended: ISS-1:AC-1");
  assert.equal(await session.gate(recorded, [`ISS-1=${member}`, `ISS-2=${invented}`]), "", "the recorded member still verifies beside it");
  assert.match(session.brief(recorded, ...session.bodies).stderr, /cannot be verified without the session decision table/, "with no worktree the brief verifies no criterion");
});

test("ISS-14883 AC-7 the PR-create guard and a local board row never take a recorded verdict for a table row", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: DT-BOARD-2");
  assert.equal(await session.gate(file), "");
  const table = localPlanPaths(session.worktree).decisionTable;
  writeFileSync(table, "| DT-BOARD-3 | designed |\n");
  let later = await session.later(file);
  for (const reader of ["create", "board"]) assert.match(later[reader], /DT-BOARD-2, which the session decision table does not hold/, `${reader}: the row left the table`);
  rmSync(table);
  later = await session.later(file);
  for (const reader of ["create", "board"]) assert.match(later[reader], /cannot be verified without the session decision table/, `${reader}: the table is gone`);
});

test("ISS-14883 AC-7 the gate binds the ticket bytes a citation was read from, so a body that changes during the run is refused afterwards", async (t) => {
  const session = overflowSession(t, { gate: true });
  const { recordHandoffGate } = await import("./handoff-gate.mjs");
  const { passingReviewReceipts } = await import("./handoff-review-test-fixture.mjs");
  const file = session.findings(session.base, "intended: AC-1");
  session.table("DT-BOARD-2");
  session.accept(file);
  const [ticket, body] = ["cited-ticket.md", "cited-body.md"].map((name) => path.join(session.root, name));
  writeFileSync(ticket, TICKET);
  writeFileSync(body, `Delivers ISS-123.\n\n${visualQaBodySection(JSON.parse(readFileSync(file, "utf8")))}\n`);
  const receipts = passingReviewReceipts(session.worktree);
  let bound;
  const runScript = (command, args, options) => {
    bound ??= new Map(JSON.parse(options.input)).get(path.resolve(ticket)).sha256;
    return { status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" };
  };
  const read = evidenceFingerprint(ticket).sha256;
  // The gate reads the members again after visual QA and before it fingerprints its inputs: change the ticket there.
  const members = [];
  members.map = () => {
    writeFileSync(ticket, TICKET.replace("sideways", "up"));
    return [];
  };
  recordHandoffGate({ worktree: session.worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: receipts[0], matrix: receipts[0], members, visualQa: file }, { runScript });
  assert.notEqual(evidenceFingerprint(ticket).sha256, read);
  assert.equal(bound, read, "the child checks are bound to the bytes the criteria were read from");
  assert.equal(JSON.parse(readFileSync(gatePath(session.worktree), "utf8")).evidence.ticket.sha256, read, "and so is the witness");
});
