import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import { parseRunsEvidence, recordHandoffGate } from "./handoff-gate.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { evidenceFingerprint } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { gatePath, handoffGateProblem } = await vibeCore("lib/handoff/scripts/handoff-gate-check.mjs");
import { bindProviderInProcess, seedAlignedDecisionTable } from "../../vibe/scripts/test-fixtures.mjs";
import { passingReviewReceipts } from "./handoff-review-test-fixture.mjs";
import { sessionDecisionTable } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";

// These read live tracker tickets, so they run bound to the ClosedLoop provider (spawned scripts inherit it).
bindProviderInProcess(after);

const passingInventory = { ok: true, blocking: { prBody: true, prEvidence: true } };
const TITLE = "ISS-123, ISS-124: Group header counts";

test("the gate refuses known limits reported for a met criterion without a human ruling", (t) => {
  const { worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const ids = ["AC-1", "ISS-124:AC-1"];
  const report = audit(ids);
  const table = sessionDecisionTable(worktree);
  const row = "| DT-1 | AC-1 | Known limit, safe direction: raw screenshot hashes differ from decoded pixels so the exact reproduced failure still blocks. |\n";
  const refusal = /AC-1: recorded a known limitation while reporting MET/;
  const runScript = (command, args, options) => args[0].endsWith("criteria-audit.mjs") ? spawnSync(command, args, options)
    : { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" };
  const gate = () => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: report,
    matrix: matrix(ids), members: [`ISS-124=${member}`], title: TITLE, review: review(ids) }, { runScript, warn: () => {} });
  const auditText = readFileSync(report, "utf8");
  const tableText = readFileSync(table, "utf8");
  writeFileSync(report, auditText.replace("pnpm test", "Known limitation: exact reproduced failure still blocks"));
  assert.throws(gate, refusal);
  writeFileSync(report, auditText);
  writeFileSync(table, tableText + row);
  assert.throws(gate, refusal);
  const words = "Accept the raw and decoded screenshot mismatch for this change";
  writeFileSync(table, tableText + row.replace(" |\n", ` per ruling "${words}" |\n`));
  const ticketText = readFileSync(ticket, "utf8");
  writeFileSync(ticket, ticketText + `\n- Ruling 2026-12-19 (orchestrator): "${words}"; amends: AC-1\n`);
  assert.throws(gate, refusal);
  writeFileSync(ticket, ticketText + `\n- Ruling 2026-12-19 (operator message: chat): "${words}"; amends: AC-1\n`);
  assert.doesNotThrow(gate);
});

test("AC-14 records the inventory citation in the witness and rechecks its evidence before PR creation", (t) => {
  const { worktree, gitDir, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const ids = ["AC-1", "ISS-124:AC-1"];
  const sessionFile = path.join(gitDir, "vibe-session.json");
  const session = { ...JSON.parse(readFileSync(sessionFile)), liveTicket: "ISS-123", status: "active",
    deliveryPlacement: "Delivery placement: unit ISS-123" };
  writeFileSync(sessionFile, JSON.stringify(session));
  const citation = { path: "package.json", ticket: session.liveTicket, criterion: "AC-1", version: 1,
    source: session.liveTicket, text: "Edit package.json.", disclosure: "Path authorization: `package.json` (ISS-123 AC-1)." };
  writeFileSync(body, "Delivers ISS-123 and ISS-124.\n"); // Criteria 2 and 6: the witness must retain the citation.
  const snapshot = path.join(gitDir, "bound-read.json");
  writeFileSync(snapshot, JSON.stringify({ ticket: session.liveTicket, criterion: citation.text }));
  const inventory = { ...passingInventory, pathCitations: [citation], pathCitationEvidence: [evidenceFingerprint(snapshot)] };
  const runScript = (command, args, options) => args[0].endsWith("criteria-audit.mjs") ? spawnSync(command, args, options)
    : { status: 0, stdout: JSON.stringify(inventory), stderr: "" };
  recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids),
    members: [`ISS-124=${member}`], title: TITLE, review: review(ids) }, { runScript });
  assert.deepEqual(JSON.parse(readFileSync(gatePath(worktree))).pathCitations, [citation]);
  const current = () => handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE });
  assert.equal(current(), null);
  writeFileSync(sessionFile, JSON.stringify({ ...session, liveTicket: "ISS-125" }));
  assert.match(current(), /different or inactive ticket/);
  writeFileSync(sessionFile, JSON.stringify(session));
  writeFileSync(snapshot, "changed ticket");
  assert.match(current(), /path citation evidence changed/);
});

