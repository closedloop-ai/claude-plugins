import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { visualQaSessionSection } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { localPlanPaths } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { absoluteGitDir } from "../../../lib/vibe/scripts/session-record.mjs";
import { recordAcceptedCritic } from "../../../lib/vibe/scripts/visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { readyVisualQa } from "../../fleet-orchestrator/scripts/board-release.mjs";
import { mergeProblem } from "../../../hooks/merge-guard.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { FILE, overflowSession, recordBaseline } from "./visual-qa-overflow-test-fixture.mjs";
import { fileURLToPath } from "node:url";

// The bound provider declares the repository's UI paths (recipes.areas.ui) each caller reads through the session.
bindProviderInProcess(after);

const OVERFLOW = /unintended overflow at \/board 390x550: #board/;
const recordPath = (file) => `${realpathSync(file)}.dispositions.json`;
const criticAcceptancePath = ({ worktree, head }) => path.join(absoluteGitDir(worktree), "vibe-accepted-visual-critic", head + ".json");

/** The merge guard's refusal of `file` for the pull request on `head` whose base is `base`, or "". */
function mergeCheck(session, file, { from = session.worktree, environment = {}, binding = sessionBinding(session.worktree), base = session.base, readRemote } = {}) {
  const record = JSON.parse(readFileSync(file, "utf8"));
  const gh = (args) => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) {
      return JSON.stringify({ files: [{ path: FILE }], changedFiles: 1, headRefOid: session.head, body: visualQaSessionSection(record) });
    }
    if (args.includes("baseRefOid,headRefOid")) return JSON.stringify({ baseRefOid: base, headRefOid: session.head });
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/board" });
  };
  const repository = environment.FLEET_HOME || from === session.root ? " --repo org/example" : "";
  return mergeProblem(`VISUAL_QA_FINDINGS=${file} gh pr merge 7${repository} --squash --auto`, gh,
    { cwd: from, environment, binding, readRemote }) ?? "";
}

/** The merge guard, the finding brief and a remote board row read `file` for `head`; each returns its refusal text or "". */
function laterChecks(session, file, from = session.worktree, environment = {}, binding = sessionBinding(session.worktree)) {
  const brief = session.brief(file);
  return { merge: mergeCheck(session, file, { from, environment, binding }), brief: brief.status === 0 ? "" : brief.stderr || `exit ${brief.status}`,
    board: remoteBoardProblem(session, file) };
}

function remoteBoardProblem(session, file, helpers = session.acceptedHelpers()) {
  const readRemote = (args) => execFileSync(args[0], args.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    readyVisualQa({ worktree: session.worktree, where: "remote", branch: "vibe/board" }, session.head, file, helpers, { readRemote });
    return "";
  } catch (error) { return error.message; }
}

function refusedEverywhere(session, file, why) {
  for (const [check, refusal] of Object.entries(laterChecks(session, file))) assert.match(refusal, OVERFLOW, `${check} refuses ${why}`);
}

/** A record written by hand beside unchanged findings, listing `disposition` for the head round's entry. */
function forgeRecord(file, disposition) {
  const findingsSha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(recordPath(file), JSON.stringify({ findingsSha256, dispositions: [["head-1", "/board", "390x550", "#board", disposition]] }));
}

