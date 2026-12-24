import { promisify } from "node:util";
import { visualQaFindingsProblems } from "../../vibe/scripts/required-visual-qa.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLedgerLock, finalMarker, read as readLedger, readHelperInput, write as writeLedger } from "../../fleet-orchestrator/scripts/helpers.mjs";
import { sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { captureReviewReceipt, reviewReceiptProblems } from "./review-receipts.mjs";
import { acceptManagedReviewer, readCodexReviewTurn, runManagedReviewer } from "./codex-review-runtime.mjs";
import { reviewBrief } from "./review-context-test-support.mjs";
import { formatReviewContext } from "./review-context.mjs";
import { reviewFixture } from "./codex-reviewer-test-support.mjs";
import { capturedFindings } from "../../../skills/vibe/scripts/fixtures/visual-qa-capture.mjs";

test("AC 12 refuses an ungrounded review before connecting to a model", async t => {
  const { input } = reviewFixture(t);
  writeFileSync(input.brief, "Review the list of changes.");
  await assert.rejects(runManagedReviewer(input, async () => { throw new Error("opened client"); }),
    /read.*tracker.*slug.*review-ticket/i);
});

test("follow-up resumes the finalized reviewer with read-only policy and saves its answer beside the report", async t => {
  const { input, client } = reviewFixture(t);
  const threadId = "thread-1";
  const directory = path.join(input.orchDir, "codex-review-finished");
  mkdirSync(directory);
  const report = path.join(directory, "report.json");
  const deliverable = path.join(directory, "final.txt");
  const completion = { sessionId: threadId, turnId: "first-turn", status: "completed" };
  const helper = { name: input.helper, workerId: threadId, kind: "reviewer", worktree: input.worktree,
    finalToken: "fixture-final-token", requiresFinal: true, startedAt: "2026-12-10T09:00:00Z", finalizedAt: "2026-12-10T09:01:00Z",
    finalReportPath: report, loadedSkill: { runtime: "codex" }, source: sourceIdentity(input.worktree),
    capabilities: readHelperInput(input.capabilities).fingerprint, agentDefinition: readHelperInput(input.definitionPath).fingerprint };
  writeFileSync(deliverable, `Review answer.\n${finalMarker(helper, completion)}\n`);
  writeFileSync(report, JSON.stringify({ helper: input.helper, token: helper.finalToken, status: "FINAL", workerId: threadId,
    completion, source: helper.source, deliverable: readHelperInput(deliverable).fingerprint }));
  helper.finalReport = readHelperInput(report).fingerprint;
  writeLedger(input.orchDir, { [input.helper]: helper });
  const oldReport = readFileSync(report, "utf8");
  const brief = path.join(input.orchDir, "follow-up.md");
  writeFileSync(brief, "Why did you consider this path safe?\n");
  const { followUpManagedReviewer } = await import("./codex-review-runtime.mjs");
  let approval = "Yes";
  const admissionDependencies = { verifyReply: () => ({ chat: "operator", text: approval, timestamp: new Date().toISOString() }) };
  const calls = [];
  let notify;
  let status = "active";
  let sendAnswer = true;
  const turn = { id: "follow-up-turn", status: "completed" };
  const final = { type: "agentMessage", phase: "final_answer", text: "The guard rejects it." };
  const followClient = {
    ...client,
    onNotification(handler) { notify = handler; return () => {}; },
    async request(method, params) {
      calls.push({ method, params });
      if (method === "thread/resume" || method === "thread/read") return { thread: { id: threadId, cwd: input.worktree, status: { type: status } } };
      if (method === "thread/turns/list") return { data: [turn] };
      if (method === "thread/items/list") return { data: [{ item: final }] };
      if (method !== "turn/start") throw new Error("Unexpected " + method);
      if (sendAnswer) notify("item/completed", { threadId, turnId: turn.id, item: final });
      notify("turn/completed", { threadId, turn });
      return { turn };
    },
  };
  await assert.rejects(followUpManagedReviewer({ ...input, threadId: "writer-thread", brief }, async () => followClient), /finalized managed reviewer/);
  await assert.rejects(followUpManagedReviewer({ ...input, threadId, brief, approval, admissionDependencies }, async () => followClient), /idle in its recorded worktree/);
  assert.deepEqual(calls.map(call => call.method), ["thread/read"]);
  status = "idle";
  approval = "Go ahead.";
  const result = await followUpManagedReviewer({ ...input, threadId, brief, approval, admissionDependencies }, async () => followClient);
  assert.equal(path.dirname(result.record), path.dirname(report));
  assert.equal(readFileSync(report, "utf8"), oldReport);
  assert.equal(JSON.parse(readFileSync(result.record, "utf8")).answer, "The guard rejects it.");
  assert.equal(calls.find(call => call.method === "thread/resume").params.sandbox, "read-only");
  const started = calls.find(call => call.method === "turn/start").params;
  assert.equal(started.threadId, threadId);
  assert.equal(started.approvalPolicy, "never");
  assert.equal(started.sandboxPolicy.type, "readOnly");
  assert.match(started.input[0].text, /Why did you consider this path safe/);
  assert.equal(calls.filter(call => call.method === "turn/start").length, 1);
  sendAnswer = false;
  approval = "1";
  const recovered = await followUpManagedReviewer({ ...input, threadId, brief, approval, admissionDependencies }, async () => followClient);
  assert.equal(recovered.answer, final.text);
  assert.notEqual(result.record, recovered.record);
});

test("AC-1, AC-2, AC-3, AC-6, AC-7: the named read-only managed reviewer yields an independently accepted native receipt", async t => {
  const { input, calls, client, readHelper } = reviewFixture(t);
  const { threadId, report, deliverable } = await runManagedReviewer(input, async () => client);
  assert.equal(threadId, "thread-1");
  const request = method => calls.find(([name]) => name === method)[1];
  assert.equal(request("thread/start").model, "gpt-6.2-astra");
  assert.equal(request("thread/start").cwd, input.worktree);
  assert.equal(request("thread/start").sandbox, "read-only");
  assert.equal(request("turn/start").approvalPolicy, "never");
  assert.deepEqual(request("turn/start").sandboxPolicy, { type: "readOnly" });
  assert.ok(request("turn/start").input[0].text.includes("Adversarially review one implemented session"));
  assert.ok(request("turn/start").input[0].text.includes("Keep the original label."));
  assert.ok(request("turn/start").input[0].text.includes("keeps that label on mobile too."));
  assert.equal(readHelper().reviewCriteria.ticket, "TASK-42");
  assert.equal(request("turn/steer").expectedTurnId, "turn-1");
  assert.equal(readHelper().workerId, threadId);
  assert.equal(readHelper().agentDefinition.path, input.definitionPath);
  assert.equal(readHelper().acceptedAt, undefined);
  await assert.rejects(acceptManagedReviewer({ ...input, report: deliverable }), /finalized report/);
  const receipt = await acceptManagedReviewer({ ...input, report }, (thread, turn) => readCodexReviewTurn(thread, turn, client));
  const captured = JSON.parse(readFileSync(receipt.receipt, "utf8"));
  assert.equal(captured.kind, "native-final");
  assert.deepEqual(captured.graphCalls, ["mcp__test_graph__code_symbols"]);
  assert.equal(captured.trace.path, deliverable);
  assert.ok(readHelper().acceptedAt);
  assert.deepEqual(reviewReceiptProblems([captured], captured.source).problems.filter(problem => problem.startsWith(input.role)), []);
});

test("keeps the completed Codex review when its granted graph call is denied", async t => {
  const { input, client, items, runtimeRead } = reviewFixture(t);
  items[0] = { ...items[0], status: "failed", error: { message: "Graph tool requires approval" } };
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const { report, advisories } = await runManagedReviewer(input, async () => client);
  assert.equal(advisories[0].code, "GRAPH_EVIDENCE_REQUIRED");
  assert.match(advisories[0].found, /approval policy/);
  const accepted = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  const receipt = JSON.parse(readFileSync(accepted.receipt, "utf8"));
  assert.equal(receipt.graphStatus, "missing");
  assert.deepEqual(reviewReceiptProblems([receipt], receipt.source, { roles: [input.role] }).problems, []);
  assert.ok(stderr.mock.calls.some(({ arguments: [line] }) => line.includes("Warning [GRAPH_EVIDENCE_REQUIRED]")));
  assert.match(readFileSync(path.join(input.worktree, ".git", "vibe-policy-advisories.jsonl"), "utf8"), /GRAPH_EVIDENCE_REQUIRED/);
});

// ISS-14552 receipt hardening moved to ISS-14476 (AC-88): handoff replay, capture and cached publication.
async function acceptedReceipt(t) {
  const fixture = reviewFixture(t);
  const { report } = await runManagedReviewer(fixture.input, async () => fixture.client);
  const accepted = await acceptManagedReviewer({ ...fixture.input, report }, fixture.runtimeRead);
  return { ...fixture, report, receiptFile: accepted.receipt, saved: JSON.parse(readFileSync(accepted.receipt, "utf8")) };
}

test("AC-88 R26 handoff replay binds a native receipt to its accepted ledger fingerprints, Codex runtime and worktree", async t => {
  const { input, saved } = await acceptedReceipt(t);
  const problems = (receipt, options) => reviewReceiptProblems([receipt], saved.source, options).problems.filter(line => line.startsWith(input.role));
  assert.deepEqual(problems(saved), []);
  for (const field of ["result", "trace", "capabilities", "runtimeEvidence"]) {
    assert.match(problems({ ...saved, [field]: { ...saved[field], sha256: "0".repeat(64) } }).join(), /native FINAL owner or evidence changed/, field);
  }
  assert.match(problems({ ...saved, runtime: "claude" }).join(), /native FINAL owner or evidence changed/);
  assert.match(problems({ ...saved, workerId: "another-thread" }).join(), /native FINAL owner or evidence changed/);
  const elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), "other-worktree-")));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  assert.match(problems(saved, { worktree: elsewhere }).join(), /receipt belongs to another worktree/);
  assert.match(reviewReceiptProblems([saved, { ...saved, role: "unlisted-reviewer" }], saved.source).problems.join(), /unvalidated role/,
    "an extra receipt for an unvalidated role is refused, as cloud import relies on");
});