test("ISS-14694 AC-5: at the gate a review's disposition counts only from the registered program's rulings file, which --rulings must name", (t) => {
  const { worktree, gitDir, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const ids = ["AC-1", "ISS-124:AC-1"];
  const words = "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-124 is checked after merge\"\n";
  const [rulings, copy] = ["rulings.md", "copy.md"].map((name) => path.join(gitDir, name));
  for (const file of [rulings, copy]) writeFileSync(file, words);
  const reviewed = review(["AC-1"]);
  writeFileSync(reviewed, JSON.stringify({ ...JSON.parse(readFileSync(reviewed, "utf8")), dispositions: [{ criterion: "ISS-124:AC-1", rulings: "rulings.md", line: 2 }] }));
  const runScript = (command, args, options) => args[0].endsWith("criteria-audit.mjs") ? spawnSync(command, args, options)
    : { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" };
  const program = path.join(gitDir, "fleet", "programs", "example");
  mkdirSync(program, { recursive: true });
  const home = process.env.FLEET_HOME;
  t.after(() => home === undefined ? Reflect.deleteProperty(process.env, "FLEET_HOME") : Object.assign(process.env, { FLEET_HOME: home }));
  process.env.FLEET_HOME = path.join(gitDir, "fleet");
  const cite = (file) => writeFileSync(reviewed, JSON.stringify({ ...JSON.parse(readFileSync(reviewed, "utf8")), dispositions: [{ criterion: "ISS-124:AC-1", rulings: file, line: 2 }] }));
  const run = (named) => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids),
    members: [`ISS-124=${member}`], title: TITLE, review: reviewed, rulings: named }, { runScript });
  const unverified = (named, reason) => {
    assert.match(run(named).criteriaProblems.join("\n"), reason);
    assert.equal(JSON.parse(readFileSync(gatePath(worktree), "utf8")).unitReviewPassed, false);
  };
  for (const named of [undefined, rulings, copy]) {
    if (named) cite(named);
    unverified(named, /disposition refused: .*\(no program is known/);
  }
  const own = path.join(program, "rulings.md");
  writeFileSync(own, words);
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: { w: { worktree } } }));
  for (const [cited, named] of [[rulings, rulings], [own, rulings], [rulings, own], [copy, copy]]) {
    cite(cited);
    unverified(named, /disposition refused: .*\(.* is not the program's rulings file .*example\/rulings\.md\)/);
  }
  cite(own);
  unverified(undefined, /disposition refused: .*Missing authenticated handoff input/);
  run(own);
  const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.equal(witness.unitReviewPassed, true);
  assert.deepEqual(witness.evidence.rulings, evidenceFingerprint(own));
});

test("verifier evidence rejects duplicate importer keys before JSON parsing can overwrite them", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-gate-duplicate-importers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "runs.json");
  writeFileSync(file, '{"qaImpactRequest":{"graphImporters":{"importers":[{"file":"src/a.ts","importers":["src/a.stories.tsx"]}],"importers":[]}}}');
  assert.throws(() => parseRunsEvidence(file), /duplicate JSON key importers/);
  writeFileSync(file, '{"qaImpactRequest":{"graphImporters":{"importers":[{"file":"src/a.ts","importers":["src/a.stories.tsx"]}]}}}');
  assert.equal(parseRunsEvidence(file).qaImpactRequest.graphImporters.importers.length, 1);
  writeFileSync(file, '{"qaImpactRequest":{"graphImporters":{"importers":[],"impor\\u0074ers":[{"file":"src/a.ts","paths":[]}]}}}');
  assert.throws(() => parseRunsEvidence(file), /duplicate JSON key importers/);
});