test("ISS-14883 AC-7 the merge guard accepts a disposition only from the gate run that verified it; a hand-written record is refused everywhere", async (t) => {
  const session = overflowSession(t, { gate: true });
  session.table("DT-BOARD-2");
  const other = path.join(session.root, "other-checkout");
  execFileSync("git", ["-C", session.worktree, "worktree", "add", "-q", "--detach", other, session.base]);
  execFileSync("git", ["-C", session.worktree, "remote", "add", "github", "https://github.com/org/example"]);
  const program = path.join(session.root, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: {
    writer: { repo: "org/example", branch: "vibe/board", worktree: session.worktree, where: "local" },
  } }));
  const unreviewed = session.findings(session.base);
  assert.match(await session.gate(unreviewed, undefined, { acceptCritic: false }), /no accepted visual-qa-critic report/);
  assert.match(laterChecks(session, unreviewed).board, /no accepted visual-qa-critic report/,
    "remote board cannot treat a disposition as critic acceptance");
  for (const disposition of ["pre-existing: base-1", "intended: DT-BOARD-2"]) {
    const file = session.findings(session.base, disposition);
    session.accept(file);
    forgeRecord(file, disposition);
    refusedEverywhere(session, file, `a hand-written record for ${disposition} beside unchanged findings`);
    assert.equal(await session.gate(file), "", `the handoff gate verifies ${disposition} and records its witness`);
    const checked = laterChecks(session, file);
    assert.equal(checked.merge, "", `the merge guard accepts ${disposition} as the gate run verified it`);
    assert.equal(laterChecks(session, file, other).merge, "", `the merge guard run from another checkout finds the witness of the checkout holding the PR head branch`);
    assert.equal(checked.board, "", "the remote board reads the gate witness from the recorded writer worktree");
    assert.equal(remoteBoardProblem(session, file, {}), "",
      "the remote board can prove acceptance from the writer checkout when the fleet ledger has no accepted helper");
    assert.equal(laterChecks(session, file, session.root, { FLEET_HOME: session.root }).merge, "",
      "merge from outside Git finds the witness through the matching fleet writer");
    assert.match(laterChecks(session, file, session.root).merge, /no accepted visual-qa-critic report/, "outside Git without a registered checkout still refuses");
    assert.match(checked.brief, OVERFLOW, "the finding brief without the session worktree cannot verify, so it refuses");
    const verdict = JSON.parse(readFileSync(recordPath(file), "utf8"));
    writeFileSync(recordPath(file), JSON.stringify(verdict));
    assert.match(laterChecks(session, file).merge, OVERFLOW, `the merge guard refuses ${disposition} once the record differs from the one the gate bound`);
    assert.match(laterChecks(session, file).board, OVERFLOW, "the remote board also checks the record digest");
    assert.equal(await session.gate(file), "", "a new gate run binds its own record again");
    writeFileSync(file, readFileSync(file, "utf8").replace("\"findings\":[]", "\"findings\": []"));
    assert.match(laterChecks(session, file).merge, /changed after the visual-qa-critic accepted/, `the merge guard refuses ${disposition} once the findings bytes changed after the gate`);
    assert.match(laterChecks(session, file).board, /findings changed/,
      "the remote critic fingerprint is rejected after the findings bytes change");
  }
  const unheld = session.findings(session.base, "intended: DT-BOARD-9");
  assert.match(await session.gate(unheld), /does not hold/, "the gate refuses an unheld row");
  refusedEverywhere(session, unheld, "a disposition the gate did not verify");
});

test("ISS-14883 AC-7 an explicit merge picks the registered repository and refuses ambiguous registrations", async (t) => {
  const session = overflowSession(t, { gate: true });
  session.table("DT-BOARD-2");
  execFileSync("git", ["-C", session.worktree, "remote", "add", "github", "https://github.com/org/example"]);
  const file = session.findings(session.base, "intended: DT-BOARD-2");
  assert.equal(await session.gate(file), "");
  const unrelated = path.join(session.root, "unrelated");
  execFileSync("git", ["init", "-q", "-b", "vibe/board", unrelated]);
  execFileSync("git", ["-C", unrelated, "remote", "add", "origin", "https://github.com/org/unrelated"]);
  const program = path.join(session.root, "programs", "example");
  const board = path.join(program, "board.json");
  mkdirSync(program, { recursive: true });
  const row = { repo: "org/example", branch: "vibe/board", where: "local" };
  const env = { FLEET_HOME: session.root };
  const writers = { right: { ...row, worktree: session.worktree } };
  writeFileSync(board, JSON.stringify({ writers }));
  assert.equal(laterChecks(session, file, unrelated, env).merge, "",
    "an unrelated local branch cannot shadow the registered target's witness");
  execFileSync("git", ["-C", unrelated, "remote", "set-url", "origin", "https://github.com/org/example"]);
  writeFileSync(board, JSON.stringify({ writers: { ...writers, ambiguous: { ...row, worktree: unrelated } } }));
  assert.match(laterChecks(session, file, session.root, env, null).merge, /cannot resolve.*checkout.*retire the stale or duplicate writer row.*run the merge from the checkout that holds the head/i,
    "an ambiguous registered target refuses even without a provider binding");
});