test("AC-88 R31 native capture binds the live App Server thread's working directory to the helper worktree", async t => {
  const { input, client, report } = await (async () => {
    const fixture = reviewFixture(t);
    const { report } = await runManagedReviewer(fixture.input, async () => fixture.client);
    return { ...fixture, report };
  })();
  const sibling = path.join(input.orchDir, "sibling");
  mkdirSync(sibling);
  const moved = { ...client, request: async (method, params) => {
    const answer = await client.request(method, params);
    return method === "thread/read" ? { ...answer, thread: { ...answer.thread, cwd: sibling } } : answer;
  } };
  await assert.rejects(acceptManagedReviewer({ ...input, report }, (thread, turn) => readCodexReviewTurn(thread, turn, moved)));
  const accepted = await acceptManagedReviewer({ ...input, report }, (thread, turn) => readCodexReviewTurn(thread, turn, client));
  assert.deepEqual(reviewReceiptProblems([JSON.parse(readFileSync(accepted.receipt, "utf8"))], sourceIdentity(input.worktree)).problems
    .filter(line => line.startsWith(input.role)), [], "the matching directory recaptures");
});

test("AC-88 R28 a malformed cached receipt is a receipt-specific refusal that leaves the accepted evidence intact", async t => {
  const { input, report, runtimeRead, receiptFile, readHelper } = await acceptedReceipt(t);
  const acceptedAt = readHelper().acceptedAt;
  writeFileSync(receiptFile, '{"kind": "native-final"');
  const failure = await acceptManagedReviewer({ ...input, report }, runtimeRead).then(() => null, error => error);
  assert.ok(failure, "a malformed cached receipt is refused");
  assert.doesNotMatch(String(failure.message), /^SyntaxError|Unexpected end of JSON/);
  assert.match(String(failure.message), /receipt\.json|native evidence/);
  assert.equal(readHelper().acceptedAt, acceptedAt, "the accepted helper record is unchanged");
});

const helperCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));

/** Wait inside an isolated child fixture until the test releases it, including a bound on test failure. */
function waitForFileCommand(file) {
  return `"${process.execPath}" -e 'const end = Date.now() + 20000;
    while (!require("node:fs").existsSync(process.argv[1]) && Date.now() < end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    if (!require("node:fs").existsSync(process.argv[1])) process.exit(1)' "${file}" || exit 1`;
}

/** Observe full reads of the external fixture report, including its streaming hash. */
function observeReportReads(bin, report, owner) {
  const hook = path.join(bin, "report-reads.cjs");
  writeFileSync(hook, `const fs = require("node:fs");
    const read = fs.readFileSync;
    for (const method of ["openSync", "readFileSync"]) {
      const original = fs[method];
      fs[method] = function (file, ...args) {
        if (file === ${JSON.stringify(report)}) {
          let locked = false;
          try { locked = JSON.parse(read(${JSON.stringify(owner)})).pid === process.pid; }
          catch (error) { if (error.code !== "ENOENT") throw error; }
          fs.writeFileSync(${JSON.stringify(bin)} + (locked ? "/locked-report" : "/read-report"), "");
        }
        return original.call(this, file, ...args);
      };
    }
    require("node:module").syncBuiltinESMExports();`);
  return ["--require", hook];
}