function fixture(t) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-gate-members-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/unit", worktree]);
  writeFileSync(path.join(worktree, "file.txt"), "base\n");
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  const origin = path.join(gitDir, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", origin]);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ticket: "ISS-123", memberTickets: ["ISS-124"], flagKeys: { surfaces: [] } }));
  seedAlignedDecisionTable(worktree);
  const file = (name, text) => {
    const target = path.join(gitDir, name);
    writeFileSync(target, text);
    return target;
  };
  const receipts = passingReviewReceipts(worktree);
  const met = (id) => `| ${id} | MET | script | pnpm test |\n`;
  writeFileSync(path.join(gitDir, "sessions-web.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  const reviewRows = (ids) => ids.flatMap((criterion) => [
    { criterion, part: "code", verdict: "MET", ref: "file.txt:1" },
    { criterion, part: "visual", verdict: "MET", page: "Sessions", surface: "Web", capture: "sessions-web.png" },
  ]);
  const cells = (ids) => JSON.stringify({ surfaces: ["web"], inputs: ["*"], flags: [], rows: ids.map((criterion) => ({ criterion, surface: "web", input: "*", evidence: "not input-driven: unit test" })) });
  return {
    gitDir,
    worktree,
    receipts,
    body: file("body.md", "Delivers ISS-123 and ISS-124.\n"),
    ticket: file("ticket.md", "- Acceptance criteria:\n  - [ ] Rows reorder\n"),
    member: file("member.md", "- Acceptance criteria:\n  - [ ] The group header shows its count\n"),
    audit: (ids) => file("audit.md", ids.map(met).join("")),
    matrix: (ids) => file("matrix.json", cells(ids)),
    review: (ids) => file("review.json", JSON.stringify({ pages: ["Sessions"], surfaces: ["Web"], listQueries: [], rows: reviewRows(ids) })),
  };
}

test("AC-7 AC-10 handoff warns about missing flag keys and reproduction, and PR creation still refuses them", (t) => {
  const { gitDir, worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const ids = ["AC-1", "ISS-124:AC-1"];
  const runScript = (command, args, options) => args[0].endsWith("criteria-audit.mjs") ? spawnSync(command, args, options)
    : { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" };
  const warnings = [];
  const gate = () => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids),
    members: [`ISS-124=${member}`], title: TITLE, review: review(ids) }, { runScript, warn: (line) => warnings.push(line) });
  const sessionFile = path.join(gitDir, "vibe-session.json");
  gate();
  const current = () => handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE, creatingPullRequest: true });
  assert.equal(current(), null);
  const { flagKeys, ...withoutKeys } = JSON.parse(readFileSync(sessionFile, "utf8"));
  writeFileSync(sessionFile, JSON.stringify(withoutKeys));
  assert.match(current(), /^handoff proof receipts: flag keys: no keys to see the work are recorded/, "PR creation rechecks the proofs");
  gate();
  assert.match(warnings.join("\n"), /^PROOF-MISSING: flag keys: no keys to see the work are recorded/m);
  writeFileSync(sessionFile, JSON.stringify({ ...withoutKeys, flagKeys }));
  writeFileSync(path.join(gitDir, "vibe-proof-receipt.json"), JSON.stringify({ version: 1, kind: { value: "bug-fix", source: "ISS-123 is a bug report" } }));
  gate();
  assert.match(warnings.join("\n"), /^PROOF-MISSING: bug fix: no reproduction receipt/m);
  assert.match(current(), /^handoff proof receipts: bug fix: no reproduction receipt/);
});

