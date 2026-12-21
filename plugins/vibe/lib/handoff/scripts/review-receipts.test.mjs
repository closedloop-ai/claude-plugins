import { realpathSync } from "node:fs";
import { reviewBrief } from "./review-context-test-support.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { captureNativeReviewReceipt, captureReviewReceipt, publicationReviewProblems, REVIEW_ROLES, reviewReceiptProblems, verifiedReviewModel } from "./review-receipts.mjs";
import { finalMarker } from "../../fleet-orchestrator/scripts/helpers.mjs";
import { evidenceFingerprint } from "./handoff-evidence.mjs";
import { beginReviewPass, claimReviewMember } from "./code-review-pass.mjs";
import { gatePath, handoffGateProblem, memberNameProblems, mergeabilityProblem } from "../../handoff/scripts/handoff-gate-check.mjs";
import { recordHandoffGate } from "../../../../vibe/skills/handoff/scripts/handoff-gate.mjs";
import { LoadBasis, loadedSkillEvidence } from "../../vibe/scripts/loaded-skill.mjs";
import { vibeRoot } from "../../../shared/vibe-install.mjs";
import { seedAlignedDecisionTable } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { reviewFixture } from "./codex-reviewer-test-support.mjs";
import { acceptManagedReviewer, runManagedReviewer } from "./codex-review-runtime.mjs";

async function finalizedCapture(t, finalBody) {
  const fixture = reviewFixture(t, { finalBody });
  const { input, client, runtimeRead } = fixture;
  const { report } = await runManagedReviewer(input, async () => client);
  const outFile = path.join(path.dirname(report), "receipt.json");
  return { ...fixture, outFile, accept: () => acceptManagedReviewer({ ...input, report }, runtimeRead) };
}

test("native capture normalizes nested findings before recording receipts", async t => {
  const finding = { id: "F1", blocking: false, evidence: "The oak list omits empty values." };
  const fixture = await finalizedCapture(t, ({ findings, ...result }) => JSON.stringify({ ...result, data: { findings: [finding] } }));
  const board = ["board.md", "board.json"].map(name => path.join(fixture.input.orchDir, name));
  const markers = board.map((file, index) => { writeFileSync(file, JSON.stringify({ marker: index })); return evidenceFingerprint(file); });
  const { receipt } = await fixture.accept();
  const saved = JSON.parse(readFileSync(receipt, "utf8"));
  assert.deepEqual(saved.findings, [finding]);
  assert.deepEqual(reviewReceiptProblems([saved], saved.source, { roles: [saved.role] }), {
    problems: [], findings: [{ ...finding, role: saved.role }],
  });
  assert.deepEqual(board.map(file => evidenceFingerprint(file)), markers);
});

test("a native receipt uses launch identity when the reviewer copies a shortened hash", async t => {
  const fixture = reviewFixture(t, { finalBody: result => {
    const launch = fixture.readHelper();
    return JSON.stringify({ ...result, runtime: "codex", role: fixture.input.role, workerId: launch.workerId,
      source: { ...launch.source, diffSha256: launch.source.diffSha256.slice(2) },
      completion: { sessionId: launch.workerId, turnId: "turn-1", status: "completed" } });
  } });
  const { input, client, runtimeRead } = fixture;
  const { report, deliverable } = await runManagedReviewer(input, async () => client);
  const { receipt } = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  const saved = JSON.parse(readFileSync(receipt, "utf8"));
  const [body, marker] = readFileSync(deliverable, "utf8").split("\n");
  assert.equal(JSON.parse(body).source.diffSha256.length, 62);
  assert.match(marker, /^FINAL [a-f0-9-]{36}$/);
  assert.deepEqual(saved.source, fixture.readHelper().source);
  assert.equal(saved.workerId, "thread-1");
  assert.equal(saved.sessionId, "thread-1");
  assert.equal(saved.requestId, "turn-1");
  assert.deepEqual(reviewReceiptProblems([saved], saved.source, { roles: [input.role] }).problems, []);
});

test("a native receipt refuses stale launch source even when the reviewer names the current tree", async t => {
  const fixture = reviewFixture(t, { finalBody: result => {
    writeFileSync(path.join(fixture.input.worktree, "orchard.txt"), "changed after reviewer launch\n");
    return JSON.stringify({ ...result, source: sourceIdentity(fixture.input.worktree) });
  } });
  const { input, client, runtimeRead } = fixture;
  const { report } = await runManagedReviewer(input, async () => client);
  await assert.rejects(acceptManagedReviewer({ ...input, report }, runtimeRead), /registered review source differs from the current source/);
  assert.equal(existsSync(path.join(path.dirname(report), "receipt.json")), false);
});

test("native capture names missing findings before writing evidence", async t => {
  const fixture = await finalizedCapture(t, ({ findings, ...result }) => JSON.stringify(result));
  await assert.rejects(fixture.accept(), /findings: expected an array of objects; got missing/);
  assert.equal(existsSync(fixture.outFile), false);
  assert.equal(existsSync(fixture.outFile + ".runtime.json"), false);
});

test("native capture reports the received shape of object-valued tool claims", async t => {
  const fixture = await finalizedCapture(t, result => JSON.stringify({ ...result, observedToolCalls: {
    graph: ["Inspected the tree."], repository: ["Read the orchard manifest."],
  } }));
  await assert.rejects(fixture.accept(), /observedToolCalls: expected an array of strings; got object/);
  assert.equal(existsSync(fixture.outFile), false);
  assert.equal(existsSync(fixture.outFile + ".runtime.json"), false);
});