/** Pause the first Git source read of one real helper command inside this test's temporary directory. */
async function pauseHelperSource(input, args, { waitingForLock, ownerPid = process.pid, resumeProbe } = {}) {
  const bin = path.join(input.orchDir, "bin");
  mkdirSync(bin);
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  if (waitingForLock) {
    // This probe is reached only after the ledger command reads the peer's owner record.
    const ps = execFileSync("which", ["ps"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "ps"), `#!/bin/sh
if [ "$4" = "${ownerPid}" ]; then
  touch "${waitingForLock}"
  ${resumeProbe ? waitForFileCommand(resumeProbe) : ""}
fi
exec "${ps}" "$@"
`, { mode: 0o700 });
  }
  const entered = path.join(bin, "entered");
  const resume = path.join(bin, "resume");
  const locked = path.join(bin, "owned-lock-during-scan");
  const owner = path.join(input.orchDir, "helpers.lock", "owner.json");
  writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$3" = ls-files ] && [ "$4" = --others ]; then
  "${process.execPath}" -e 'const fs = require("node:fs");
    try {
      if (JSON.parse(fs.readFileSync(process.argv[1])).pid === Number(process.argv[2])) fs.writeFileSync(process.argv[3], "");
    } catch (e) { if (e.code !== "ENOENT") throw e; }' "${owner}" "$PPID" "${locked}" || exit 1
fi
if [ "$3" = ls-files ] && [ "$4" = --others ] && [ ! -f "${entered}" ]; then
  touch "${entered}"
  # The fixture always releases on success or failure, including if a test process exits early.
  ${waitForFileCommand(resume)}
fi
exec "${git}" "$@"
`, { mode: 0o700 });
  const report = args.includes("--report") ? args[args.indexOf("--report") + 1] : null;
  const options = report ? observeReportReads(bin, report, owner) : [];
  const finished = promisify(execFile)(process.execPath, [...options, helperCli, input.orchDir, ...args],
    { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } }).then(() => null, error => error);
  const release = async () => {
    writeFileSync(resume, "");
    const failure = await finished;
    assert.ok(!existsSync(locked), "the helper held the shared ledger lock during a Git source read");
    if (report) {
      assert.ok(existsSync(path.join(bin, "read-report")), "the helper read its fixture report");
      assert.ok(!existsSync(path.join(bin, "locked-report")), "the helper read the report while it held the ledger lock");
    }
    if (failure) throw failure;
  };
  const deadline = Date.now() + 10_000;
  while (!existsSync(entered) && Date.now() < deadline) await delay(20);
  if (!existsSync(entered)) {
    await release();
    assert.fail("the competing helper never reached its source check");
  }
  // A regression fails at the offending source read without waiting for the production timeout.
  if (existsSync(locked)) await release();
  return release;
}

/** Prepare the normal ledger state and arguments for a competing source-backed command. */
async function competingCommand(first, action, startOptions = []) {
  const { input, client, readHelper, runtimeRead } = first;
  if (action === "start") return ["start", input.helper, "--worktree", input.worktree];
  if (action === "final") {
    const worker = "first-final-thread";
    execFileSync(process.execPath, [...startOptions, helperCli, input.orchDir, "start", input.helper, "--kind", "reviewer",
      "--worktree", input.worktree, "--runtime", "codex", "--worker-id", worker, "--role", input.role,
      "--agent-definition", input.definitionPath, "--capabilities", input.capabilities, "--brief", input.brief]);
    const deliverable = path.join(input.orchDir, "first-final.txt");
    const completion = { sessionId: worker, turnId: "first-turn" };
    writeFileSync(deliverable, finalMarker(readHelper(), completion));
    return ["final", input.helper, "--deliverable", deliverable, "--session-id", worker,
      "--turn-id", completion.turnId, "--out", path.join(input.orchDir, "first-report.json")];
  }
  const { report } = await runManagedReviewer(input, async () => client);
  if (action === "accepted") return ["accepted", input.helper, "--report", report];
  await acceptManagedReviewer({ ...input, report }, runtimeRead);
  return ["stopped", input.helper];
}

for (const [outcome, competing, peerField] of [
  ["final", "accepted", "acceptedAt"], ["abandoned", "accepted", "acceptedAt"],
  ["abandoned", "final", "finalizedAt"], ["final", "start", "startedAt"], ["final", "stopped", "stoppedAt"],
]) {
  test(`ISS-14552: managed reviewer records ${outcome} while another helper checks its worktree for ${competing}`, async t => {
    const first = reviewFixture(t);
    const second = reviewFixture(t, { directory: first.input.orchDir, helper: "second-pass" });
    const args = await competingCommand(first, competing);
    // Begin the competing acceptance after the second helper is registered, just
    // before the launcher decides whether it can finalize the completed turn.
    let accepting;
    const request = second.client.request.bind(second.client);
    second.client.request = async (method, params) => {
      if (method === "thread/items/list" && !accepting) {
        accepting = await pauseHelperSource(first.input, args);
        if (outcome === "abandoned") throw new Error("Fixture turn evidence unavailable");
      }
      return request(method, params);
    };
    try {
      const result = runManagedReviewer(second.input, async () => second.client);
      if (outcome === "final") {
        const finished = await result;
        await acceptManagedReviewer({ ...second.input, report: finished.report }, second.runtimeRead);
        assert.ok(second.readHelper().acceptedAt);
      } else {
        await assert.rejects(result, { message: "Fixture turn evidence unavailable" });
        assert.ok(second.readHelper().abandonedAt);
        assert.equal(second.readHelper().acceptedAt, undefined);
      }
    } finally {
      await accepting?.();
    }
    assert.ok(first.readHelper()[peerField]);
    assert.ok(second.readHelper()[outcome === "final" ? "acceptedAt" : "abandonedAt"]);
  });
}

for (const action of ["final", "accepted"]) {
  test(`an already abandoned reviewer cannot transition through ${action}`, async t => {
    const fixture = reviewFixture(t);
    const { input } = fixture;
    const args = await competingCommand(fixture, action);
    execFileSync(process.execPath, [helperCli, input.orchDir, "abandoned", input.helper, "--reason", "Fixture review superseded"]);
    const before = fixture.readHelper();
    const attempted = spawnSync(process.execPath, [helperCli, input.orchDir, ...args], { encoding: "utf8" });
    assert.notEqual(attempted.status, 0);
    assert.match(attempted.stderr, /an abandoned helper cannot finalize or accept a report/);
    assert.deepEqual(fixture.readHelper(), before);
    if (action === "final") assert.ok(!existsSync(args.at(-1)));
  });
}

test("stopping a legacy abandoned and accepted reviewer cleans up its process and releases its name", async t => {
  const { input, client, readHelper, runtimeRead } = reviewFixture(t);
  const { report } = await runManagedReviewer(input, async () => client);
  const { receipt } = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  const captured = JSON.parse(readFileSync(receipt, "utf8"));

  // Older ledgers could retain both timestamps after an interrupted review.
  const ledger = readLedger(input.orchDir);
  ledger[input.helper].abandonedAt = ledger[input.helper].finalizedAt;
  ledger[input.helper].abandonReason = "Interrupted review";
  writeLedger(input.orchDir, ledger);
  const { problems } = reviewReceiptProblems([captured], captured.source);
  assert.ok(problems.includes(`${input.role}: native FINAL owner or evidence changed`));

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  const exited = new Promise(resolve => child.once("exit", (_, signal) => resolve(signal)));
  const cli = (...args) => promisify(execFile)(process.execPath, [helperCli, input.orchDir, ...args]);
  await cli("pid", input.helper, String(child.pid));
  await cli("stopped", input.helper);
  assert.equal(await exited, "SIGTERM");
  assert.ok(readHelper().stoppedAt);
  assert.equal(readHelper().abandonedAt, ledger[input.helper].abandonedAt);
  assert.equal(readHelper().acceptedAt, ledger[input.helper].acceptedAt);
  await cli("start", input.helper);
  assert.equal(readHelper().kind, "other");
});

/** Simulate an editor save only when this fixture child reads its own capability file. */
function editOnCapabilityRead(input, saved) {
  const editor = path.join(input.orchDir, "fixture-editor.cjs");
  writeFileSync(editor, `const fs = require("node:fs");
    const read = fs.readFileSync;
    fs.readFileSync = function (file, ...args) {
      if (file === ${JSON.stringify(input.capabilities)}) fs.writeFileSync(${JSON.stringify(saved)}, "fixture edit");
      return read.call(this, file, ...args);
    };
    require("node:module").syncBuiltinESMExports();`);
  return editor;
}

test("reviewer start captures a tracked save during the capability read and can finalize", async t => {
  const fixture = reviewFixture(t);
  const { input } = fixture;
  const saved = path.join(input.worktree, "reviewed.txt");
  writeFileSync(saved, "before start");
  execFileSync("git", ["-C", input.worktree, "add", "reviewed.txt"]);
  const editor = editOnCapabilityRead(input, saved);
  const args = await competingCommand(fixture, "final", ["--require", editor]);
  assert.equal(readFileSync(saved, "utf8"), "fixture edit");
  execFileSync(process.execPath, [helperCli, input.orchDir, ...args]);
  assert.ok(fixture.readHelper().finalizedAt);
});

test("ISS-15864 an edit during acceptance preserves the reviewed source", async t => {
  const { input, client, readHelper } = reviewFixture(t);
  const { report } = await runManagedReviewer(input, async () => client);
  const saved = path.join(input.worktree, "edited.txt");
  const editor = editOnCapabilityRead(input, saved);
  const attempted = spawnSync(process.execPath, ["--require", editor, helperCli, input.orchDir,
    "accepted", input.helper, "--report", report], { encoding: "utf8" });
  assert.ok(existsSync(saved));
  assert.equal(attempted.status, 0, attempted.stderr);
  const reviewed = readHelper().source;
  assert.notEqual(sourceIdentity(input.worktree).treeSha256, reviewed.treeSha256);
  const captured = await acceptManagedReviewer({ ...input, report }, (thread, turn) => readCodexReviewTurn(thread, turn, client));
  assert.deepEqual(JSON.parse(readFileSync(captured.receipt, "utf8")).source, reviewed);
});

test("a reviewer abandoned during source verification keeps its abandonment and receives no acceptance", async t => {
  const { input, client, readHelper } = reviewFixture(t);
  const { report } = await runManagedReviewer(input, async () => client);
  const finishAcceptance = await pauseHelperSource(input, ["accepted", input.helper, "--report", report]);
  try {
    execFileSync(process.execPath, [helperCli, input.orchDir, "abandoned", input.helper, "--reason", "Review superseded"]);
  } finally {
    await assert.rejects(finishAcceptance(), /helper registration changed while verifying its source/);
  }
  assert.ok(readHelper().abandonedAt);
  assert.equal(readHelper().acceptedAt, undefined);
});

test("acceptance retains the reviewed source after an edit during a ledger wait", async t => {
  const { input, client, readHelper } = reviewFixture(t);
  const { report } = await runManagedReviewer(input, async () => client);
  const waiting = path.join(input.orchDir, "waiting-for-fixture-owner");
  const finishAcceptance = await pauseHelperSource(input, ["accepted", input.helper, "--report", report], { waitingForLock: waiting });
  const releaseLedger = await acquireLedgerLock(input.orchDir);
  const accepted = finishAcceptance();
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(waiting) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(waiting), "acceptance observed the real fixture lock after its fingerprint");
    writeFileSync(path.join(input.worktree, "edited.txt"), "source changed during ledger wait");
  } finally {
    releaseLedger();
  }
  await accepted;
  assert.ok(readHelper().acceptedAt);
  assert.equal(readHelper().source.treeSha256, JSON.parse(readFileSync(report, "utf8")).source.treeSha256);
});

for (const action of ["final", "accepted"]) {
  test(`DT-03: ${action} validates process, source, revision and evidence in order`, async t => {
    const fixture = reviewFixture(t);
    const { input } = fixture;
    const args = await competingCommand(fixture, action);
    const evidence = args[args.indexOf(action === "final" ? "--deliverable" : "--report") + 1];
    const trace = path.join(input.orchDir, "validation-order");
    const observer = path.join(input.orchDir, "observe-order.cjs");
    // Observe the real, successful CLI without changing its inputs or the results of any call.
    writeFileSync(observer, `const fs = require("node:fs");
      const cp = require("node:child_process");
      const locked = () => fs.existsSync(${JSON.stringify(path.join(input.orchDir, "helpers.lock", "owner.json"))});
      const record = (step) => fs.appendFileSync(${JSON.stringify(trace)}, step + "\\n");
      const { spawnSync, execFileSync } = cp;
      cp.spawnSync = function (cmd, args, ...rest) {
        if (cmd === "ps" && args.at(-1) === String(process.pid)) record("owner");
        return spawnSync(cmd, args, ...rest);
      };
      cp.execFileSync = function (cmd, args, ...rest) {
        if (cmd === "git" && args.includes("--others")) record(locked() ? "locked scan" : "source");
        if (cmd === "git" && args.join(" ") === "rev-parse HEAD" && locked()) record("revision");
        return execFileSync(cmd, args, ...rest);
      };
      const { lstatSync } = fs;
      fs.lstatSync = function (file, ...rest) {
        if (file === ${JSON.stringify(evidence)} && locked()) record("evidence");
        return lstatSync(file, ...rest);
      };
      require("node:module").syncBuiltinESMExports();`);
    execFileSync(process.execPath, ["--require", observer, helperCli, input.orchDir, ...args]);
    assert.deepEqual(readFileSync(trace, "utf8").trim().split("\n"), ["owner", "source", "revision", "evidence"]);
  });
}

for (const action of ["final", "accepted", "start", "stopped"]) {
  test(`DT-03: ${action} preserves the ledger when the locked HEAD check sees a new revision`, async t => {
    const fixture = reviewFixture(t);
    const { input } = fixture;
    const args = await competingCommand(fixture, action);
    const before = readLedger(input.orchDir);
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const next = execFileSync(git, ["-C", input.worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org",
      "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "next revision"], { encoding: "utf8" }).trim();
    // Advance the fixture at its locked revision read. Both fingerprints and the revision check run real Git.
    const bin = path.join(input.orchDir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$*" = "rev-parse HEAD" ] && [ -f "${input.orchDir}/helpers.lock/owner.json" ]; then
  "${git}" -C "${input.worktree}" update-ref HEAD "${next}" || exit 1
fi
exec "${git}" "$@"
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [helperCli, input.orchDir, ...args], {
      encoding: "utf8", env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /helper HEAD changed during verification/);
    assert.equal(execFileSync(git, ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), next);
    assert.deepEqual(readLedger(input.orchDir), before);
    if (action === "final") assert.equal(existsSync(args.at(-1)), false);
  });
}

test("finalization retains a PID recorded for the same helper during source verification", async t => {
  const fixture = reviewFixture(t);
  const { input, readHelper } = fixture;
  const args = await competingCommand(fixture, "final");
  const finish = await pauseHelperSource(input, args);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  try {
    execFileSync(process.execPath, [helperCli, input.orchDir, "pid", input.helper, String(child.pid)]);
  } finally {
    await finish();
  }
  assert.ok(readHelper().finalizedAt);
  assert.ok(readHelper().pids.includes(child.pid));
  assert.ok(readHelper().identities[child.pid]);
});

test("acceptance refuses a replaced report after preparation and preserves the registration", async t => {
  const fixture = reviewFixture(t);
  const { input, readHelper } = fixture;
  const args = await competingCommand(fixture, "accepted");
  const before = readHelper();
  const finish = await pauseHelperSource(input, args);
  const report = args.at(-1);
  const replacement = path.join(input.orchDir, "replacement-report.json");
  // Identical valid bytes isolate the file-version witness from content and source validation.
  writeFileSync(replacement, readFileSync(report));
  renameSync(replacement, report);
  await assert.rejects(finish(), /helper evidence changed during verification/);
  assert.deepEqual(readHelper(), before);
});

test("start refreshes when the previous lock owner exits during its identity check", async t => {
  const { input, readHelper } = reviewFixture(t);
  const waiting = path.join(input.orchDir, "probing-fixture-owner");
  const resumeProbe = path.join(input.orchDir, "fixture-owner-exited");
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireLedgerLock } from ${JSON.stringify(helperCli)};
    const release = await acquireLedgerLock(${JSON.stringify(input.orchDir)});
    process.stdout.write("ready");
    for await (const _ of process.stdin) break;
    release();
  `], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise(resolve => owner.once("exit", resolve));
  t.after(() => owner.stdin.end());
  await new Promise((resolve, reject) => {
    owner.stdout.once("data", resolve);
    owner.once("error", reject);
    owner.once("exit", () => reject(new Error("fixture owner exited before registration")));
  });
  const finish = await pauseHelperSource(input, ["start", input.helper, "--worktree", input.worktree],
    { waitingForLock: waiting, ownerPid: owner.pid, resumeProbe });
  const started = finish();
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(waiting) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(waiting), "the helper observed the fixture lock owner");
    writeFileSync(path.join(input.worktree, "saved.txt"), "saved before registration");
    owner.stdin.end();
    assert.equal(await exited, 0);
  } finally {
    writeFileSync(resumeProbe, "");
    await started;
  }
  assert.deepEqual(readHelper().source, sourceIdentity(input.worktree));
});