test("ISS-14883 AC-7 a CRLF decision table excludes nested Current Code rows", async (t) => {
  const session = overflowSession(t, { gate: true });
  session.table("DT-BOARD-2");
  writeFileSync(localPlanPaths(session.worktree).decisionTable, [
    "## Current Code", "### Desktop", "| DT-BOARD-OLD | Existing behavior |", "## Intended Change", "### Desktop", "| DT-BOARD-2 | Designed behavior |", "",
  ].join("\r\n"));
  assert.match(await session.gate(session.findings(session.base, "intended: DT-BOARD-OLD")), /does not hold/);
  assert.equal(await session.gate(session.findings(session.base, "intended: DT-BOARD-2")), "");
});

test("ISS-14883 AC-7 an outside-Git merge for a remote writer exempts Markdown and still checks renderable changes", async (t) => {
  const session = overflowSession(t, { gate: true });
  const program = path.join(session.root, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: {
    remote: { repo: "org/example", branch: "vibe/board", where: "remote", worktree: session.worktree },
  } }));
  const findings = session.findings(session.base);
  const record = JSON.parse(readFileSync(findings, "utf8"));
  const check = (file, readRemote = () => { throw new Error("remote unavailable"); }, binding = null) =>
    mergeProblem(`VISUAL_QA_FINDINGS=${findings} gh pr merge 7 --repo org/example --auto`, (args) => {
    if (args[0] === "api") return "operator";
    return JSON.stringify(args.includes("files,changedFiles,headRefOid,body")
      ? { files: [{ path: file }], changedFiles: 1, headRefOid: session.head, body: visualQaSessionSection(record) }
      : { author: { login: "operator" }, headRefName: "vibe/board" });
  }, { cwd: session.root, environment: { FLEET_HOME: session.root }, binding, readRemote });
  assert.equal(check("apps/app/notes.md"), null, "Markdown-only merges need no visual evidence");
  assert.match(check(FILE), /visual QA.*remote writer/i, "renderable files still need a verifier and its evidence");
  assert.equal(await session.gate(findings), "");
  const sessionRecord = path.join(absoluteGitDir(session.worktree), "vibe-session.json");
  writeFileSync(sessionRecord, JSON.stringify({ liveTicket: "ISS-123", provider: sessionBinding(session.worktree) }));
  execFileSync("git", ["-C", session.worktree, "remote", "add", "github", "https://github.com/org/example"]);
  const helpers = path.join(program, "helpers.json");
  writeFileSync(helpers, JSON.stringify(session.acceptedHelpers()));
  const read = (from, [command, ...args]) => {
    assert.equal(from, program);
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  };
  assert.equal(check(FILE, read), null, "the registered remote writer supplies the matching critic and gate evidence");
  await t.test("a remote record that declares no UI paths never drops what the session's binding declares", () => {
    const recordBytes = readFileSync(sessionRecord);
    const bound = sessionBinding(session.worktree);
    const none = { state: "none" };
    const named = readFileSync(findings);
    const verdicts = (provider, binding) => {
      writeFileSync(sessionRecord, JSON.stringify({ liveTicket: "ISS-123", ...(provider === undefined ? {} : { provider }) }));
      const accepted = check(FILE, read, binding);
      writeFileSync(findings, JSON.stringify({ ...record, head: session.base }));
      const unproven = check(FILE, read, binding);
      writeFileSync(findings, named);
      return { accepted, unproven: unproven ?? "" };
    };
    try {
      for (const [why, provider] of [["no provider", undefined], ["a null provider", null], ["provider none", none]]) {
        const { accepted, unproven } = verdicts(provider, bound);
        assert.equal(accepted, null, `${why}: the session's binding judges the findings, which pass`);
        assert.match(unproven, /visual QA is required/, `${why}: the session's binding still requires findings for the head`);
      }
      for (const binding of [null, none]) {
        for (const provider of [undefined, null]) assert.match(verdicts(provider, binding).accepted ?? "", /session record names no provider/, "nothing declares, so the missing provider is unknown");
        assert.deepEqual(verdicts(none, binding), { accepted: null, unproven: "" }, "a record that says none, with a session that declares nothing, is allowed");
        const control = verdicts(bound, binding);
        assert.equal(control.accepted, null, "the bound control accepts its own findings");
        assert.match(control.unproven, /visual QA is required/, "the bound control requires findings for the head");
      }
    } finally {
      writeFileSync(findings, named);
      writeFileSync(sessionRecord, recordBytes);
    }
  });
  await t.test("advanced writer cannot supply the binding for a different PR head", () => {
    const recordBytes = readFileSync(sessionRecord);
    session.git("commit", "--allow-empty", "-qm", "advance writer branch");
    writeFileSync(sessionRecord, JSON.stringify({ liveTicket: "ISS-123" }));
    try {
      assert.match(check(FILE, read), /visual QA.*remote writer/i);
      assert.equal(check("apps/app/notes.md", read), null, "the complete Markdown-only change remains exempt");
    } finally {
      session.git("update-ref", "HEAD", session.head);
      writeFileSync(sessionRecord, recordBytes);
    }
  });
  writeFileSync(helpers, "{}");
  assert.equal(check(FILE, read), null, "the writer's head-specific local acceptance also verifies");
  const acceptance = criticAcceptancePath(session);
  const originalReport = JSON.parse(readFileSync(acceptance, "utf8"));
  writeFileSync(originalReport.path, JSON.stringify({ source: { head: session.head }, findings: evidenceFingerprint(findings) }) + "\n");
  assert.match(check(FILE, read), /visual QA.*cannot be checked/i, "the writer's accepted report is refused when its bytes change");
  rmSync(acceptance);
  assert.match(check(FILE, read), /no accepted visual-qa-critic report/, "a reachable remote witness without either source still needs critic acceptance");
  assert.match(remoteBoardProblem(session, findings, {}), /no accepted visual-qa-critic report/);
});

