import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { criticCaptureGaps, visualQaFindingsProblems } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { localPlanPaths } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { bindProviderInProcess, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { FILE, overflowEntry as entry, overflowRound as round, recordBaseline, writeCapturePngs } from "./visual-qa-overflow-test-fixture.mjs";

bindProviderInProcess(after);

/** A repository with an older main commit, a base commit and a session head, and a findings directory holding every capture PNG. */
function session(t) {
  const { root, cleanup } = makeHome("vibe-qa-disposition-");
  t.after(cleanup);
  const repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "apps/app"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (text) => {
    writeFileSync(path.join(repo, FILE), text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const older = commit("older\n");
  const base = commit("base\n");
  recordBaseline(repo, base);
  const head = commit("head\n");
  const qa = path.join(root, "qa");
  mkdirSync(qa);
  writeCapturePngs(qa);
  return { repo, git, older, base, head, qa };
}

/** Validate a findings file whose head round has `current` and whose base round has `baseEntries`. */
function check(fixture, current, { baseEntries = [entry("base-far.png")], baseHead = fixture.base, baseCapture = {}, git = fixture.git, base = fixture.base, worktree = null } = {}) {
  const file = path.join(fixture.qa, "findings.json");
  writeFileSync(file, JSON.stringify({ head: fixture.head, findings: [],
    rounds: [round("head-1", fixture.head, "head.png", [current]), round("base-1", baseHead, "base.png", baseEntries, baseCapture)] }));
  return visualQaFindingsProblems(file, fixture.head, git, undefined,
    { paths: [FILE], ...(base ? { base } : {}), decisionTableWorktree: current.disposition?.startsWith("pre-existing:") ? fixture.repo : worktree }).join("\n");
}

test("ISS-14883 AC-7 AC-8 an overflow entry dispositioned pre-existing passes only when the base capture shows it", (t) => {
  const fixture = session(t);
  assert.match(check(fixture, entry("head-far.png")), /unintended overflow at \/board 390x550: #board/, "an undispositioned blocking entry blocks");
  const preExisting = entry("head-far.png", 1200, { disposition: "pre-existing: base-1" });
  assert.equal(check(fixture, preExisting), "", "the base round's capture shows the same blocking entry, so it passes");
  assert.match(check(fixture, preExisting, { baseEntries: [] }), /unintended overflow.*#board.*pre-existing/, "a base capture without the entry does not verify");
  assert.match(check(fixture, preExisting, { baseEntries: [entry("base-far.png", 1200, { path: "#other" })] }), /unintended overflow.*pre-existing/,
    "an entry at another path is not the same entry");
  assert.match(check(fixture, preExisting, { baseEntries: [entry("base-far.png", 1200, { blocking: false })] }), /unintended overflow.*pre-existing/,
    "a base entry that did not block is not the same blocking entry");
  assert.match(check(fixture, preExisting, { baseCapture: { target: "/boards" } }), /does not show the same blocking entry/, "a base capture of another target does not verify");
  assert.match(check(fixture, preExisting, { baseCapture: { width: 1280, height: 800 } }), /does not show the same blocking entry/, "a base capture at another viewport does not verify");
  assert.match(check(fixture, preExisting, { baseEntries: [entry("base-far.png", 1200, { scrollWidth: "1200" })] }), /does not show the same blocking entry/,
    "a malformed base entry does not verify");
  assert.match(check(fixture, preExisting, { baseEntries: [entry("missing-far.png")] }), /does not show the same blocking entry/,
    "a base entry without its far-end capture does not verify");
  assert.match(check(fixture, preExisting, { baseHead: fixture.head }), /unintended overflow.*pre-existing/, "a round on the session head is not the base");
  assert.match(check(fixture, entry("head-far.png", 1300, { disposition: "pre-existing: base-1" })), /unintended overflow.*pre-existing/,
    "overflow wider than the base's is not the same entry");
  assert.match(check(fixture, preExisting, { base: null }), /unintended overflow.*#board.*cannot be verified without the repository and its base commit/, "without a base commit it cannot verify");
  assert.match(check(fixture, preExisting, { git: null }), /unintended overflow.*#board.*cannot be verified without the repository and its base commit/, "without the repository it cannot verify");
});

test("ISS-14883 AC-7 AC-8 a missing or unverifiable overflow citation stays blocked; an intended one passes only when the decision table holds it", (t) => {
  const fixture = session(t);
  const table = localPlanPaths(fixture.repo).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "# Table\n\n| ID | Criterion |\n| --- | --- |\n| AC-7 | designed rails scroll |\n\n| Row ID | Outcome |\n| --- | --- |\n| DT-BOARD-2 | the board rail scrolls by design |\n");
  const intended = (citation, worktree = fixture.repo) => check(fixture, entry("head-far.png", 1200, { disposition: citation }), { worktree });
  assert.match(intended("intended: DT-BOARD-2", null), /unintended overflow.*#board.*intended/, "without the session decision table it cannot verify");
  assert.equal(intended("intended: DT-BOARD-2"), "", "a decision-table row the table holds verifies");
  assert.equal(intended("intended: AC-7"), "", "a ticket criterion the table holds verifies");
  assert.match(intended("intended: DT-BOARD-9"), /unintended overflow.*intended/, "a row the table does not hold does not verify");
  for (const citation of ["intended:", "pre-existing:", "pre-existing: missing-round", "designed: DT-BOARD-2", "intended: Board"]) {
    assert.match(intended(citation), /unintended overflow at \/board 390x550: #board/, `${citation} stays blocked`);
  }
  const blankFarEnd = entry("head-far.png", 1200, { disposition: "intended: DT-BOARD-2", farEndCoverage: { height: 550, bands: 8, filled: [0] } });
  assert.match(check(fixture, blankFarEnd, { worktree: fixture.repo }), /blank far-end viewport/, "a disposition never clears a blank far end");
});

test("ISS-16244 a critic is told only the gaps a capture can still fix, never a citation the handoff gate checks later", (t) => {
  const fixture = session(t);
  fixture.git("update-ref", "refs/remotes/origin/main", fixture.base);
  fixture.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const table = localPlanPaths(fixture.repo).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "# Table\n\n| Row ID | Outcome |\n| --- | --- |\n| DT-BOARD-2 | the board rail scrolls by design |\n");
  const gaps = (disposition) => {
    check(fixture, entry("head-far.png", 1200, { disposition }));
    return criticCaptureGaps(path.join(fixture.qa, "findings.json"), fixture.repo, fixture.head, fixture.git).join("\n");
  };
  assert.equal(gaps("intended: AC-7"), "", "the gate checks the ticket's criterion");
  assert.match(gaps("intended: DT-BOARD-9"), /unintended overflow.*DT-BOARD-9/, "a row the table does not hold is still named");
  assert.match(gaps(undefined), /unintended overflow/);
});

test("ISS-14883 AC-7 AC-8 a pre-existing round on an older main commit verifies only when it shows the same entry, since the main baseline is never retaken", (t) => {
  const fixture = session(t);
  recordBaseline(fixture.repo, fixture.older);
  const preExisting = entry("head-far.png", 1200, { disposition: "pre-existing: base-1" });
  assert.equal(check(fixture, preExisting, { baseHead: fixture.older }), "", "a baseline round on an ancestor of the base that shows the same blocking entry verifies");
  assert.match(check(fixture, preExisting, { baseHead: fixture.older, baseEntries: [] }), /does not show the same blocking entry/,
    "a baseline round on an ancestor of the base that does not show the entry stays blocked");
});

test("ISS-14883 AC-7 AC-8 an intended disposition never cites a Current Code row of the decision table", (t) => {
  const fixture = session(t);
  const table = localPlanPaths(fixture.repo).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "# Table\n\n### Board\n\n#### Current Code\n\n| ID | Outcome |\n| --- | --- |\n| DT-BOARD-C1 | the rail overflows today |\n\n"
    + "#### Intended Change\n\n| ID | Outcome |\n| --- | --- |\n| DT-BOARD-2 | the board rail scrolls by design |\n");
  const intended = (citation) => check(fixture, entry("head-far.png", 1200, { disposition: citation }), { worktree: fixture.repo });
  assert.match(intended("intended: DT-BOARD-C1"), /DT-BOARD-C1, which the session decision table does not hold/, "a Current Code row describes today's behavior, not a design");
  assert.equal(intended("intended: DT-BOARD-2"), "", "an Intended Change row still verifies");
});

test("ISS-14883 AC-7 an intended disposition reads the decision table the handoff gate reads, the untracked worktree copy included", (t) => {
  const fixture = session(t);
  // A session bound to no provider keeps its table under the git directory, so only there can a worktree copy differ.
  writeFileSync(path.join(fixture.repo, ".git/vibe-session.json"), JSON.stringify({ provider: { state: "none" } }));
  const table = localPlanPaths(fixture.repo).decisionTable;
  const copy = path.join(fixture.repo, ".closedloop-ai/decision-tables", path.basename(table));
  const row = (id) => `# Table\n\n| Row ID | Outcome |\n| --- | --- |\n| ${id} | designed |\n`;
  for (const [file, id] of [[table, "DT-BOARD-2"], [copy, "DT-BOARD-3"]]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, row(id));
  }
  const intended = (citation) => check(fixture, entry("head-far.png", 1200, { disposition: citation }), { worktree: fixture.repo });
  assert.equal(intended("intended: DT-BOARD-3"), "", "the copy of a writer refused writes under the git directory is the session's table");
  assert.match(intended("intended: DT-BOARD-2"), /does not hold/, "and the one under the git directory is then not read");
  fixture.git("add", "-f", copy);
  assert.equal(intended("intended: DT-BOARD-2"), "", "a tracked copy never counts");
  assert.match(intended("intended: DT-BOARD-3"), /does not hold/);
});

/** Validate a real findings file against recorded capture IDs, using the runtime sidecar for each PNG. */
function verifyRuntimeCitation(fixture, captures, citation, currentRuntime, baseRuntime = currentRuntime) {
  const ticket = "ISS-123";
  writeFileSync(path.join(fixture.repo, ".git/vibe-captures", ticket + ".json"), JSON.stringify({ ticket, version: 1, captures }));
  const current = round("head-1", fixture.head, "head.png", [entry("head-far.png", 1200, { disposition: "pre-existing: " + citation })]);
  const before = round(citation, fixture.base, "base.png", [entry("base-far.png")]);
  for (const [item, runtime] of [[current, currentRuntime], [before, baseRuntime]]) {
    item.runtime = runtime;
    const capture = item.captures[0];
    capture.surface = runtime === "electron" ? "Desktop" : "Web";
    const file = path.join(fixture.qa, capture.png);
    writeFileSync(file + ".runtime.json", JSON.stringify({ runtime, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") }));
  }
  const file = path.join(fixture.qa, "findings.json");
  writeFileSync(file, JSON.stringify({ head: fixture.head, findings: [], rounds: [current, before] }));
  return visualQaFindingsProblems(file, fixture.head, fixture.git, undefined,
    { paths: [FILE], base: fixture.base, decisionTableWorktree: fixture.repo }).join("\n");
}

test("ISS-16244 F-1 and F-6 accept both Web and Desktop completed main baselines", (t) => {
  const fixture = session(t);
  const captures = ["web", "electron"].map(runtime => ({ id: runtime + "-main", sha: fixture.base, runtime, status: "ok", main: true }));
  for (const runtime of ["web", "electron"]) {
    assert.equal(verifyRuntimeCitation(fixture, captures, runtime + "-main", runtime), "", runtime + " cites its own baseline");
  }
});

test("ISS-16244 F-2 and F-6 reject a Web citation for a Desktop finding with identical overflow", (t) => {
  const fixture = session(t);
  const captures = [{ id: "web-main", sha: fixture.base, runtime: "web", status: "ok", main: true }];
  assert.match(verifyRuntimeCitation(fixture, captures, "web-main", "electron", "web"), /cites web round web-main for runtime electron/);
  assert.match(verifyRuntimeCitation(fixture, captures, "web-main", "electron"), /different runtime in the capture ledger/);
});

test("ISS-16244 F-3 and F-6 reject unrecorded or ineligible rounds and mismatched ledger heads", (t) => {
  const fixture = session(t);
  const known = { id: "desktop-main", sha: fixture.base, runtime: "electron", status: "ok", main: true };
  const captures = [known, { ...known, id: "running", status: "running" }, { ...known, id: "failed", status: "failed" },
    { ...known, id: "branch", main: false }, { ...known, id: "wrong-head", sha: fixture.older }];
  for (const id of ["unrecorded", "running", "failed", "branch", "wrong-head"]) {
    assert.match(verifyRuntimeCitation(fixture, captures, id, "web"), /not the ticket's recorded main baseline/, id);
  }
  captures.push({ ...known, id: "unrecorded", runtime: "web" });
  assert.equal(verifyRuntimeCitation(fixture, captures, "unrecorded", "web"), "", "registering that same Web round on main makes it eligible");
});