test("the gate records criteria findings and runs inventory after the real member audit", (t) => {
  const { gitDir, worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const inventoryArgs = [];
  const warnings = [];
  let auditFailure;
  // The criteria audit runs for real. Only the inventory needs a full repository.
  const runScript = (command, args, options) => {
    if (args[0].endsWith("criteria-audit.mjs")) return auditFailure ?? spawnSync(command, args, options);
    inventoryArgs.push(args);
    return { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" };
  };
  const gate = (members, ids, unitReview) => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket,
    audit: audit(ids), matrix: matrix(ids), members, title: TITLE, review: unitReview }, { runScript, warn: (line) => warnings.push(line) });
  const ids = ["AC-1", "ISS-124:AC-1"];
  for (const [members, audited, reviewed, expected] of [
    [[`ISS-124=${member}`], ["AC-1"], ["AC-1"], /ISS-124:AC-1: not audited/],
    [[], ["AC-1"], ["AC-1"], /member ISS-124 is recorded on the session but has no --member body/],
    [[`ISS-124=${member}`], ids, undefined, /this session delivers a unit .*pass --review/],
    [[`ISS-124=${member}`], ids, ["AC-1"], /GAP ISS-124 AC-1: no visual QA capture for Sessions on Web/],
  ]) {
    warnings.length = 0;
    const result = gate(members, audited, reviewed && review(reviewed));
    assert.match(result.criteriaProblems.join("\n"), expected);
    assertPolicyAdvisory(warnings.join("\n"), "CRITERIA_UNVERIFIED", expected, /update the criteria audit/);
    const saved = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
    assert.deepEqual(saved.criteriaProblems, result.criteriaProblems);
    assert.equal(saved.unitReviewPassed, false);
  }
  assert.equal(inventoryArgs.length, 4);
  const records = readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(entry => entry.code === "CRITERIA_UNVERIFIED");
  assert.equal(records.length, 4, "one record per audit in the target worktree");

  for (const [child, expected] of [
    [{ status: 0, stdout: "not JSON" }, /audit returned unreadable JSON/],
    [{ status: 0, stdout: '{"ok":false}' }, /audit returned an invalid report/],
    [{ status: 2, stderr: "audit child failed" }, /audit failed: audit child failed/],
  ]) {
    auditFailure = child;
    assert.throws(() => gate([`ISS-124=${member}`], ids, review(ids)), expected);
    assert.equal(inventoryArgs.length, 4, "a failed audit operation never reaches inventory");
  }
  auditFailure = undefined;

  assert.equal(gate([`ISS-124=${member}`], ids, review(ids)).criteriaProblems, undefined);
  const lastInventory = inventoryArgs.at(-1);
  assert.ok(lastInventory.includes("--bound-inputs"), "the inventory authenticates all supplied documents");
  const checkedRuns = lastInventory[lastInventory.indexOf("--runs-sha256") + 1];
  assert.match(checkedRuns, /^[0-9a-f]{64}$/, "child inventory receives the fingerprint of the authenticated runs");
  assert.deepEqual(lastInventory.filter((arg, index, all) => all[index - 1] === "--ticket"), [ticket, member], "the inventory reads the member's asks too");
  const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.equal(witness.evidence.members[0].path, member);
  assert.equal(witness.unitReviewPassed, true);
  assert.equal(witness.evidence.review.path, path.join(gitDir, "review.json"));
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), null);
  writeFileSync(member, "- Acceptance criteria:\n  - [ ] The group header shows its count\n  - [ ] A new criterion\n");
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), "handoff member ticket evidence changed");
  writeFileSync(member, "- Acceptance criteria:\n  - [ ] The group header shows its count\n");
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), null);
  const reviewed = readFileSync(path.join(gitDir, "review.json"), "utf8");
  writeFileSync(path.join(gitDir, "review.json"), reviewed.replace("file.txt:1", "file.txt:2"));
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), "handoff review evidence changed");
  writeFileSync(path.join(gitDir, "review.json"), reviewed);
  // vibe-sessions.mjs touch --member-ticket after the gate passed
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ticket: "ISS-123", memberTickets: ["ISS-124", "ISS-125"] }));
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), "the session's member tickets changed since the handoff gate");
});