test("native reviewer advertises string-array tool claims and accepts prose without trusting it", async t => {
  const fixture = await finalizedCapture(t, result => JSON.stringify({ ...result,
    observedToolCalls: ["Looked up an orchard symbol and read its call sites."],
  }));
  const prompt = fixture.calls.find(([method]) => method === "turn/start")[1].input[0].text;
  assert.match(prompt, /findings as an array of finding objects and observedToolCalls as an array of strings/);
  const { receipt } = await fixture.accept();
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")).graphCalls, ["mcp__test_graph__code_symbols"]);
});

test("failed receipt publication rolls back runtime evidence so the accepted turn can retry", async t => {
  const fixture = await finalizedCapture(t, JSON.stringify);
  writeFileSync(fixture.outFile, "{}");
  await assert.rejects(fixture.accept(), /existing native evidence differs/);
  assert.equal(readFileSync(fixture.outFile, "utf8"), "{}");
  assert.equal(existsSync(fixture.outFile + ".runtime.json"), false);
  assert.equal(fixture.readHelper().runtimeEvidence, undefined);
  rmSync(fixture.outFile);
  assert.equal((await fixture.accept()).receipt, fixture.outFile);
  assert.ok(fixture.readHelper().runtimeEvidence);

  const finding = { id: "F1", blocking: false, evidence: "The oak list omits empty values." };
  const legacy = await finalizedCapture(t, ({ findings, ...result }) => JSON.stringify({ ...result, data: { findings: [finding] } }));
  const { receipt } = await legacy.accept();
  const ledgerFile = path.join(legacy.input.orchDir, "helpers.json");
  const ledger = JSON.parse(readFileSync(ledgerFile, "utf8"));
  const owner = ledger[legacy.input.helper];
  const { runtimeEvidence } = owner;
  delete owner.runtimeEvidence;
  delete owner.reviewReceipt;
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  const stranded = JSON.parse(readFileSync(receipt, "utf8"));
  delete stranded.findings;
  writeFileSync(receipt, JSON.stringify(stranded));
  assert.equal((await legacy.accept()).receipt, receipt);
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")).findings, [finding]);
  assert.deepEqual(legacy.readHelper().runtimeEvidence, runtimeEvidence);
  assert.deepEqual(legacy.readHelper().reviewReceipt, evidenceFingerprint(receipt));
});

test("an identical on-disk receipt is linked and its published fingerprint stays immutable", async t => {
  const fixture = await finalizedCapture(t, JSON.stringify);
  const { receipt } = await fixture.accept();
  const ledgerFile = path.join(fixture.input.orchDir, "helpers.json");
  const ledger = JSON.parse(readFileSync(ledgerFile, "utf8"));
  const owner = ledger[fixture.input.helper];
  const fingerprint = owner.reviewReceipt;
  delete owner.reviewReceipt;
  delete owner.runtimeEvidence;
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  await fixture.accept();
  assert.deepEqual(fixture.readHelper().reviewReceipt, fingerprint);
  const before = readFileSync(receipt, "utf8");
  const reformatted = JSON.stringify(JSON.parse(before));
  writeFileSync(receipt, reformatted);
  await assert.rejects(fixture.accept(), /Evidence changed.*receipt\.json/);
  assert.equal(readFileSync(receipt, "utf8"), reformatted);
});