test("managed failure cleanup preserves a replacement registration under the same helper name", async t => {
  const { input, client, readHelper } = reviewFixture(t);
  const request = client.request.bind(client);
  client.request = async (method, params) => {
    if (method === "thread/items/list") {
      // A replacement is already present by the time App Server reports the failed turn.
      const ledger = readLedger(input.orchDir);
      ledger[input.helper] = { ...ledger[input.helper], workerId: "replacement-thread", finalToken: "replacement-token" };
      writeLedger(input.orchDir, ledger);
      throw new Error("Fixture turn evidence unavailable");
    }
    return request(method, params);
  };
  await assert.rejects(runManagedReviewer(input, async () => client), /registration changed before abandonment/);
  assert.equal(readHelper().workerId, "replacement-thread");
  assert.equal(readHelper().abandonedAt, undefined);
});

// The reported checkpoint and FINAL are separate lines after the JSON review.
const terminalCheckpoint = {
  event_id: "cd5d7702-230f-44a1-b101-d9b7657ab951", kind: "checkpoint", status: "completed", terminal: true,
  payload: { verdict: "CHANGES_REQUIRED", blocking_findings: 7, source_frozen: true },
};
const checkpointLine = event => "APP_SERVER_ORCHESTRATOR_EVENT v1 " + JSON.stringify(event);
const withCheckpoint = (result, event = terminalCheckpoint) => JSON.stringify(result, null, 2) + "\n\n" + checkpointLine(event);

test("a managed checkpoint before FINAL passes native capture and handoff verification", async t => {
  const { input, client, runtimeRead, readHelper } = reviewFixture(t, { finalBody: withCheckpoint });
  const { report } = await runManagedReviewer(input, async () => client);
  const accepted = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  assert.ok(readHelper().acceptedAt);
  const saved = JSON.parse(readFileSync(accepted.receipt));
  assert.deepEqual(reviewReceiptProblems([saved], saved.source).problems.filter(problem => problem.startsWith(input.role)), []);
});

test("a leading UTF-8 BOM remains valid during native capture and handoff replay", async t => {
  const { input, client, runtimeRead } = reviewFixture(t, {
    finalBody: result => "\uFEFF" + JSON.stringify(result),
  });
  const { report } = await runManagedReviewer(input, async () => client);
  const accepted = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  const saved = JSON.parse(readFileSync(accepted.receipt));
  assert.deepEqual(reviewReceiptProblems([saved], saved.source).problems.filter(problem => problem.startsWith(input.role)), []);
});

test("a checkpoint and FINAL on the same line fail native receipt capture", async t => {
  const { input, client, runtimeRead } = reviewFixture(t, { finalBody: withCheckpoint, markerSeparator: "" });
  await assert.rejects(runManagedReviewer(input, async () => client), /exact FINAL marker/i);
});

test("native receipt rejects trailing text after the review object", async t => {
  const { input, client, runtimeRead } = reviewFixture(t, {
    finalBody: result => JSON.stringify(result) + "\ntrailing output",
  });
  const { report } = await runManagedReviewer(input, async () => client);
  await assert.rejects(acceptManagedReviewer({ ...input, report }, runtimeRead), /Native FINAL requires one JSON review object/);
});

test("AC-4: a raw codex exec result cannot become a native receipt", async t => {
  const { input } = reviewFixture(t);
  const raw = path.join(input.orchDir, "raw.json");
  writeFileSync(raw, JSON.stringify({ runtime: "codex", agentName: input.role, status: "DONE", sessionId: "raw", requestId: "raw", tracePath: raw }));
  assert.throws(() => captureReviewReceipt({ worktree: input.worktree, role: input.role, resultFile: raw,
    outFile: path.join(input.orchDir, "receipt.json") }), /launcher result needs matching role/);
  await assert.rejects(acceptManagedReviewer({ ...input, report: raw }), /finalized report/);
});

test("AC-1, AC-5, AC-7: the shipped launcher requires the selected model and refuses a writer role", t => {
  const { input } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/dist/codex-reviewer.mjs", import.meta.url));
  const args = [cli, "run", "--orch-dir", input.orchDir, "--helper", "cli-test", "--role", "vibe-change-worker",
    "--worktree", input.worktree, "--capabilities", input.capabilities, "--brief", input.brief];
  const missing = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing --model/);
  const writer = spawnSync(process.execPath, [...args, "--model", input.model], { encoding: "utf8" });
  assert.equal(writer.status, 1);
  assert.match(writer.stderr, /Unknown review role: vibe-change-worker\. Use one of /);
  for (const doc of ["../../../skills/handoff/references/handoff-pr.md", "../../../skills/fleet-orchestrator/SKILL.md"]) {
    assert.match(readFileSync(new URL(doc, import.meta.url), "utf8"), /vibe\/scripts\/dist\/codex-reviewer\.mjs/);
  }
});