test("ISS-14883 AC-7 and AC-8 pre-existing disposition requires the ticket's recorded main baseline round", async (t) => {
  const session = overflowSession(t, { gate: true });
  recordBaseline(session.worktree, session.older, "another-round");
  assert.match(await session.gate(session.findings(session.older)), /recorded main baseline/,
    "a round on the baseline commit with another ID is refused");
  recordBaseline(session.worktree, session.older);
  assert.equal(await session.gate(session.findings(session.older)), "", "the recorded round on the strict ancestor verifies");
  assert.match(await session.gate(session.findings(session.base)), /recorded main baseline/,
    "the recorded round ID cannot be reused with a different commit");
  recordBaseline(session.worktree, session.base);
  assert.equal(await session.gate(session.findings(session.base)), "", "the recorded round on the exact base verifies");
});

test("ISS-14883 AC-7 a remote writer verifies the completed main baseline from a separate fleet ledger", async (t) => {
  const session = overflowSession(t, { gate: true });
  const spec = path.join(session.root, "capture.json");
  const ledger = path.join(session.root, "fleet-captures");
  const captureGuard = fileURLToPath(new URL("../../vibe/scripts/capture-guard.mjs", import.meta.url));
  const capture = (args, input) => JSON.parse(execFileSync(process.execPath, [captureGuard, ...args],
    { encoding: "utf8", input }));
  writeFileSync(spec, JSON.stringify({ ticket: "ISS-123", ref: session.older, pages: 1, states: 1 }));
  const facts = capture(["facts", "--repo", session.worktree, "--ref", session.older]);
  const started = capture(["begin", "--spec", spec, "--facts", JSON.stringify(facts), "--ledger", ledger]);
  const ended = capture(["end", "--ticket", "ISS-123", "--id", started.id, "--status", "0", "--ledger", ledger]);
  const originalLedger = path.join(absoluteGitDir(session.worktree), "vibe-captures", "ISS-123.json");
  rmSync(originalLedger);
  const file = session.findings(session.older, `pre-existing: ${started.id}`);
  const findings = JSON.parse(readFileSync(file, "utf8"));
  findings.rounds[1].id = started.id;
  writeFileSync(file, JSON.stringify(findings));
  assert.match(await session.gate(file), /recorded main baseline/, "the remote checkout cannot read the fleet ledger");
  const mirror = ["mirror-main", "--repo", session.worktree, "--ticket", "ISS-123"];
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(capture(mirror, JSON.stringify(ended.mainEntry)).id, started.id);
  assert.equal(JSON.parse(readFileSync(originalLedger, "utf8")).captures.length, 1, "replaying completion keeps one baseline entry");
  assert.equal(await session.gate(file), "", "the original completed capture ID verifies in the writer checkout");
});