/** A Claude launcher's result and graph-using trace for one review role, written into `dir`. */
function writeLauncherOutput(dir, prefix, { worktree, source, role, index }) {
  const sessionId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
  const tracePath = path.join(dir, `${prefix}${role}.jsonl`);
  writeFileSync(tracePath, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__closedloop_graph__code_symbols" }] } })}\n${JSON.stringify({ type: "result", session_id: sessionId })}\n`);
  const resultFile = path.join(dir, `${prefix}${role}-result.json`);
  const output = { runtime: "claude", agentName: role, status: "DONE", sessionId, requestId: `${prefix}${index}`, tracePath, worktree: realpathSync(worktree), source,
    graphToolAliases: ["mcp__closedloop_graph__code_symbols"], data: { findings: [] } };
  writeFileSync(resultFile, JSON.stringify(output));
  return { resultFile, output };
}

function gateReceipts(worktree) {
  const source = sourceIdentity(worktree);
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  return REVIEW_ROLES.map((role, index) => {
    const { resultFile } = writeLauncherOutput(gitDir, "stack-", { worktree, source, role, index });
    const outFile = path.join(gitDir, `stack-${role}-receipt.json`);
    captureReviewReceipt({ worktree, resultFile, outFile, role });
    return outFile;
  });
}

test("review receipts require launcher identity and keep missing graph evidence advisory", (t) => {
  const worktree = mkdtempSync(path.join(tmpdir(), "review-receipts-"));
  execFileSync("git", ["init", "-q", "-b", "vibe/example", worktree]);
  writeFileSync(path.join(worktree, "app.txt"), "source\n");
  execFileSync("git", ["-C", worktree, "add", "."]);
  execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base"]);
  const source = sourceIdentity(worktree);
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const receipts = REVIEW_ROLES.map((role, index) => {
    const sessionId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const tracePath = path.join(gitDir, `${role}.jsonl`);
    writeFileSync(tracePath, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__closedloop_graph__code_symbols" }] } })}\n${JSON.stringify({ type: "result", session_id: sessionId })}\n`);
    const resultFile = path.join(gitDir, `${role}-result.json`);
    const output = { runtime: "claude", agentName: role, status: "DONE", sessionId, requestId: `r-${index}`, tracePath, worktree: realpathSync(worktree), source,
      graphToolAliases: ["mcp__closedloop_graph__code_symbols"], data: { findings: [] } };
    writeFileSync(resultFile, JSON.stringify(output));
    const outFile = path.join(gitDir, `${role}-receipt.json`);
    captureReviewReceipt({ worktree, resultFile, outFile, role });
    if (index === 0) {
      const sibling = path.join(gitDir, "sibling-checkout");
      execFileSync("git", ["-C", worktree, "worktree", "add", "--detach", "-q", sibling, "HEAD"]);
      assert.equal(sourceIdentity(sibling).treeSha256, source.treeSha256);
      assert.throws(() => captureReviewReceipt({ worktree: sibling, resultFile, outFile, role }), /launcher worktree differs/);
    }
    return { outFile, resultFile, tracePath, output };
  });
  const saved = () => receipts.map(item => JSON.parse(readFileSync(item.outFile, "utf8")));
  assert.deepEqual(reviewReceiptProblems(saved(), source), { problems: [], findings: [] });
  assert.match(reviewReceiptProblems(saved().map((receipt, index) => index === 1 ? { ...receipt, runtime: "codex" } : receipt), source).problems.join(), /Codex review requires an accepted native FINAL receipt/);
  writeFileSync(receipts[1].resultFile, JSON.stringify({ ...receipts[1].output, runtime: "codex" }));
  assert.throws(() => captureReviewReceipt({ worktree, resultFile: receipts[1].resultFile, outFile: receipts[1].outFile, role: REVIEW_ROLES[1] }), /launcher result needs matching role/, "hand-written Codex launcher JSON cannot reach handoff");
  writeFileSync(receipts[1].resultFile, JSON.stringify(receipts[1].output));
  writeFileSync(receipts[1].tracePath, `${JSON.stringify({ type: "result", session_id: receipts[1].output.sessionId })}\n`);
  writeFileSync(receipts[1].resultFile, JSON.stringify({ ...receipts[1].output, graphToolAliases: [] }));
  captureReviewReceipt({ worktree, resultFile: receipts[1].resultFile, outFile: receipts[1].outFile, role: REVIEW_ROLES[1] });
  assert.deepEqual(reviewReceiptProblems(saved(), source), { problems: [], findings: [] }, "provider-off has no graph-call requirement");
  const verifier = receipts.find(item => item.output.agentName === "vibe-verify-worker");
  for (const unmatched of [true, undefined]) {
    const question = { kind: "QUESTION", contradicts: "a paraphrase", question: "Which label does mobile use?", ...(unmatched ? { unmatched } : {}) };
    writeFileSync(verifier.resultFile, JSON.stringify({ ...verifier.output, data: { findings: [], questions: [question] } }));
    captureReviewReceipt({ worktree, resultFile: verifier.resultFile, outFile: verifier.outFile, role: "vibe-verify-worker" });
    const { problems } = reviewReceiptProblems(saved(), source);
    assert.deepEqual(problems, [], "the orchestrator decides how to handle the reviewer’s question");
  }
  writeFileSync(verifier.resultFile, JSON.stringify({ ...verifier.output,
    data: { findings: [{ id: "N1", blocking: false, evidence: "informational note" }] } }));
  assert.doesNotThrow(() => captureReviewReceipt({ worktree, resultFile: verifier.resultFile, outFile: verifier.outFile, role: "vibe-verify-worker" }),
    "a nonblocking note does not invalidate an otherwise clean receipt");
  writeFileSync(verifier.resultFile, JSON.stringify({ ...verifier.output, data: { findings: [{ id: "V1", blocking: true, evidence: "claimed check failed" }] } }));
  assert.equal(captureReviewReceipt({ worktree, resultFile: verifier.resultFile, outFile: verifier.outFile, role: "vibe-verify-worker" }).findings[0].blocking, true);
  writeFileSync(verifier.resultFile, JSON.stringify(verifier.output));
  assert.match(reviewReceiptProblems(saved().slice(1), source).problems.join(), /guardrails.*exactly one/);
  writeFileSync(receipts[0].resultFile, JSON.stringify({ ...receipts[0].output, data: { findings: [{ id: "F1", blocking: true, evidence: "assertion flipped" }] } }));
  assert.equal(captureReviewReceipt({ worktree, resultFile: receipts[0].resultFile, outFile: receipts[0].outFile, role: REVIEW_ROLES[0] }).findings[0].blocking, true);
  // Receipts verify the launcher output copies kept beside them, so a change after capture is made to those copies.
  writeFileSync(saved()[0].result.path, "{}\n");
  assert.match(reviewReceiptProblems(saved(), source).problems.join(), /launcher output or trace changed/);
  writeFileSync(receipts[0].resultFile, JSON.stringify(receipts[0].output));
  writeFileSync(receipts[0].tracePath, `${JSON.stringify({ type: "result", session_id: receipts[0].output.sessionId })}\n`);
  writeFileSync(saved()[0].result.path, readFileSync(receipts[0].resultFile));
  writeFileSync(saved()[0].trace.path, readFileSync(receipts[0].tracePath));
  assert.match(reviewReceiptProblems(saved(), source).problems.join(), /launcher output or trace changed/);
  const warning = t.mock.method(process.stderr, "write", () => true);
  const args = { worktree, resultFile: receipts[0].resultFile, outFile: receipts[0].outFile, role: REVIEW_ROLES[0] };
  const receipt = captureReviewReceipt(args);
  assert.equal(receipt.graphStatus, "missing");
  assert.match(receipt.reviewWarnings.join(), /no graph call/);
  assert.deepEqual(reviewReceiptProblems(saved(), source).problems, []);
  assert.ok(warning.mock.calls.some(({ arguments: [line] }) => line.includes("Warning [GRAPH_EVIDENCE_REQUIRED]")));
  assert.match(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8"), /GRAPH_EVIDENCE_REQUIRED/);
  writeFileSync(receipts[0].tracePath, JSON.stringify({ type: "result", session_id: "a-different-session" }));
  assert.throws(() => captureReviewReceipt(args), /trace completion identity differs/);
  rmSync(receipts[0].tracePath);
  assert.throws(() => captureReviewReceipt(args), /ENOENT/);
});

/** A committed worktree and a capture of each review role whose launcher output lives in `scratch`, outside it. */
function scratchReceipts(prefix, { branchCommit = false } = {}) {
  const worktree = mkdtempSync(path.join(tmpdir(), prefix));
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com",
    "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/example", worktree]);
  writeFileSync(path.join(worktree, "app.txt"), "source\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  if (branchCommit) git("commit", "--allow-empty", "-qm", "branch change");
  const source = sourceIdentity(worktree);
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const scratch = mkdtempSync(path.join(tmpdir(), `${prefix}scratch-`));
  const roles = REVIEW_ROLES.map((role, index) => {
    const { resultFile, output } = writeLauncherOutput(scratch, "s-", { worktree, source, role, index });
    const outFile = path.join(gitDir, `${role}-receipt.json`);
    return { role, resultFile, outFile, output, receipt: captureReviewReceipt({ worktree, resultFile, outFile, role }) };
  });
  return { worktree, source, gitDir, scratch, roles, base, git };
}

/** Capture a team on a branch commit so tests can advance or rewrite it. */
function teamReceipts(t, prefix) {
  const { worktree, scratch, roles, source, base, git } = scratchReceipts(prefix, { branchCommit: true });
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const pass = beginReviewPass({ worktree, base, team: true });
  const receipts = roles.map(({ role, output, resultFile, outFile }) => {
    claimReviewMember(worktree, pass.file, role, output.requestId);
    writeFileSync(resultFile, JSON.stringify({ ...output, reviewPass: pass.file }));
    return captureReviewReceipt({ worktree, resultFile, outFile, role });
  });
  return { worktree, base, source, receipts, git };
}

test("AC-1 AC-2 AC-3 an older launcher result without a worktree passes on matching identity; a present, different worktree is still refused", () => {
  const { worktree, source, gitDir, roles } = scratchReceipts("review-receipts-skew-");
  const [first, ...rest] = roles;
  const legacyFile = path.join(gitDir, "legacy-result.json");
  const withResult = (output) => {
    writeFileSync(legacyFile, JSON.stringify(output));
    return [{ ...first.receipt, result: evidenceFingerprint(legacyFile) }, ...rest.map((item) => item.receipt)];
  };
  const { worktree: _dropped, ...older } = first.output;
  assert.deepEqual(reviewReceiptProblems(withResult(older), source).problems, [],
    "AC-1: a result written before launchers recorded the worktree is accepted on its receipt's worktree when tree, session and request match");
  assert.match(reviewReceiptProblems(withResult({ ...older, requestId: "another-request" }), source).problems.join(), /completion identity differs/,
    "an older result that does not match its receipt still fails");
  const sibling = path.join(gitDir, "sibling-checkout");
  execFileSync("git", ["-C", worktree, "worktree", "add", "--detach", "-q", sibling, "HEAD"]);
  assert.match(reviewReceiptProblems(withResult({ ...first.output, worktree: realpathSync(sibling) }), source).problems.join(),
    /vibe-guardrails-reviewer: launcher worktree differs from receipt/, "AC-2: a present worktree that differs is still refused");

  writeFileSync(first.resultFile, JSON.stringify(older));
  assert.throws(() => captureReviewReceipt({ worktree, resultFile: first.resultFile, outFile: first.outFile, role: first.role }),
    /older launcher.*relaunch/, "capturing a new receipt from an older result names the version skew and says to relaunch");
});

test("ISS-15864 captures a completed Claude reviewer on its launch tree after a writer edit", (t) => {
  const { worktree, source, scratch, roles } = scratchReceipts("review-receipts-late-");
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const pass = beginReviewPass({ worktree, base: source.head, team: true });
  for (const { role, output, resultFile } of roles) {
    claimReviewMember(worktree, pass.file, role, output.requestId);
    writeFileSync(resultFile, JSON.stringify({ ...output, reviewPass: pass.file }));
  }
  writeFileSync(path.join(worktree, "app.txt"), "writer changed the source\n");
  const receipts = roles.map(({ resultFile, outFile, role }) => captureReviewReceipt({ worktree, resultFile, outFile, role }));
  const [receipt] = receipts;
  assert.deepEqual(receipt.source, source);
  assert.equal(receipt.reviewPass, pass.file);
  const options = { worktree, roles: [receipt.role] };
  const current = sourceIdentity(worktree);
  assert.deepEqual(reviewReceiptProblems([receipt], source, options).problems, []);
  assert.match(reviewReceiptProblems([receipt], current, options).problems.join(),
    new RegExp(`review covers tree ${source.treeSha256}; changes since`));
  assert.deepEqual(publicationReviewProblems(worktree, receipts, current, { base: source.head }), []);
});

test("publication explains when the reviewed head left the branch history", t => {
  const { worktree, base, source, receipts, git } = teamReceipts(t, "rewritten-review-");
  git("commit", "--amend", "--allow-empty", "-qm", "rewritten change");
  const current = sourceIdentity(worktree);
  assert.notEqual(current.head, source.head);
  assert.equal(current.treeSha256, source.treeSha256, "an identical tree does not restore the recorded ancestry");
  assert.match(publicationReviewProblems(worktree, receipts, current, { base }).join("\n"),
    new RegExp(`Review pass 1 .*reviewed head ${source.head} is outside the current branch history; recover the reviewed branch`));
});

test("publication names every missing or invalid member receipt and how to repair it", t => {
  const { worktree, base, source, receipts } = teamReceipts(t, "missing-review-");
  const [missing, damaged, ...others] = receipts;
  writeFileSync(damaged.trace.path, "changed after capture\n");
  const warnings = publicationReviewProblems(worktree, [damaged, ...others], source, { base }).join("\n");
  assert.match(warnings, new RegExp(`Review pass 1 .* ${missing.role}: no usable receipt.*saved FINAL or launcher result`));
  assert.match(warnings, new RegExp(`Review pass 1 .* ${damaged.role}: launcher output or trace changed.*supply the original verified receipt`));
  assert.doesNotMatch(warnings, /complete one code review team pass/i);
});

test("AC-7 receipt capture keeps each launcher output in the session's git directory, so a deleted scratch output still verifies", () => {
  const { worktree, source, gitDir, scratch, roles } = scratchReceipts("review-receipts-kept-");
  for (const { receipt, outFile } of roles) {
    for (const kept of [receipt.result, receipt.trace]) {
      assert.equal(path.dirname(kept.path), realpathSync(path.dirname(outFile)), "the copy sits next to its receipt");
      assert.ok(kept.path.startsWith(realpathSync(gitDir) + path.sep), "inside the session's git directory");
    }
  }
  // A receipt written outside the git directory (a pull request takeover) keeps its copies in the git directory itself.
  const outside = mkdtempSync(path.join(tmpdir(), "review-receipts-kept-out-"));
  const away = captureReviewReceipt({ worktree, resultFile: roles[0].resultFile, outFile: path.join(outside, "receipt.json"), role: roles[0].role });
  for (const kept of [away.result, away.trace]) assert.equal(path.dirname(kept.path), realpathSync(gitDir), "a receipt outside the git directory keeps its copies there");
  const sibling = path.join(outside, "sibling", "receipt.json");
  mkdirSync(path.dirname(sibling));
  const other = writeLauncherOutput(scratch, "other-", { worktree, source, role: roles[0].role, index: 7 });
  const second = captureReviewReceipt({ worktree, resultFile: other.resultFile, outFile: sibling, role: roles[0].role });
  assert.notEqual(second.result.path, away.result.path);
  assert.notEqual(second.trace.path, away.trace.path);
  rmSync(scratch, { recursive: true, force: true });
  const saved = roles.map(({ outFile }) => JSON.parse(readFileSync(outFile, "utf8")));
  assert.deepEqual(reviewReceiptProblems(saved, source), { problems: [], findings: [] }, "scratch cleanup does not void the recorded reviews");
  assert.deepEqual(reviewReceiptProblems([JSON.parse(readFileSync(path.join(outside, "receipt.json"), "utf8")), ...saved.slice(1)], source),
    { problems: [], findings: [] }, "nor an outside receipt after a second one with the same basename was captured");
  writeFileSync(saved[0].trace.path, `${JSON.stringify({ type: "result", session_id: "changed" })}\n`);
  assert.match(reviewReceiptProblems(saved, source).problems.join(), /vibe-guardrails-reviewer: launcher output or trace changed/,
    "the kept copy is still bound to the bytes the receipt recorded");
});

test("member ticket names fit in the body without consuming the pull request title", () => {
  const members = ["ISS-14107", "ISS-14141", "ISS-14143"];
  assert.deepEqual(memberNameProblems(members, "ISS-14107: Finish mesh follow-ups",
    "Delivers ISS-14107, ISS-14141, and ISS-14143."), []);
  assert.deepEqual(memberNameProblems(members, "ISS-14107: Finish mesh follow-ups", "Delivers ISS-14107."), [
    "the PR body does not name member ticket ISS-14141",
    "the PR body does not name member ticket ISS-14143",
  ]);
});

test("late Codex native FINAL receipts qualify the team after a review fix commit", async t => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "native-review-gate-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = path.join(dir, "source");
  const orchDir = path.join(dir, "orch");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(orchDir);
  const pluginRoot = vibeRoot();
  writeFileSync(path.join(orchDir, "plugin-version.json"), JSON.stringify({ status: "current", runtime: "codex", checkedAt: "now",
    loadedSkill: loadedSkillEvidence("native-test", "codex", pluginRoot, "fleet-orchestrator", LoadBasis.HookObserved), harnesses: [] }));
  execFileSync("git", ["init", "-q", "-b", "vibe/example", worktree]);
  writeFileSync(path.join(worktree, "app.txt"), "source\n");
  execFileSync("git", ["-C", worktree, "add", "."]);
  execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base"]);
  execFileSync("git", ["-C", worktree, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  const nativeOrigin = path.join(worktree, ".git", "origin.git");
  execFileSync("git", ["init", "--bare", "-q", nativeOrigin]);
  execFileSync("git", ["-C", worktree, "remote", "add", "origin", nativeOrigin]);
  execFileSync("git", ["-C", worktree, "push", "-q", "origin", "HEAD:refs/heads/main"]);
  const source = sourceIdentity(worktree);
  const pass = beginReviewPass({ worktree, base: "origin/main", team: true });
  const capabilities = path.join(orchDir, "capabilities.json");
  writeFileSync(capabilities, JSON.stringify([{ name: "mcp__custom_graph__sync_status", service: "graph", operation: "sync_status", access: "read" }]));
  const helperCli = new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url).pathname;
  const helper = (...args) => spawnSync(process.execPath, [helperCli, orchDir, ...args], { encoding: "utf8" });
  const receipts = [];
  for (const [index, role] of REVIEW_ROLES.entries()) {
    const workerId = `native-reviewer-${index}`;
    writeFileSync(path.join(orchDir, `brief-${index}.md`), reviewBrief(orchDir));
    const definition = path.join(orchDir, `${role}-agent.md`);
    writeFileSync(definition, `---\nname: ${role}\n---\n`);
    claimReviewMember(worktree, pass.file, role, role);
    const started = helper("start", role, "--runtime", "codex", "--kind", role === "vibe-verify-worker" ? "verifier" : "reviewer", "--brief", `brief-${index}.md`,
      "--worktree", worktree, "--worker-id", workerId, "--role", role, "--agent-definition", definition, "--capabilities", capabilities,
      "--review-pass", pass.file);
    assert.equal(started.status, 0, started.stderr);
    if (index === 0) {
      const duplicate = helper("start", "duplicate", "--runtime", "codex", "--kind", "reviewer", "--brief", "duplicate.md", "--worktree", worktree,
        "--worker-id", workerId, "--role", role, "--agent-definition", definition, "--capabilities", capabilities);
      assert.notEqual(duplicate.status, 0);
      assert.match(duplicate.stderr, /cannot share a native worker identity/);
    }
    const owner = JSON.parse(readFileSync(path.join(orchDir, "helpers.json"), "utf8"))[role];
    const completion = { sessionId: workerId, turnId: `turn-${index}`, status: "completed" };
    const deliverable = path.join(orchDir, `${role}-final.txt`);
    const payload = { runtime: "codex", role, workerId, source, completion,
      observedToolCalls: ["mcp__custom_graph__sync-status"], findings: [] };
    writeFileSync(deliverable, `${JSON.stringify(payload)}\n${finalMarker(owner, completion)}\n`);
    if (index === REVIEW_ROLES.length - 1) writeFileSync(path.join(worktree, "app.txt"), "later writer edit\n");
    const report = path.join(orchDir, `${role}-report.json`);
    assert.equal(helper("final", role, "--deliverable", deliverable, "--session-id", completion.sessionId,
      "--turn-id", completion.turnId, "--out", report).status, 0);
    const outFile = path.join(orchDir, `${role}-receipt.json`);
    await assert.rejects(captureNativeReviewReceipt({ worktree, orchDir, helperName: role, outFile, role }), /no accepted owner/, "a turn ending is not helper acceptance");
    assert.equal(helper("accepted", role, "--report", report).status, 0);
    await assert.rejects(captureNativeReviewReceipt({ worktree, orchDir, helperName: role, outFile,
      role: REVIEW_ROLES[(index + 1) % REVIEW_ROLES.length] }), /canonical role/);
    const actualTurn = async () => ({ cwd: worktree, sessionId: workerId, turnId: completion.turnId, status: "completed",
      toolCalls: index === 0 ? [] : ["mcp__custom_graph__sync-status"] });
    const captured = await captureNativeReviewReceipt({ worktree, orchDir, helperName: role, outFile, role }, actualTurn);
    if (index === 0) {
      assert.equal(captured.graphStatus, "missing");
      assert.deepEqual(captured.graphCalls, [], "a helper's claimed call cannot replace App Server items");
      assert.match(captured.reviewWarnings.join(), /no graph call/);
      const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
      assert.match(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8"), /GRAPH_EVIDENCE_REQUIRED/);
    }
    if (index === 0) {
      const receipt = JSON.parse(readFileSync(outFile, "utf8"));
      const saved = JSON.parse(readFileSync(path.join(orchDir, "helpers.json"), "utf8"))[role];
      assert.deepEqual(saved.runtimeEvidence, receipt.runtimeEvidence, "the accepted owner records the observed turn evidence");
      await captureNativeReviewReceipt({ worktree, orchDir, helperName: role, outFile, role }, actualTurn);
      const original = readFileSync(receipt.runtimeEvidence.path);
      writeFileSync(receipt.runtimeEvidence.path, "invalid JSON");
      try {
        await assert.rejects(captureNativeReviewReceipt({ worktree, orchDir, helperName: role, outFile, role }, actualTurn),
          (error) => error.message.includes(receipt.runtimeEvidence.path));
        assert.equal(readFileSync(receipt.runtimeEvidence.path, "utf8"), "invalid JSON");
      } finally { writeFileSync(receipt.runtimeEvidence.path, original); }
    }
    receipts.push(outFile);
  }
  assert.deepEqual(reviewReceiptProblems(receipts.map(file => JSON.parse(readFileSync(file, "utf8"))), source), { problems: [], findings: [] });
  execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qam", "fix review findings"]);
  const body = path.join(orchDir, "body.md");
  const runs = path.join(orchDir, "runs.json");
  writeFileSync(body, "PR body\n");
  writeFileSync(runs, "{}\n");
  seedAlignedDecisionTable(worktree);
  const gateWarnings = [];
  recordHandoffGate({ worktree, base: "main", body, runs, fleet: orchDir }, { runScript: () => ({ status: 0,
    stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" }), warn: warning => gateWarnings.push(warning) });
  assert.equal(JSON.parse(readFileSync(gatePath(worktree), "utf8")).reviewPassed, true);
  assert.equal(gateWarnings.filter(warning => warning.includes(`review covers tree ${source.treeSha256}; changes since`)
    && warning.includes("later changes on this branch do not need another pass")).length, REVIEW_ROLES.length);
  assert.ok(gateWarnings.every(warning => !warning.includes("Complete one code review team pass")));
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body }), null);
  const changed = JSON.parse(readFileSync(receipts[0], "utf8"));
  writeFileSync(changed.trace.path, "changed after native receipt\n");
  const warnings = [];
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: body, warn: line => warnings.push(line) }), null);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(changed.role) && warnings[0].includes(changed.trace.path));
  const recorded = JSON.parse(readFileSync(gatePath(worktree) + ".review-warnings.json", "utf8")).warnings;
  assert.deepEqual(recorded.map(({ role, file }) => [role, file]), [[changed.role, changed.trace.path]]);
  assert.match(recorded[0].reason, /evidence.*changed/i);
});