test("the shipped reviewer launches after an accepted review and recognizes a hyphenated graph server", t => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "review-ruling-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = path.join(home, "programs", "fixture");
  mkdirSync(directory, { recursive: true });
  const { input, readHelper } = reviewFixture(t, { directory });
  writeFileSync(input.capabilities, JSON.stringify([{ name: "mcp__test-graph__code_symbols", service: "graph", access: "read", operation: "code_symbols" }]));
  const target = "TASK-42";
  const ledger = path.join(directory, "helpers.json");
  writeFileSync(ledger, JSON.stringify({ previous: {
    kind: "reviewer", ticket: target, worktree: input.worktree, acceptedAt: "2026-12-08T16:00:00Z",
  } }));
  const rulings = path.join(directory, "rulings.md");
  writeFileSync(rulings, [
    "- Ruling 2026-12-08 (operator message: chat 16:00): One final review round per PR.",
  ].join("\n") + "\n");
  writeFileSync(input.brief, formatReviewContext("TASK-42", path.join(directory, "review-ticket.json"), rulings));

  // Replace only the App Server connection boundary in the spawned CLI.
  // The launcher, rulings checks, helper subprocess and turn lifecycle are real.
  const preload = path.join(home, "fake-review-transport.mjs");
  const stub = `
    import { reviewClientFixture } from ${JSON.stringify(new URL("./codex-reviewer-test-support.mjs", import.meta.url).href)};
    export function AppServerClient() { return reviewClientFixture(${JSON.stringify(input.worktree)}).client; }
    export function managedDaemon() { return { socketPath: "fixture" }; }
    export async function initializeClient() {}
  `;
  writeFileSync(preload, `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.endsWith("/core-client-process.mjs") && context.parentURL?.endsWith("/codex-review-runtime.mjs")) {
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(stub))}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    } });
  `);
  writeFileSync(path.join(home, "codex"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  // Give the isolated ledger a process identity even when ps is sandboxed.
  writeFileSync(path.join(home, "ps"), `#!/bin/sh
if [ "$1 $2 $3" = "-o lstart=,command= -p" ]; then printf 'Thu Dec 10 16:00:00 2026 fixture-%s\\n' "$4"; else exit 1; fi
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/dist/codex-reviewer.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", preload, cli, "run", "--orch-dir", directory,
    "--helper", input.helper, "--worktree", input.worktree, "--role", input.role, "--model", input.model,
    "--capabilities", input.capabilities, "--brief", input.brief, "--target", target],
  { encoding: "utf8", env: { ...process.env, HOME: home, PATH: home + path.delimiter + process.env.PATH }, timeout: 20_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(readHelper().reviewCriteria.ticket, target);
  const { report } = JSON.parse(result.stdout);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).completion.turnId, "turn-1");
});

function criticFixture(t, options) {
  const fixture = reviewFixture(t, options);
  const { input } = fixture;
  input.role = "visual-qa-critic";
  input.agentDefinition = path.join(input.worktree, "critic.md");
  writeFileSync(input.agentDefinition, "---\nname: visual-qa-critic\n---\nReview screens.\n");
  execFileSync("git", ["-C", input.worktree, "add", "critic.md"]);
  execFileSync("git", ["-C", input.worktree, "-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "critic"]);
  return fixture;
}

test("AC 12 keeps a contradiction out of defects in a reviewer receipt and critic deliverable", async t => {
  const conflict = { id: "one", blocking: true, contradicts: "keeps that label on mobile too.", question: "Should mobile use the new label?" };
  for (const create of [reviewFixture, criticFixture]) {
    const { input, client, runtimeRead } = create(t, { finalBody: identity => JSON.stringify({ ...identity, findings: [conflict] }) });
    const run = await runManagedReviewer(input, async () => client);
    const file = run.visualQa ?? (await acceptManagedReviewer({ ...input, report: run.report }, runtimeRead)).receipt;
    const result = JSON.parse(readFileSync(file));
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.questions, [{ kind: "QUESTION", contradicts: conflict.contradicts, question: conflict.question }]);
  }
});

test("an unmatched question is recorded while the reviewer and critic both finish", async t => {
  const questions = [{ contradicts: "a paraphrase of the label ruling", question: "Should mobile use the new label?" }];
  const finalBody = identity => JSON.stringify({ ...identity, findings: [], questions });
  const { input, client, runtimeRead } = reviewFixture(t, { finalBody });
  const { report } = await runManagedReviewer(input, async () => client);
  const { receipt } = await acceptManagedReviewer({ ...input, report }, runtimeRead);
  const saved = JSON.parse(readFileSync(receipt, "utf8"));
  assert.deepEqual(saved.questions, [{ kind: "QUESTION", ...questions[0], unmatched: true }]);
  const problems = reviewReceiptProblems([saved], saved.source).problems.filter(problem => problem.startsWith(input.role + ":"));
  assert.deepEqual(problems, []);
  const critic = criticFixture(t, { finalBody });
  const finished = await runManagedReviewer(critic.input, async () => critic.client);
  const criticReport = JSON.parse(readFileSync(finished.report, "utf8"));
  assert.match(criticReport.reviewWarnings.join(" "), /QUESTION quotes no bound criterion or ruling.*Should mobile use the new label\?/);
  assert.equal(critic.readHelper().abandonedAt, undefined);
  assert.ok(critic.readHelper().finalizedAt);
});

test("AC-8 R-09 R-10: a managed reviewer of a two-ticket unit gets both tickets' criteria and rulings, and a contradiction in the second ticket becomes a QUESTION", async t => {
  const conflict = { id: "two", blocking: true, contradicts: "Show the count beside each group header.", question: "Should the count stay beside each header?" };
  const { input, calls, client, runtimeRead, readHelper } = reviewFixture(t, { finalBody: identity => JSON.stringify({ ...identity, findings: [conflict] }) });
  writeFileSync(path.join(input.worktree, ".git", "vibe-session.json"), JSON.stringify({ liveTicket: "TASK-42", memberTickets: ["TASK-43"], flagKeys: { surfaces: [] } }));
  const member = path.join(input.orchDir, "member-ticket.json");
  writeFileSync(member, JSON.stringify({ slug: "TASK-43", latestVersion: 1,
    version: { version: 1, content: "## Acceptance criteria\n- [ ] Show the count beside each group header.\n", contentTruncated: false } }));
  const program = path.join(input.orchDir, "fixture-rulings.md");
  writeFileSync(program, readFileSync(program, "utf8") + "\n- Ruling 2026-01-04 (operator message: transcript 2): TASK-43 counts archived rows too.\n");
  const unitBrief = formatReviewContext(["TASK-42", "TASK-43"], [path.join(input.orchDir, "review-ticket.json"), member], program);
  writeFileSync(input.brief, "Review the source for regressions.\n\n" + formatReviewContext("TASK-42", path.join(input.orchDir, "review-ticket.json"), program));
  await assert.rejects(runManagedReviewer(input, async () => { throw new Error("opened client"); }), /also delivers TASK-43/);
  writeFileSync(input.brief, "Review the source for regressions.\n\n" + unitBrief);
  const run = await runManagedReviewer(input, async () => client);
  const sent = calls.find(([name]) => name === "turn/start")[1].input[0].text;
  for (const words of ["Keep the original label.", "keeps that label on mobile too.", "Show the count beside each group header.", "TASK-43 counts archived rows too."]) {
    assert.ok(sent.includes(words), words);
  }
  assert.deepEqual(readHelper().reviewCriteria.tickets.map(entry => entry.ticket), ["TASK-42", "TASK-43"]);
  const result = JSON.parse(readFileSync((await acceptManagedReviewer({ ...input, report: run.report }, runtimeRead)).receipt));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.questions, [{ kind: "QUESTION", contradicts: conflict.contradicts, question: conflict.question }]);
});

test("AC 12 refuses missing or changed tracker authority before launching any final helper kind", t => {
  const { input } = reviewFixture(t);
  // A session with a live ticket: since GR-8, only there does a critic still need its review-ticket block.
  writeFileSync(path.join(input.worktree, ".git", "vibe-session.json"), JSON.stringify({ liveTicket: "TASK-42", flagKeys: { surfaces: [] } }));
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const args = [input.orchDir, "start", "review", "--runtime", "codex", "--role", input.role, "--worker-id", "native",
    "--worktree", input.worktree, "--agent-definition", input.definitionPath, "--capabilities", input.capabilities, "--brief", input.brief];
  const complete = readFileSync(input.brief, "utf8");
  for (const kind of ["reviewer", "verifier", "critic"]) {
    writeFileSync(input.brief, "Review without a ticket.");
    const missing = spawnSync(process.execPath, [cli, ...args, "--kind", kind], { encoding: "utf8" });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /tracker by slug.*review-ticket/);
  }
  writeFileSync(input.brief, complete);
  writeFileSync(path.join(input.orchDir, "rulings.md"), "- Ruling 2026-01-03 (ticket: operator): TASK-42 requires a second label.");
  const omitted = spawnSync(process.execPath, [cli, ...args, "--kind", "reviewer"], { encoding: "utf8" });
  assert.match(omitted.stderr, /tracker by slug.*review-ticket/);
  writeFileSync(path.join(input.orchDir, "review-ticket.json"), "{}");
  const changed = spawnSync(process.execPath, [cli, ...args, "--kind", "reviewer"], { encoding: "utf8" });
  assert.match(changed.stderr, /tracker by slug.*review-ticket/);
  assert.throws(() => readFileSync(path.join(input.orchDir, "helpers.json")), { code: "ENOENT" });
});

test("AC-10 W-18 GR-8: a ticketless session's visual critic starts with no review-ticket block and is accepted, and a ticketed session without its block is refused at start", async t => {
  const helpersCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const { input, client, readHelper } = criticFixture(t);
  writeFileSync(input.brief, "Review the changed screens.");
  const { visualQa, report } = await runManagedReviewer(input, async () => client);
  assert.equal(readHelper().reviewCriteria, null, "the ticketless critic binds no review criteria");
  const accepted = spawnSync(process.execPath, [helpersCli, input.orchDir, "accepted", input.helper, "--report", report], { encoding: "utf8" });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(readHelper().acceptedAt, "the critic is accepted");
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.deepEqual(visualQaFindingsProblems(visualQa, head, null, null, null, input.worktree), [], "its findings pass the gate through the accepted record");

  const ticketed = criticFixture(t, { directory: input.orchDir, helper: "ticketed" });
  writeFileSync(path.join(ticketed.input.worktree, ".git", "vibe-session.json"), JSON.stringify({ liveTicket: "TASK-42", flagKeys: { surfaces: [] } }));
  writeFileSync(ticketed.input.brief, "Review the changed screens.");
  const start = spawnSync(process.execPath, [helpersCli, ticketed.input.orchDir, "start", "ticketed", "--kind", "critic", "--runtime", "codex",
    "--role", "visual-qa-critic", "--worker-id", "native", "--worktree", ticketed.input.worktree, "--agent-definition", ticketed.input.agentDefinition,
    "--capabilities", ticketed.input.capabilities, "--brief", ticketed.input.brief], { encoding: "utf8" });
  assert.notEqual(start.status, 0, "a session with a live ticket and no block is refused at start");
  assert.match(start.stderr, /tracker by slug.*review-ticket/);
  assert.equal(JSON.parse(readFileSync(path.join(input.orchDir, "helpers.json"), "utf8")).ticketed, undefined, "nothing is registered");
});

test("AC-10 W-18 GR-8 ADV-R14-2: in a ticketless session a reviewer role started as a critic with no review-ticket block is refused at start", t => {
  const helpersCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const { input } = criticFixture(t, { helper: "posing" });
  writeFileSync(input.brief, "Review the changed screens.");
  // The reviewer's own definition, so only the missing block can refuse the start.
  const definition = path.join(input.worktree, "adversarial.md");
  writeFileSync(definition, "---\nname: vibe-adversarial-reviewer\n---\nReview the change.\n");
  execFileSync("git", ["-C", input.worktree, "add", "adversarial.md"]);
  execFileSync("git", ["-C", input.worktree, "-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "reviewer"]);
  const start = spawnSync(process.execPath, [helpersCli, input.orchDir, "start", "posing", "--kind", "critic", "--runtime", "codex",
    "--role", "vibe-adversarial-reviewer", "--worker-id", "native", "--worktree", input.worktree, "--agent-definition", definition,
    "--capabilities", input.capabilities, "--brief", input.brief], { encoding: "utf8" });
  assert.notEqual(start.status, 0, "only the visual-qa-critic role starts without its block");
  assert.match(start.stderr, /tracker by slug.*review-ticket/);
  const ledger = path.join(input.orchDir, "helpers.json");
  assert.equal(existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")).posing : undefined, undefined, "nothing is registered");
});

test("ISS-15150 fleet guidance puts the head-bound critic between local commit and ready", () => {
  const skill = readFileSync(new URL("../../../skills/fleet-orchestrator/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /For a UI diff, code review and verification may run on the uncommitted diff\.[^\n]*head-bound[^\n]*local unpushed commit[^\n]*amend or new commit[^\n]*rerun the critic on the new head before `--ready`/i);
});

test("ISS-15150 the managed critic refuses dirty source before starting its review turn", async t => {
  const { input, client, calls } = criticFixture(t);
  writeFileSync(path.join(input.worktree, "uncommitted.txt"), "pending UI fix\n");
  await assert.rejects(runManagedReviewer(input, async () => client),
    /code review and verification may run on the uncommitted diff[^\n]*local unpushed commit[^\n]*amend or new commit[^\n]*rerun the critic on the new head before --ready/i);
  assert.ok(!calls.some(([method]) => method === "turn/start"));
});

test("DT-10 AC-10 managed repository critic produces only ready-gate findings for the registered head", async t => {
  const { input, client, readHelper } = criticFixture(t);
  const { visualQa } = await runManagedReviewer(input, async () => client);
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(readFileSync(visualQa)), { head, findings: [] });
  // AC-10: the coordinator accepts the critic as documented before any gate reads its findings.
  const helpersCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  execFileSync(process.execPath, [helpersCli, input.orchDir, "accepted", input.helper, "--report", readHelper().finalReportPath]);
  const boardCli = fileURLToPath(new URL("../../../skills/fleet-orchestrator/scripts/board.mjs", import.meta.url));
  const program = path.join(input.orchDir, "programs", "critic-test");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(input.orchDir, "current"), "critic-test\n");
  const placement = path.join(program, "placement.json");
  writeFileSync(placement, JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: ["visual"] }));
  execFileSync(process.execPath, [boardCli, program, "placement", "#1", "--evidence", placement]);
  // AC-10: the board reads the fleet ledger's accepted critic (kept in its own directory, as when both commands share
  // one orchDir) for the row's worktree.
  copyFileSync(path.join(input.orchDir, "helpers.json"), path.join(program, "helpers.json"));
  execFileSync(process.execPath, [boardCli, program, "writer", "author", "--tickets", "#1", "--ready", head, "--visual-qa", visualQa,
    "--where", "remote", "--worktree", input.worktree, "--head", head, "--base", "b".repeat(40)]);
  const row = JSON.parse(readFileSync(path.join(program, "board.json"))).writers.author;
  assert.equal(row.visualQa.findings.path, visualQa);
  // Even previously accepted findings cannot declare a later UI commit ready.
  writeFileSync(input.agentDefinition, readFileSync(input.agentDefinition, "utf8") + "\nA post-review fix.\n");
  execFileSync("git", ["-C", input.worktree, "-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qam", "fix UI"]);
  const newHead = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.notEqual(newHead, head);
  const stale = spawnSync(process.execPath, [boardCli, program, "writer", "author", "--tickets", "#1", "--ready", newHead, "--visual-qa", visualQa,
    "--head", newHead], { encoding: "utf8" });
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, new RegExp(`ran on ${head}, not the current source`));
  assert.equal(JSON.parse(readFileSync(path.join(program, "board.json"))).writers.author.ready, head);
  assert.equal(readHelper().kind, "critic");
  await assert.rejects(acceptManagedReviewer({ ...input, report: readHelper().finalReportPath }), /finalized report/);
  assert.throws(() => readFileSync(path.join(path.dirname(visualQa), "receipt.json")), { code: "ENOENT" });
});

test("a managed critic finalizes a head-bound record with uncaptured reasons", async t => {
  const uncaptured = [{
    path: "apps/desktop/src/renderer/types/desktop-api.d.ts",
    reason: "type declaration only",
    verdict: "accepted",
  }];
  const { input, client } = criticFixture(t, {
    finalBody: result => JSON.stringify({ ...result, findings: [], uncaptured }),
  });
  const { visualQa, report } = await runManagedReviewer(input, async () => client);
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(readFileSync(visualQa)), { head, findings: [], uncaptured });
  assert.equal(JSON.parse(readFileSync(report)).findings.path, realpathSync(visualQa));
});

test("ISS-16244 a managed critic prints the capture gaps its finalization found", async t => {
  const { input, client, readHelper } = criticFixture(t);
  const git = (...args) => execFileSync("git", ["-C", input.worktree, "-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args]);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  mkdirSync(path.join(input.worktree, "apps/app"), { recursive: true });
  writeFileSync(path.join(input.worktree, "apps/app/header.tsx"), "export const Header = () => null;\n");
  git("add", "apps");
  git("commit", "-qm", "header");
  writeFileSync(path.join(input.worktree, ".git", "vibe-session.json"), JSON.stringify({ branch: "review", flagKeys: { surfaces: [] }, provider: { state: "bound",
    name: "vibe-closedloop-provider", capabilities: ["recipes"], root: fileURLToPath(new URL("../../../../vibe-closedloop-provider", import.meta.url)) } }));
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  await runManagedReviewer(input, async () => client);
  assert.ok(readHelper().finalizedAt, "a gap never stops the critic");
  assert.equal(warnings.filter(message => /visual-qa-critic: visual QA needs captured rounds[^]*capture it before accepting this report/.test(message)).length, 1, warnings.join("\n"));
});

test("AC-10 W-09: a managed critic's findings are fingerprinted at finalization, pass the gate once accepted, and are refused when changed", async t => {
  const helpersCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const accept = (input, report) => spawnSync(process.execPath, [helpersCli, input.orchDir, "accepted", input.helper, "--report", report], { encoding: "utf8" });
  const { input, client, readHelper } = criticFixture(t);
  const { visualQa, report: finalReport } = await runManagedReviewer(input, async () => client);
  assert.equal(realpathSync(finalReport), readHelper().finalReportPath, "the run returns the final report the accept step names");
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const report = JSON.parse(readFileSync(finalReport, "utf8"));
  assert.equal(report.findings.path, realpathSync(visualQa), "the final report fingerprints the findings file");
  assert.match(visualQaFindingsProblems(visualQa, head, null, null, null, input.worktree).join(" "), /no accepted visual-qa-critic report names these findings/);
  const accepted = accept(input, finalReport);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(visualQaFindingsProblems(visualQa, head, null, null, null, input.worktree), [], "the accepted critic's findings pass");
  writeFileSync(visualQa, JSON.stringify({ head, findings: [{ id: "F9", touchedSurface: false }] }) + "\n");
  assert.match(visualQaFindingsProblems(visualQa, head, null, null, null, input.worktree).join(" "), /changed after the visual-qa-critic accepted them/);

  const second = criticFixture(t);
  const run = await runManagedReviewer(second.input, async () => second.client);
  writeFileSync(run.visualQa, JSON.stringify({ head, findings: [{ id: "F9", touchedSurface: false }] }) + "\n");
  const refused = accept(second.input, second.readHelper().finalReportPath);
  assert.notEqual(refused.status, 0, "findings edited before acceptance are refused");
  assert.match(refused.stderr, /Evidence changed|managed critic findings differ from its finalized result/);
  assert.equal(second.readHelper().acceptedAt, undefined);
});

test("AC-10 W-09: final binds a managed critic's findings file only when it is exactly the record its inline result gives", t => {
  const { input, readHelper } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, input.orchDir, ...args], { encoding: "utf8" });
  const session = "managed-critic", turn = "critic-turn";
  const definition = path.join(input.orchDir, "critic.md");
  writeFileSync(definition, "---\nname: visual-qa-critic\n---\nInspect the captures.");
  assert.equal(run("start", input.helper, "--runtime", "codex", "--kind", "critic", "--role", "visual-qa-critic", "--worktree", input.worktree,
    "--worker-id", session, "--agent-definition", definition, "--capabilities", input.capabilities, "--brief", input.brief).status, 0);
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const output = path.join(input.orchDir, "final.txt"), page = path.join(input.orchDir, "thread.json"), findings = path.join(input.orchDir, "findings.json");
  const uncaptured = [{ path: "apps/app/types.d.ts", reason: "type declaration only", verdict: "accepted" }];
  writeFileSync(output, JSON.stringify({ head, findings: [], uncaptured }) + "\n" + finalMarker(readHelper(), { sessionId: session, turnId: turn }));
  writeFileSync(page, JSON.stringify({ thread: { id: session, cwd: input.worktree, turns: [{ id: turn, status: "completed" }] } }));
  const final = (out) => run("final", input.helper, "--deliverable", output, "--session-id", session, "--turn-id", turn,
    "--completion-event", page, "--findings", findings, "--out", path.join(input.orchDir, out));
  writeFileSync(findings, JSON.stringify({ head, findings: [], uncaptured: [{ ...uncaptured[0], reason: "edited" }] }));
  const differs = final("differs.json");
  assert.notEqual(differs.status, 0);
  assert.match(differs.stderr, /managed critic findings differ from its finalized result/);
  assert.equal(readHelper().finalizedAt, undefined, "nothing is finalized");
  // The finalized report carries the warning without changing the fingerprinted findings.
  const asked = { contradicts: "a paraphrase of the label ruling", question: "Should mobile use the new label?" };
  writeFileSync(output, JSON.stringify({ head, findings: [], uncaptured, questions: [asked] }) + "\n" + finalMarker(readHelper(), { sessionId: session, turnId: turn }));
  writeFileSync(findings, JSON.stringify({ head, findings: [], uncaptured, questions: [{ kind: "QUESTION", ...asked, unmatched: true }] }));
  const unmatched = final("unmatched.json");
  assert.equal(unmatched.status, 0, unmatched.stderr);
  assert.match(unmatched.stderr, /QUESTION quotes no bound criterion or ruling.*Should mobile use the new label\?/);
  assert.ok(readHelper().finalizedAt, "the warning is recorded on the finalized report");
  const bound = JSON.parse(readFileSync(path.join(input.orchDir, "unmatched.json"), "utf8"));
  assert.equal(bound.findings.path, realpathSync(findings));
  assert.match(bound.reviewWarnings.join(" "), /QUESTION quotes no bound criterion or ruling/);
});

test("ISS-16215 AC-8 a managed critic's identity comes from its launch, and a checkout changed since then is refused", async t => {
  const { input, client, readHelper } = criticFixture(t, { finalBody: result => JSON.stringify({ ...result, head: "0".repeat(39),
    source: { diffSha256: "short" }, workerId: "copied-wrong" }) });
  const { visualQa } = await runManagedReviewer(input, async () => client);
  const { head } = readHelper().source;
  assert.deepEqual(JSON.parse(readFileSync(visualQa, "utf8")), { head, findings: [] });
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const accepted = spawnSync(process.execPath, [cli, input.orchDir, "accepted", input.helper, "--report", readHelper().finalReportPath], { encoding: "utf8" });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(visualQaFindingsProblems(visualQa, head, null, null, null, input.worktree), []);

  const moved = criticFixture(t, { finalBody: result => {
    writeFileSync(path.join(moved.input.worktree, "orchard.txt"), "changed after launch\n");
    return JSON.stringify(result);
  } });
  await assert.rejects(runManagedReviewer(moved.input, async () => moved.client), /helper source changed since start/);
  assert.equal(moved.readHelper().finalizedAt, undefined);
});

test("DT-10 AC-10 rejects malformed findings before publishing", async t => {
  for (const [change, message] of [[{ findings: [{}] }, /boolean touchedSurface/],
    [{ findings: [{ touchedSurface: true }] }, /no summary/]]) {
    const { input, client, readHelper } = criticFixture(t, { finalBody: result => JSON.stringify({ ...result, ...change }) });
    await assert.rejects(runManagedReviewer(input, async () => client), message);
    assert.ok(readHelper().abandonedAt);
    assert.equal(readHelper().finalizedAt, undefined);
  }
});

test("DT-10 AC-10 shipped CLI accepts the critic flags and rejects a definition outside the source before launch", t => {
  const { input } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/dist/codex-reviewer.mjs", import.meta.url));
  const args = [cli, "run", "--orch-dir", input.orchDir, "--helper", input.helper, "--role", "visual-qa-critic",
    "--worktree", input.worktree, "--capabilities", input.capabilities, "--brief", input.brief, "--model", input.model];
  assert.match(spawnSync(process.execPath, args, { encoding: "utf8" }).stderr, /require --agent-definition/);
  const outside = spawnSync(process.execPath, [...args, "--agent-definition", input.brief], { encoding: "utf8" });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /definition must belong to the source repository/);
});

test("F12 an actionable critic finding reaches the writer and a resolved finding reaches readiness", async t => {
  const { findingProblems } = await import("../../../skills/fleet-orchestrator/scripts/finding-brief.mjs");
  const { visualQaFindingsProblems } = await import("../../vibe/scripts/required-visual-qa.mjs");
  const finding = { id: "F1", touchedSurface: true, summary: "Button is clipped", route: "/edit", viewport: "800x600", selector: "#save" };
  for (const disposition of [undefined, "fixed: 1234567"]) {
    const { input, client } = criticFixture(t, { finalBody: result => JSON.stringify({ ...result, findings: [{ ...finding, disposition }] }) });
    const { visualQa } = await runManagedReviewer(input, async () => client);
    const artifact = JSON.parse(readFileSync(visualQa));
    assert.deepEqual(findingProblems(artifact.findings), []);
    assert.equal(visualQaFindingsProblems(visualQa, artifact.head).length, disposition ? 0 : 1);
  }
});

test("AC-8: helper registration uses the YAML name of a repository critic", t => {
  const { input } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const critic = "visual-qa-critic";
  const cases = [
    [critic, `name: ${critic}`], [critic, `name: "${critic}"`], [critic, `name: '${critic}'`],
    [critic, `{\nname: ${critic}\n}`],
    [critic, `name: ${critic}`, undefined, { opening: "\uFEFF---" }],
    [critic, `name: ${critic}`, undefined, { closing: "--- " }],
    [critic, `name: ${critic}`, undefined, { opening: "---\t" }],
    ["api-architect", "name: api-architect\ndescription: Reviews routes in apps/api: thin routes and service logic."],
    [critic, "name: another-critic", /canonical agent definition does not name the requested role/],
    [critic, `name:  ${critic}\n  assistant\ndescription: Legacy: text.`, /canonical agent definition does not name the requested role/],
    [critic, `name: >- # folded role\n  ${critic}\ndescription: Legacy: text.`],
    [critic, `name: ${critic}\nname: other`, /top-level string name/],
    [critic, `metadata:\n  name: ${critic}`, /top-level string name/],
    [critic, "name: true", /top-level string name/],
  ];
  for (const [index, [role, metadata, refusal, { opening = "---", closing = "---" } = {}]] of cases.entries()) {
    const definition = path.join(input.orchDir, `critic-${index}.md`);
    writeFileSync(definition, `${opening}\n${metadata}\n${closing}\nname: ${role}\n`);
    const result = spawnSync(process.execPath, [cli, input.orchDir, "start", `critic-${index}`, "--kind", "critic",
      "--worktree", input.worktree, "--runtime", "codex", "--worker-id", `critic-thread-${index}`, "--role", role,
      "--agent-definition", definition, "--capabilities", input.capabilities, "--brief", input.brief], { encoding: "utf8" });
    if (refusal) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, refusal);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test("ADV2-2 review helper registration refuses a brief naming a repository script missing from the review worktree", t => {
  const { input } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  // The review worktree is a plugin checkout, so a repository-qualified script names its own source.
  const pluginRoot = path.join(input.worktree, "plugins", "vibe");
  mkdirSync(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version: "0.0.1" }));
  mkdirSync(path.join(pluginRoot, "skills", "vibe", "scripts"), { recursive: true });
  const script = "plugins/vibe/skills/vibe/scripts/not-yet-added.mjs";
  const brief = path.join(input.orchDir, "source-brief.md");
  writeFileSync(brief, reviewBrief(input.orchDir, `Review ${script} for regressions.`));
  const critic = path.join(input.orchDir, "critic.md");
  writeFileSync(critic, "---\nname: visual-qa-critic\n---\nname: visual-qa-critic\n");
  const kinds = [["reviewer", input.role, input.definitionPath],
    ["verifier", "vibe-verify-worker", fileURLToPath(new URL("../../../agents/vibe-verify-worker.md", import.meta.url))],
    ["critic", "visual-qa-critic", critic]];
  const register = (kind, role, definition, suffix) => spawnSync(process.execPath, [cli, input.orchDir, "start", `${kind}-${suffix}`,
    "--kind", kind, "--worktree", input.worktree, "--runtime", "codex", "--worker-id", `${kind}-thread-${suffix}`, "--role", role,
    "--agent-definition", definition, "--capabilities", input.capabilities, "--brief", brief], { encoding: "utf8" });
  for (const [kind, role, definition] of kinds) {
    const refused = register(kind, role, definition, "missing");
    assert.notEqual(refused.status, 0, kind);
    assert.match(refused.stderr, /not-yet-added\.mjs: plugin script is not a contained regular file in the review worktree/, kind);
  }
  writeFileSync(path.join(input.worktree, script), "export {};\n");
  for (const [kind, role, definition] of kinds) {
    const accepted = register(kind, role, definition, "present");
    assert.equal(accepted.status, 0, `${kind}: ${accepted.stderr}`);
  }
});

test("direct Codex helper registration accepts a readable symlinked brief", t => {
  const { input, readHelper } = reviewFixture(t);
  const link = path.join(input.orchDir, "linked-brief.md");
  symlinkSync(input.brief, link);
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, input.orchDir, "start", input.helper, "--kind", "reviewer",
    "--worktree", input.worktree, "--runtime", "codex", "--worker-id", "direct-thread", "--role", input.role,
    "--agent-definition", input.definitionPath, "--capabilities", input.capabilities, "--brief", link], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readHelper().brief, link);
});