test("ISS-14883 AC-7 the finding brief verifies a disposition against the session worktree before any gate ran, and the gate accepts that body", async (t) => {
  const session = overflowSession(t, { gate: true });
  session.table("DT-BOARD-2");
  for (const disposition of ["pre-existing: base-1", "intended: DT-BOARD-2"]) {
    const file = session.findings(session.base, disposition);
    const rendered = session.brief(file, "--worktree", session.worktree);
    assert.equal(rendered.status, 0, `the brief renders the Visual QA section for ${disposition}: ${rendered.stderr}`);
    assert.equal(await session.gate(file, rendered.stdout), "", `the handoff gate accepts the body the brief rendered for ${disposition}`);
  }
  assert.match(session.brief(session.findings(session.base, "intended: DT-BOARD-9"), "--worktree", session.worktree).stderr, /DT-BOARD-9, which the session decision table does not hold/,
    "the brief refuses a row the session decision table does not hold");
  assert.match(session.brief(session.findings(session.head), "--worktree", session.worktree).stderr, /whose head is not on the base commit/,
    "the brief refuses a round captured on the session head");
});

test("ISS-14883 AC-7 a later gate run that refuses withdraws the earlier verdict, including a refusal while reading the findings", async (t) => {
  const session = overflowSession(t, { gate: true });
  const file = session.findings(session.base, "intended: DT-BOARD-2");
  session.table("DT-BOARD-2");
  assert.equal(await session.gate(file), "", "the gate verifies the held row");
  assert.equal(laterChecks(session, file).merge, "", "the merge guard accepts what the gate verified");
  session.table("DT-BOARD-3");
  assert.match(await session.gate(file), /DT-BOARD-2, which the session decision table does not hold/, "the gate refuses once the row left the table");
  refusedEverywhere(session, file, "once the gate refused the same findings bytes");
  session.table("DT-BOARD-2");
  assert.equal(await session.gate(file), "", "the gate verifies the row again");
  writeFileSync(path.join(session.worktree, FILE), "board, edited\n");
  assert.match(await session.gate(file), /uncommitted UI changes/, "the gate refuses an uncommitted UI edit while the disposition itself still verifies");
  assert.equal(existsSync(recordPath(file)), false, "that refusal removes the record");
  refusedEverywhere(session, file, "once the gate refused the source for an uncommitted UI edit");
  writeFileSync(path.join(session.worktree, FILE), "board\n");
  assert.equal(await session.gate(file), "", "the gate verifies the committed source again");
  const report = path.join(session.root, "critic-report.json");
  writeFileSync(report, JSON.stringify({ source: { head: session.head }, findings: { ...evidenceFingerprint(file), sha256: "0".repeat(64) } }));
  recordAcceptedCritic(session.worktree, session.head, evidenceFingerprint(report));
  assert.match(await session.gate(file, undefined, { acceptCritic: false }), /changed after the visual-qa-critic accepted/, "the gate refuses findings that differ from the accepted critic report");
  assert.equal(existsSync(recordPath(file)), false, "a refusal while reading the findings removes the record by the findings path");
  session.accept(file);
  refusedEverywhere(session, file, "once the gate refused while reading the findings");
  rmSync(localPlanPaths(session.worktree).decisionTable);
  rmSync(path.join(absoluteGitDir(session.worktree), "vibe-accepted-visual-critic"), { recursive: true, force: true });
  assert.match(await session.gate(file), /cannot be verified without the session decision table/, "the gate never accepts an earlier record in place of the decision table");
});