test("AC-001 DT-12 R4 R5: stacked gate checks and stores one main identity", (t) => {
  const worktree = mkdtempSync(path.join(tmpdir(), "stacked-main-merge-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/stack", worktree]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'plain';\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const stackOrigin = path.join(worktree, ".git", "origin.git");
  execFileSync("git", ["init", "--bare", "-q", stackOrigin]);
  git("remote", "add", "origin", stackOrigin);
  writeFileSync(path.join(worktree, "parent.ts"), "export const parent = true;\n");
  git("add", ".");
  git("commit", "-qm", "parent");
  git("update-ref", "refs/remotes/origin/parent", "HEAD");
  git("push", "-q", "origin", "HEAD:refs/heads/parent");
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'button';\n");
  git("add", ".");
  git("commit", "-qm", "stack child");
  git("switch", "-q", "-c", "main", base);
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'toolbar';\n");
  git("add", ".");
  git("commit", "-qm", "main toolbar");
  const mainSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("switch", "-q", "vibe/stack");
  assert.match(mergeabilityProblem(worktree, "parent") ?? "", /main/);
  assert.match(mergeabilityProblem(worktree, "main") ?? "", /main/);
  const body = path.join(worktree, ".git", "stack-body.md");
  const runs = path.join(worktree, ".git", "stack-runs.json");
  writeFileSync(body, "Stacked PR body\n");
  writeFileSync(runs, "{}\n");
  const acceptedInventory = () => ({ status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" });
  assert.throws(() => recordHandoffGate({ worktree, base: "parent", body, runs, receipts: [] }, { runScript: acceptedInventory }), /main/);
  assert.equal(existsSync(gatePath(worktree)), false, "a parent-clean stack that conflicts with main writes no witness");
  execFileSync("git", ["--git-dir", stackOrigin, "update-ref", "refs/heads/main", base]);
  git("update-ref", "refs/remotes/origin/main", base);
  assert.equal(mergeabilityProblem(worktree, "parent"), null);
  const receipts = gateReceipts(worktree);
  seedAlignedDecisionTable(worktree);
  recordHandoffGate({ worktree, base: "parent", body, runs, receipts }, { runScript: acceptedInventory });
  assert.equal(JSON.parse(readFileSync(gatePath(worktree), "utf8")).main.oid, base);
  assert.equal(handoffGateProblem(worktree, { base: "parent", bodyFile: body }), null);
  git("update-ref", "refs/remotes/origin/main", mainSha);
  assert.match(handoffGateProblem(worktree, { base: "parent", bodyFile: body }) ?? "", /does not merge cleanly with main/);
  git("switch", "-q", "-c", "clean-main", base);
  writeFileSync(path.join(worktree, "note-b.txt"), "main B\n");
  git("add", ".");
  git("commit", "-qm", "clean main B");
  const mainB = git("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, "note-c.txt"), "main C\n");
  git("add", ".");
  git("commit", "-qm", "clean main C");
  const mainC = git("rev-parse", "HEAD");
  git("switch", "-q", "vibe/stack");
  git("update-ref", "refs/remotes/origin/main", base);
  const bin = path.join(worktree, ".git", "bin");
  mkdirSync(bin);
  const count = path.join(bin, "merge-count");
  writeFileSync(count, "0");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const wrapper = path.join(bin, "git");
  writeFileSync(wrapper, `#!/bin/sh
"${realGit}" "$@"
status=$?
if [ "$3" = "merge-tree" ] && { [ "$5" = "refs/remotes/origin/main" ] || [ "$5" = "${base}" ]; }; then
  n=$(cat "${count}")
  n=$((n + 1))
  printf '%s' "$n" > "${count}"
  if [ "$n" -eq 1 ]; then "${realGit}" -C "${worktree}" update-ref refs/remotes/origin/main "${mainB}"; fi
  if [ "$n" -eq 2 ]; then "${realGit}" -C "${worktree}" update-ref refs/remotes/origin/main "${mainC}"; fi
fi
exit "$status"
`);
  chmodSync(wrapper, 0o700);
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${oldPath}`;
    recordHandoffGate({ worktree, base: "parent", body, runs, receipts }, { runScript: acceptedInventory });
  } finally {
    process.env.PATH = oldPath;
  }
  assert.equal(handoffGateProblem(worktree, { base: "parent", bodyFile: body }), null, "a compatible main move preserves the witness");
  git("update-ref", "-d", "refs/remotes/origin/main");
  assert.match(mergeabilityProblem(worktree, "parent") ?? "", /main/);
});

test("S5 DT-12: publication gate refreshes a stale local main before checking compatibility", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "stacked-fetch-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = path.join(dir, "source");
  const remote = path.join(dir, "origin.git");
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/stale", worktree]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'plain';\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  execFileSync("git", ["init", "--bare", "-q", remote]);
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "HEAD:refs/heads/parent");
  git("update-ref", "refs/remotes/origin/parent", base);
  git("switch", "-q", "-c", "main", base);
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'toolbar';\n");
  git("add", ".");
  git("commit", "-qm", "main toolbar");
  const remoteMain = git("rev-parse", "HEAD");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("switch", "-q", "vibe/stale");
  writeFileSync(path.join(worktree, "toolbar.tsx"), "export const role = 'button';\n");
  git("add", ".");
  git("commit", "-qm", "feature toolbar");
  git("update-ref", "refs/remotes/origin/main", base);
  const receipts = gateReceipts(worktree);
  const body = path.join(worktree, ".git", "body.md");
  const runs = path.join(worktree, ".git", "runs.json");
  writeFileSync(body, "PR body\n");
  writeFileSync(runs, "{}\n");
  const acceptedInventory = () => ({ status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" });
  assert.throws(() => recordHandoffGate({ worktree, base: "parent", body, runs, receipts }, { runScript: acceptedInventory }), /main/);
  assert.equal(existsSync(gatePath(worktree)), false);
  assert.equal(git("rev-parse", "refs/remotes/origin/main"), remoteMain);
});

test("a launcher receipt records the model its trace shows and the gate refuses a model claim the trace does not prove (ISS-14039)", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "review-model-"));
  execFileSync("git", ["init", "-q", "-b", "vibe/example", worktree]);
  writeFileSync(path.join(worktree, "app.txt"), "source\n");
  execFileSync("git", ["-C", worktree, "add", "."]);
  execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base"]);
  const source = sourceIdentity(worktree);
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const capture = (role, index, events) => {
    const sessionId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const tracePath = path.join(gitDir, `${role}.jsonl`);
    writeFileSync(tracePath, [...events, { type: "result", session_id: sessionId }].map(event => JSON.stringify(event)).join("\n"));
    const resultFile = path.join(gitDir, `${role}-result.json`);
    writeFileSync(resultFile, JSON.stringify({ runtime: "claude", agentName: role, status: "DONE", sessionId, requestId: `m-${index}`, tracePath, worktree: realpathSync(worktree), source,
      graphToolAliases: [], data: { findings: [] } }));
    const outFile = path.join(gitDir, `${role}-receipt.json`);
    return { receipt: captureReviewReceipt({ worktree, resultFile, outFile, role }), outFile, tracePath };
  };
  const ran = model => [{ type: "system", subtype: "init", model }, { type: "assistant", message: { model, content: [] } }];
  const relaunched = [...ran("claude-fable-5-2"), { type: "system", subtype: "init", model: "claude-opus-5-5" }];
  const [fable, mixed, absent, opus] = [
    capture(REVIEW_ROLES[0], 0, ran("claude-fable-5-2")),
    capture(REVIEW_ROLES[1], 1, [...ran("claude-fable-5-2"), { type: "assistant", message: { model: "claude-opus-5-5", content: [] } }]),
    capture(REVIEW_ROLES[2], 2, [{ type: "assistant", message: { model: "claude-fable-5-2", content: [] } }]),
    capture(REVIEW_ROLES[3], 3, ran("claude-opus-5-5")),
  ];
  assert.equal(fable.receipt.model, "claude-fable-5-2");
  assert.equal(mixed.receipt.model, null, "a trace naming two models proves neither");
  assert.equal(absent.receipt.model, null, "a trace with no init record proves no model");
  assert.equal(opus.receipt.model, "claude-opus-5-5");
  assert.equal(capture(REVIEW_ROLES[3], 4, relaunched).receipt.model, null, "a later init naming another model proves neither");
  capture(REVIEW_ROLES[3], 3, ran("claude-opus-5-5"));
  assert.equal(verifiedReviewModel(fable.receipt), "claude-fable-5-2");
  assert.equal(verifiedReviewModel(mixed.receipt), null);
  const receipts = [fable, mixed, absent, opus].map(item => item.receipt);
  assert.deepEqual(reviewReceiptProblems(receipts, source).problems, []);
  const legacy = { ...fable.receipt };
  delete legacy.model;
  assert.deepEqual(reviewReceiptProblems([legacy, ...receipts.slice(1)], source).problems, [], "a receipt from before receipts recorded a model still passes handoff");
  assert.equal(verifiedReviewModel(legacy), null, "and proves no model");
  const forged = { ...opus.receipt, model: "claude-fable-5-2" };
  assert.equal(verifiedReviewModel(forged), null, "a recorded model the trace does not show is not proven");
  assert.match(reviewReceiptProblems([...receipts.slice(0, 3), forged], source).problems.join(), /recorded model differs from its trace/);
  assert.equal(verifiedReviewModel({ ...fable.receipt, runtime: "codex" }), null, "only a Claude launcher receipt proves a model this way");
  writeFileSync(fable.receipt.trace.path, ran("claude-fable-5-2").concat({ type: "result", session_id: fable.receipt.sessionId, extra: true }).map(event => JSON.stringify(event)).join("\n"));
  assert.equal(verifiedReviewModel(fable.receipt), null, "a trace changed after capture proves nothing");
});