test("a managed relative brief uses the orchestration directory and binds its symlink target", async t => {
  const { input, client, calls, readHelper } = reviewFixture(t);
  const name = "review-instructions.md";
  const intended = readFileSync(input.brief);
  symlinkSync(input.brief, path.join(input.orchDir, name));
  const decoy = "Instructions from the caller directory.";
  writeFileSync(path.join(input.worktree, name), decoy);
  const previous = process.cwd();
  try {
    process.chdir(input.worktree);
    await runManagedReviewer({ ...input, brief: name }, async () => client);
  } finally {
    process.chdir(previous);
  }
  const prompt = calls.find(([method]) => method === "turn/start")[1].input[0].text;
  assert.ok(prompt.includes(intended.toString("utf8")));
  assert.ok(!prompt.includes(decoy));
  assert.deepEqual(readHelper().briefEvidence, { path: input.brief, sha256: createHash("sha256").update(intended).digest("hex") });
});

test("changed launch inputs stop the registered helper before its review turn", async t => {
  for (const field of ["brief", "capabilities"]) {
    const { input, client, calls, readHelper } = reviewFixture(t);
    await assert.rejects(runManagedReviewer(input, async () => {
      writeFileSync(input[field], field === "brief" ? reviewBrief(input.orchDir, "Updated instructions") : "[]");
      return client;
    }), /Reviewer inputs changed before registration/);
    assert.ok(readHelper().abandonedAt);
    assert.equal(calls.some(([method]) => method === "turn/start"), false);
  }
});