const LATER = () => new Date(Date.now() + 3_600_000).toISOString();

test("a merge reads the decision table the pull request head was committed with, and needs no gate pass for a finding it accepts", (t) => {
  const session = overflowSession(t, { headDate: LATER() });
  recordBaseline(session.worktree, session.base);
  session.table("DT-BOARD-2");
  for (const disposition of ["intended: DT-BOARD-2", "pre-existing: base-1"]) {
    const file = session.findings(session.base, disposition);
    session.accept(file);
    assert.equal(mergeCheck(session, file), "", `the table and the pull request's base verify ${disposition}`);
  }
  const intended = session.findings(session.base, "intended: DT-BOARD-9");
  session.accept(intended);
  assert.match(mergeCheck(session, intended), /DT-BOARD-9, which the session decision table does not hold/, "a row the table does not hold");
  const undisposed = session.findings(session.base, null);
  session.accept(undisposed);
  assert.match(mergeCheck(session, undisposed), OVERFLOW, "a finding with no acceptance");
  const branchRound = session.findings(session.head);
  recordBaseline(session.worktree, session.head);
  session.accept(branchRound);
  assert.match(mergeCheck(session, branchRound), /whose head is not on the base commit/, "a round taken on the pull request itself");
  const preExisting = session.findings(session.base);
  recordBaseline(session.worktree, session.base);
  session.accept(preExisting);
  assert.match(mergeCheck(session, preExisting, { base: session.older }), /whose head is not on the base commit/, "a round after the pull request's real base");
  assert.match(mergeCheck(session, preExisting, { base: "f".repeat(40) }), /recorded no verdict/, "a base this checkout never fetched proves nothing");
});

test("a table changed after the head commit, a checkout at another commit or no local checkout still needs a gate pass", async (t) => {
  const refused = (session, why, options) => {
    recordBaseline(session.worktree, session.base);
    for (const disposition of ["intended: DT-BOARD-2", "pre-existing: base-1"]) {
      const file = session.findings(session.base, disposition);
      session.accept(file);
      const refusal = mergeCheck(session, file, options);
      assert.match(refusal, OVERFLOW, `${why}: ${disposition}`);
      assert.match(refusal, /recorded no verdict/, `${why}: only the gate can answer for ${disposition}`);
    }
  };
  const changed = overflowSession(t);
  changed.table("DT-BOARD-2");
  refused(changed, "the table changed after the head commit");
  utimesSync(localPlanPaths(changed.worktree).decisionTable, 1, 1);
  refused(changed, "the table's modified time was set back after the head commit");

  // A link or a renamed folder can bring in another table without touching the file's own times.
  for (const swap of [
    (file, other) => { renameSync(file, other); symlinkSync(other, file); },
    (file, other) => { renameSync(path.dirname(file), other); symlinkSync(other, path.dirname(file)); },
  ]) {
    const linked = overflowSession(t, { headDate: LATER() });
    linked.table("DT-BOARD-2");
    swap(localPlanPaths(linked.worktree).decisionTable, path.join(linked.root, "elsewhere"));
    refused(linked, "the table is a link to a file elsewhere");
  }

  const missing = overflowSession(t, { headDate: LATER() });
  refused(missing, "there is no table");

  const moved = overflowSession(t, { headDate: LATER() });
  moved.table("DT-BOARD-2");
  moved.git("commit", "--allow-empty", "-qm", "later work");
  refused(moved, "the checkout moved past the pull request head");

  const remote = overflowSession(t, { headDate: LATER() });
  remote.table("DT-BOARD-2");
  remote.git("remote", "add", "github", "https://github.com/org/example");
  const program = path.join(remote.root, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: {
    remote: { repo: "org/example", branch: "vibe/board", where: "remote", worktree: remote.worktree },
  } }));
  refused(remote, "the head is checked out on another machine", { from: remote.root, environment: { FLEET_HOME: remote.root },
    readRemote: (_from, [command, ...args]) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() });
});