const noisePrefix = "préflight token=<redacted> ";
const noise = "x".repeat(210);
const auditParseCases = [
  {
    name: "empty audit stdout",
    stdout: "",
    stderr: "audit warning\nsecond line",
    bytes: 0,
    parse: "Captured JSON is empty",
    preview: "",
    stderrPreview: "audit warning",
  },
  {
    name: "two audit documents",
    stdout: "{}\n{}",
    stderr: "",
    bytes: 5,
    parse: "Expected one JSON document in captured output, received 2",
    preview: "{}",
    stderrPreview: "",
  },
  {
    name: "text before the audit document",
    stdout: `préflight token=fixture-secret ${noise}\n{}`,
    stderr: "auth token=stderr-fixture\r\nsecond line",
    bytes: Buffer.byteLength("préflight token=fixture-secret \n{}") + noise.length,
    parse: "Invalid captured JSON at offset 0: incomplete value or trailing output",
    preview: noisePrefix + noise.slice(0, 200 - noisePrefix.length),
    stderrPreview: "auth token=<redacted>",
  },
];

for (const { name, stdout, stderr, bytes, parse, preview, stderrPreview } of auditParseCases) {
  test(`the handoff gate diagnoses ${name}`, t => {
    const { worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
    const ids = ["AC-1", "ISS-124:AC-1"];
    const runScript = (_command, args) => {
      assert.match(args[0], /criteria-audit\.mjs$/);
      return { status: 0, stdout, stderr };
    };
    assert.throws(() => recordHandoffGate({
      worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids),
      members: [`ISS-124=${member}`], title: TITLE, review: review(ids),
    }, { runScript }), {
      message: `acceptance criteria audit returned unreadable JSON: ${parse}`
        + `; stdout (${bytes} bytes), first line: "${preview}"; stderr first line: "${stderrPreview}"`,
    });
    assert.ok(!existsSync(gatePath(worktree)));
  });
}

test("with member tickets the gate needs a PR title while the body names every member", (t) => {
  const { worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const runScript = (command, args, options) => (args[0].endsWith("criteria-audit.mjs") ? spawnSync(command, args, options)
    : { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" });
  const ids = ["AC-1", "ISS-124:AC-1"];
  const gate = (title) => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids), members: [`ISS-124=${member}`], title, review: review(ids) }, { runScript });
  assert.throws(() => gate(undefined), /pass --title so the gate checks the PR names them/);
  gate("ISS-123: Group header counts");
  writeFileSync(body, "Delivers ISS-123 and ISS-1240.\n");
  assert.throws(() => gate("ISS-123, ISS-124: Group header counts"), /the PR body does not name member ticket ISS-124/);
  writeFileSync(body, "Delivers ISS-123 and ISS-124.\n");
  gate("ISS-123, ISS-124: Group header counts");
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, title: TITLE }), null);
});

test("an active session's gate uses the delivery placement from its record", (t) => {
  const { gitDir, worktree, receipts, body, ticket, member, audit, matrix, review } = fixture(t);
  const record = JSON.parse(readFileSync(path.join(gitDir, "vibe-session.json"), "utf8"));
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ...record, status: "active" }));
  const inventoryArgs = [];
  const runScript = (command, args, options) => {
    if (args[0].endsWith("criteria-audit.mjs")) return spawnSync(command, args, options);
    inventoryArgs.push(args);
    return { status: 0, stdout: JSON.stringify(passingInventory), stderr: "" };
  };
  const ids = ["AC-1", "ISS-124:AC-1"];
  const gate = () => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ticket, audit: audit(ids), matrix: matrix(ids),
    members: [`ISS-124=${member}`], title: TITLE, review: review(ids) }, { runScript });
  assert.throws(gate, /record one Delivery placement line/);
  assert.deepEqual(inventoryArgs, [], "nothing runs before the body is final");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ...record, status: "active", deliveryPlacement: "Delivery placement: unit ISS-123\nDelivery placement: unrelated: twice" }));
  assert.throws(gate, /record one Delivery placement line/, "two placement lines are not one");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ...record, status: "active", deliveryPlacement: "Delivery placement: unit ISS-123" }));
  writeFileSync(body, "Delivers ISS-123 and ISS-124.\n");
  gate();
  assert.equal(inventoryArgs.length, 1);
});