test("documented team and critic recipes reach the native receipt and visual-QA consumers", async t => {
  const fleet = readFileSync(new URL("../../../skills/fleet-orchestrator/SKILL.md", import.meta.url), "utf8");
  const handoff = readFileSync(new URL("../../../skills/handoff/references/handoff-pr.md", import.meta.url), "utf8");
  assert.match(handoff, /codex-reviewer\.mjs team .*--base <target-ref> .*--brief <file>/);
  assert.match(handoff, /Findings are advisory/);
  const { input, readHelper } = reviewFixture(t);
  const cli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, input.orchDir, ...args], { encoding: "utf8" });
  const session = "native-critic", turn = "critic-turn";
  const definition = path.join(input.orchDir, "critic.md");
  writeFileSync(definition, "---\nname: visual-qa-critic\n---\nInspect the captures.");
  assert.match(fleet, /--kind reviewer\|verifier\|critic/);
  run("start", input.helper, "--runtime", "codex", "--kind", "critic", "--role", "visual-qa-critic", "--worktree", input.worktree,
    "--worker-id", session, "--agent-definition", definition, "--capabilities", input.capabilities, "--brief", input.brief);
  const page = path.join(input.orchDir, "thread.json"), output = path.join(input.orchDir, "final.txt");
  const report = path.join(input.orchDir, "report.json"), findings = path.join(input.orchDir, "findings.json");
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(findings, JSON.stringify({ head, findings: [] }));
  writeFileSync(output, findings + "\n" + finalMarker(readHelper(), { sessionId: session, turnId: turn }));
  writeFileSync(page, JSON.stringify({ thread: { id: session, cwd: input.worktree, turns: [{ id: turn, status: "completed" }] } }));
  const substitutions = { "<name>": input.helper, "<file>": output, "<id>": session, "<turn>": turn, "<page>": page, "<report>": report };
  for (const action of ["final", "accepted"]) {
    const template = [...fleet.matchAll(/`helpers\.mjs <orchDir> ([^`]+)`/g)].map(match => match[1])
      .find(command => command.startsWith(action + " ") && (action === "accepted" || command.includes("--completion-event")));
    assert.ok(template, "documented critic " + action + " command");
    const args = template.split(" ").map(word => substitutions[word] ?? word);
    if (action === "final") {
      const eventIndex = args.indexOf("--completion-event");
      assert.throws(() => run(...args.filter((_, i) => i !== eventIndex && i !== eventIndex + 1)), /runtime completion evidence/);
      const completed = readFileSync(page, "utf8");
      const moved = JSON.parse(completed);
      moved.thread.cwd = input.orchDir;
      writeFileSync(page, JSON.stringify(moved));
      assert.throws(() => run(...args), /checkout differs/);
      writeFileSync(page, completed);
    }
    run(...args);
  }
  assert.ok(readHelper().acceptedAt);
  assert.deepEqual(visualQaFindingsProblems(findings, head, null, null, null, input.worktree), []);
  const accepted = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(accepted.findings.path, realpathSync(findings));
  writeFileSync(findings, JSON.stringify({head, findings: []}, null, 2));
  assert.match(visualQaFindingsProblems(findings, head, null, null, null, input.worktree).join(" "), /fingerprint|changed|match/i);

});

test("ISS-14883 AC-7 when changed files need captures a native critic's findings file passes the visual-QA gate and the managed critic's record is refused with the working route", async t => {
  const paths = ["apps/app/board.tsx"];
  const gate = (file, input) => {
    const git = (...args) => execFileSync("git", ["-C", input.worktree, ...args], { encoding: "utf8" }).trim();
    return visualQaFindingsProblems(file, git("rev-parse", "HEAD"), git, null, { paths }, input.worktree);
  };
  const native = criticFixture(t);
  const { input } = native;
  const helpers = (...args) => execFileSync(process.execPath, [helperCli, input.orchDir, ...args], { encoding: "utf8" });
  helpers("start", input.helper, "--runtime", "codex", "--kind", "critic", "--role", "visual-qa-critic", "--worktree", input.worktree,
    "--worker-id", "native-critic", "--agent-definition", input.agentDefinition, "--capabilities", input.capabilities, "--brief", input.brief);
  const [page, output, report, findings] = ["thread.json", "final.txt", "report.json", "findings.json"].map(name => path.join(input.orchDir, name));
  const head = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(findings, JSON.stringify(capturedFindings(input.orchDir, { head, findings: [] }, paths)));
  writeFileSync(output, findings + "\n" + finalMarker(native.readHelper(), { sessionId: "native-critic", turnId: "critic-turn" }));
  writeFileSync(page, JSON.stringify({ thread: { id: "native-critic", cwd: input.worktree, turns: [{ id: "critic-turn", status: "completed" }] } }));
  helpers("final", input.helper, "--deliverable", output, "--session-id", "native-critic", "--turn-id", "critic-turn", "--completion-event", page, "--out", report);
  assert.match(gate(findings, input).join(" "), /no accepted visual-qa-critic report.*when changed files need captures, use a native visual-qa-critic/, "an unaccepted critic's refusal names the route that passes");
  helpers("accepted", input.helper, "--report", report);
  assert.deepEqual(gate(findings, input), []);

  const managed = criticFixture(t);
  const run = await runManagedReviewer(managed.input, async () => managed.client);
  execFileSync(process.execPath, [helperCli, managed.input.orchDir, "accepted", managed.input.helper, "--report", run.report]);
  assert.match(gate(run.visualQa, managed.input).join(" "),
    /visual QA needs captured rounds: use a native visual-qa-critic whose whole deliverable is the findings file's path, rounds included \(helpers\.mjs start, final, accepted\)/);
  const fleet = readFileSync(new URL("../../../skills/fleet-orchestrator/SKILL.md", import.meta.url), "utf8");
  assert.match(fleet, /When changed files need captures, use a native critic whose whole deliverable is the findings file's path; the managed launcher records no captures\./);
});
