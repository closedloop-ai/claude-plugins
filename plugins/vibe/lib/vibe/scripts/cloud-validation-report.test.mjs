import { assertPolicyAdvisory, capturePolicyStderr } from "../../../skills/vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeHome, makeCheckout, git } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { validationReportInstruction } from "./cloud-validation-report.mjs";
import { recordHelperCall } from "./cloud-helper-cost.mjs";
import { NO_EXECUTOR } from "./cloud-routines.mjs";
import { cloudFailureDetail } from "./cloud-validation-log.mjs";
import { parseValidationResult, validateCommit } from "./cloud-worker.mjs";

const REPOSITORY = "closedloop-ai/claude-plugins";
const SHA = "a".repeat(40);
const SPECS = Array.from({ length: 11 }, (_, index) => ({ name: `lane-${index + 1}`, command: `node --test selection-${index + 1}.test.mjs` }));
const EVIDENCE = "line with a multibyte boundary 🧪\n    stdout content\t".repeat(35);
const outcomes = SPECS.map(({ name }, index) => ({
  name,
  exitCode: index === 6 ? null : index % 2,
  ...(index === 6 ? { notRun: "cloud capacity did not admit the last lane" } : {}),
  stdoutTail: EVIDENCE + name,
  stderrTail: index % 2 ? "command failed\n" + EVIDENCE : "",
  diagnosis: "fixture diagnosis ".repeat(25),
}));

const request = (commit = SHA, worktree = "/fixture") => ({
  worktree, provider: "claude", model: "claude-sonnet-5-5", claudeEnvironment: "env_01Fixture", pollMs: 1000,
  repository: REPOSITORY, branch: "main", commit, lanes: SPECS,
});

/** Build an independently generated service transcript, including messages delivered out of order. */
function transcript(req, records = outcomes, { status = [], count = SPECS.length } = {}) {
  const parts = records.flatMap((lane, index) => {
    const data = Buffer.from(JSON.stringify(lane));
    const parts = Math.ceil(data.length / 700);
    return Array.from({ length: parts }, (_, part) => ({ commit: req.commit, index, part, parts,
      data: data.subarray(part * 700, (part + 1) * 700).toString("base64") }));
  });
  const summary = { commit: req.commit, provenance: { host: "vm", remote: "true", origin: `https://github.com/${REPOSITORY}`,
    commit: req.commit }, laneCount: count, status };
  return { parts, summary };
}

function log({ parts, summary }) {
  return [
    ...parts.map((record) => `[2026-11-19T21:30:00Z] assistant: VIBE_VALIDATION_LANE ${JSON.stringify(record)}`),
    `[2026-11-19T21:30:01Z] assistant: VIBE_VALIDATION_RESULT ${JSON.stringify(summary)}`,
  ].join("\n");
}

test("ISS-14476 imports all eleven lane outcomes and multibyte evidence beyond the aggregate message limit", (t) => {
  const stderr = capturePolicyStderr(t);
  const req = request();
  const brief = validationReportInstruction();
  assert.match(brief, /VIBE_VALIDATION_LANE.*"index".*"part".*"parts".*"data"/);
  const bytes = Number(/chunks of at most (\d+)/.exec(brief)[1]);
  const entry = {commit:req.commit,index:1000,part:1000,parts:1001,data:Buffer.alloc(bytes).toString("base64")};
  assert.ok(("VIBE_VALIDATION_LANE " + JSON.stringify(entry)).length < 400);
  const records = transcript(req);
  const old = "VIBE_VALIDATION_RESULT " + JSON.stringify({ ...records.summary, laneCount: undefined, lanes: outcomes });
  assert.ok(old.length > 2_000, old.length);
  assert.equal(parseValidationResult(old.slice(0, 2_000) + "… [+" + (old.length - 2_000) + " chars]", req).verification, "unverified");
  assertPolicyAdvisory(stderr(), "CLOUD_VALIDATION_UNVERIFIED", /cut off/, /recover the outcome/);
  records.parts.reverse();
  const text = log(records);
  assert.ok(text.split("\n").every((line) => line.length < 1_800));
  const result = parseValidationResult(text, req);
  assert.equal(result.passed, false);
  assert.deepEqual(result.lanes, outcomes.map((lane, index) => ({ ...lane, command: SPECS[index].command, passed: lane.exitCode === 0,
    ...(lane.exitCode !== 0 ? { firstError: lane.notRun ?? "command failed" } : {}) })));
});

test("ISS-14476 preserves missing or partial lanes and errors on ambiguous identity", (t) => {
  const stderr = capturePolicyStderr(t);
  const req = request();
  const records = transcript(req);
  const part = records.parts[0];
  const incomplete = [{ ...outcomes[0], exitCode: null }, ...outcomes.slice(1)];
  for (const [input, index, finding] of [
    [{ ...records, parts: records.parts.filter(({ index }) => index !== 2) }, 2, /lane 3 is missing/],
    [{ ...records, parts: records.parts.slice(1) }, 0, /lane 1 is missing or incomplete/],
    [transcript(req, incomplete), 0, /lane lane-1 has incomplete outcome evidence/],
    [{ ...records, summary: { ...records.summary, laneCount: 10 } }, -1, /did not report every requested lane/],
  ]) {
    const result = parseValidationResult(log(input), req);
    assert.equal(result.passed, false);
    assert.equal(result.lanes.length, SPECS.length);
    if (index >= 0) {
      assert.equal(result.lanes[index].verification, "unverified");
      assert.equal(result.lanes[index].passed, false);
      assert.equal(result.lanes[4].passed, true);
    }
    assertPolicyAdvisory(stderr(), "CLOUD_VALIDATION_UNVERIFIED", finding, /recover the outcome/);
  }
  assert.throws(() => parseValidationResult(log({ ...records, parts: [{ ...part, commit: "b".repeat(40) }, ...records.parts.slice(1)] }), req), /another commit/);
  assert.throws(() => parseValidationResult(log(transcript(req, [outcomes[1], outcomes[0], ...outcomes.slice(2)])), req), /lane-2 where lane-1/);

});

test("ISS-16226 AC-114 a result line the log shows twice counts once, and a differing repeat is refused", (t) => {
  capturePolicyStderr(t);
  const req = request();
  const records = transcript(req);
  const once = log(records);
  const expected = parseValidationResult(once, req);
  assert.notEqual(expected.verification, "unverified");
  const printed = once.replaceAll("assistant: ", "tool_result: ");
  assert.deepEqual(parseValidationResult(`${printed}\n${once}`, req), expected, "every line, first from a command and then as a message");
  assert.deepEqual(parseValidationResult(log({ ...records, parts: [...records.parts, records.parts[0]] }), req), expected, "one line");
  const [part] = records.parts;
  assert.ok(part.parts > 1);
  const bytes = Buffer.from(part.data, "base64");
  bytes[bytes.length - 1] ^= 1;
  for (const [name, repeat] of [["other bytes", { ...part, data: bytes.toString("base64") }],
    ["fewer bytes", { ...part, data: bytes.subarray(0, -3).toString("base64") }], ["another part count", { ...part, parts: part.parts + 1 }]]) {
    assert.throws(() => parseValidationResult(log({ ...records, parts: [...records.parts, repeat] }), req),
      { message: "cloud validation lane 1 has duplicate or inconsistent parts; result refused" }, name);
  }
});

test("a refused main-sync report still names its run and the cloud's own error", async (t) => {
  const fixture = makeHome("vibe-cloud-main-sync-refusal-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "checkout");
  makeCheckout({ ...fixture, checkout: worktree, remoteUrl: `https://github.com/${REPOSITORY}.git` });
  const req = { ...request(git(worktree, ["rev-parse", "HEAD"], fixture.home), worktree), lanes: SPECS.slice(0, 1),
    resultArtifact: { path: "eval/result.json", branch: "vibe-eval-results/fixture" } };
  const refusal = "exact-tree-check: main-sync inputs differ from the witness: docs/index.json";
  const report = `[2026-11-19T21:29:59Z] tool_result: ${refusal}\n` + log(transcript(req, outcomes.slice(0, 1), { count: 5 }));
  const remote = (action, payload) => {
    if (action === "create" || action === "update") return { trigger: { id: "standing-refusal", mcp_connections: [] } };
    if (action === "run") return { run_id: "run-refusal", session_id: "session-refusal" };
    if (action === "list_runs") return { data: [{ id: "run-refusal", status: "active", worker_status: "idle", session_id: "session-refusal" }] };
    if (action === "get_run_log") return { session_id: payload.session_id, log: report };
    return assert.fail("unexpected cloud action " + action);
  };
  capturePolicyStderr(t);
  await assert.rejects(validateCommit(req, { remote, executor: NO_EXECUTOR, sleep: async () => {}, home: fixture.home }), (error) => {
    assert.match(error.message, /reported 5 lanes where 1 was requested/);
    assert.ok(error.message.includes(refusal), error.message);
    assert.match(error.message, /Session session-refusal\./);
    return true;
  });
  assert.match(validationReportInstruction(undefined, 1), /"laneCount" \(1, the number of requested lanes, never the number of checks a lane ran\)/);
});

test("ISS-16226 AC-118: only a brief with one named lane carries a name, and an ordinary lane is read by its exact name", () => {
  assert.match(validationReportInstruction(undefined, 1), /Each object has "name" and "exitCode"\./);
  assert.match(validationReportInstruction(undefined, 1, "one-lane"), /Each object has "name":"one-lane", "exitCode"\./);
  const req = { ...request(), lanes: SPECS.slice(0, 1) };
  const read = (name) => parseValidationResult(log(transcript(req, [{ name, exitCode: 0 }], { count: 1 })), req);
  assert.equal(read("lane-1").passed, true);
  assert.throws(() => read("lane-1-artifact"), /reported lane lane-1-artifact where lane-1 was requested/);
});

test("ISS-16226 AC-111: a refusal of captured inputs is kept whole", () => {
  const event = "[2026-12-24T21:29:59Z] tool_result ERROR: Exit code 1\n";
  const refreshed = Array.from({ length: 6 }, (_, index) => `producer-${index} (apps/desktop/src/generated-${index}/output.ts)`).join(", ");
  const refusal = "exact-tree-check: The proof worktree does not reproduce the witness's validation inputs. For an older receipt, " +
    `capture inputs again with main-sync-inputs. Refreshed producers: ${refreshed}. Found before any check ran: Changed producer ` +
    "client (apps/desktop/src/database/generated): outputs differ, 74 files here and 75 expected.";
  assert.ok(refusal.length > 400, String(refusal.length));
  assert.equal(cloudFailureDetail(event + refusal), refusal);
  assert.equal(cloudFailureDetail(event + "exact-tree-check: " + "x".repeat(500)).length, 400, "any other failure keeps its limit");
});

for (const [label, recovers, rerun] of [
  ["repairs from the same log", true, false],
  ["replaces a still-partial run", false, false],
  ["replaces a still-partial run with --rerun", false, true],
]) test(`a partial validation ${label}`, async (t) => {
  const fixture = makeHome("vibe-cloud-lane-report-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "checkout");
  makeCheckout({ ...fixture, checkout: worktree, remoteUrl: `https://github.com/${REPOSITORY}.git` });
  const req = { ...request(git(worktree, ["rev-parse", "HEAD"], fixture.home), worktree),
    resultArtifact: { path: "eval/result.json", branch: "vibe-eval-results/fixture" } };
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const next = hash({ original: hash(req), retryRun: "run-report-1" });
  const artifact = { ...req.resultArtifact, commit: "b".repeat(40), sha256: "c".repeat(64) };
  const complete = transcript(req, outcomes.map(lane => ({ ...lane, exitCode: 0, notRun: undefined })));
  complete.summary.artifact = artifact;
  const completeReplacement = { ...complete, summary: { ...complete.summary, artifact: { ...artifact,
    branch: `vibe-validation-results/${req.commit.slice(0, 12)}-${next.slice(0, 12)}` } } };
  const partial = log({ ...complete, parts: complete.parts.slice(1) });
  let firstLog = partial;
  let launches = 0;
  const activity = [];
  const remote = (action, payload) => {
    if (action === "create" || action === "update") return { trigger: { id: "standing-report", mcp_connections: [] } };
    if (action === "run") {
      launches++;
      activity.push(`launch ${launches}`);
      recordHelperCall({ action, result: { stdout: JSON.stringify({ type: "result", total_cost_usd: launches }) } });
      return { run_id: `run-report-${launches}`, session_id: `session-report-${launches}` };
    }
    if (action === "list_runs") return { data: Array.from({ length: launches }, (_, index) =>
      ({ id: `run-report-${index + 1}`, status: "active", worker_status: "idle", session_id: `session-report-${index + 1}` })) };
    if (action === "get_run_log") {
      activity.push(payload.session_id);
      return { session_id: payload.session_id, log: payload.session_id === "session-report-1" ? firstLog : log(completeReplacement) };
    }
    assert.fail("unexpected cloud action " + action);
  };
  const validate = (extra) => validateCommit(req, { remote, artifactReader: (_, identity) => ({ ...identity, result: { completed: true } }),
    executor: NO_EXECUTOR, sleep: async () => {}, home: fixture.home, ...extra });
  const stderr = capturePolicyStderr(t);
  const pending = validate();
  await assert.rejects(validate, /CLOUD_VALIDATION_BUSY/);
  const initial = await pending;
  assert.equal(initial.verification, "unverified");
  assert.equal(launches, 1);
  assert.equal(JSON.parse(readFileSync(initial.receipt, "utf8")).validationReport.lanes[6].stdoutTail, outcomes[6].stdoutTail);
  assertPolicyAdvisory(stderr(), "CLOUD_VALIDATION_UNVERIFIED", /lane 1 is missing or incomplete/, /recover the outcome/);

  if (recovers) firstLog = log(complete);
  activity.length = 0;
  const result = await validate({ rerun });
  assert.equal(result.passed, true);
  assert.equal(result.sessionId, `session-report-${recovers ? 1 : 2}`);
  assert.equal(result.helperCost, `1 helper call, $${recovers ? 1 : 2}.00 at list price, model unknown`, "ISS-16226 AC-75 a replacement run shows its own cost");
  assert.equal(activity.filter(entry => entry === "session-report-1").length, 1, "one read of the previous session");
  assert.equal(activity[0], "session-report-1");
  assert.deepEqual(activity.filter(entry => entry.startsWith("launch ")), recovers ? [] : ["launch 2"]);
  if (!recovers) {
    const original = JSON.parse(readFileSync(initial.receipt, "utf8"));
    assert.equal(original.previousValidationReport.lanes[6].stdoutTail, outcomes[6].stdoutTail);
    assert.equal(original.validationReport.retryIncomplete, true);
  }
  activity.length = 0;
  assert.deepEqual(await validate(), result);
  assert.deepEqual(activity, [], "the recovered complete report is cached");
});

test("private stream receipts bind both channels to this lane without including full output",()=>{
  const req=request(), base="/tmp/vibe-lane-results-ABC123/";
  const streams=index=>Object.fromEntries(["stdout","stderr"].map(channel=>[channel,{file:base+index+"."+channel,bytes:10240,sha256:"a".repeat(64)}]));
  const rows=outcomes.map((r,index)=>({...r,privateStreams:streams(index)}));
  const result=parseValidationResult(log(transcript(req,rows)),req,{managedHost:true});
  assert.deepEqual(result.lanes[0].privateStreams,streams(0));
  rows[0].privateStreams=streams(1);
  assert.throws(()=>parseValidationResult(log(transcript(req,rows)),req,{managedHost:true}),/private stream receipt/);
});

test("a missing managed stream is unverified unless the browser preflight actually failed", (t) => {
  const stderr = capturePolicyStderr(t);
  for(const [command,exitCode,diagnosis,accepted] of [
    ["node --test suite.test.mjs",0,"Chromium preflight failed",false],
    ["node --test suite.test.mjs",1,"Chromium preflight failed",false],
    ["pnpm test:storybook",1,"Chromium preflight failed: extra",false],
    ["pnpm test:storybook",1,"Chromium preflight failed",true],
  ]){
    const req={...request(),lanes:[{name:"measure",command}]};
    const row={name:"measure",exitCode,diagnosis,stdoutTail:"",stderrTail:"failed"};
    const read=()=>parseValidationResult(log(transcript(req,[row],{count:1})),req,{managedHost:true});
    const report = read();
    assert.equal(report.passed, false);
    if (accepted) assert.equal(report.verification, undefined);
    else {
      assert.equal(report.verification, "unverified");
      assertPolicyAdvisory(stderr(), "CLOUD_VALIDATION_UNVERIFIED", /measure has no private stream receipt/, /recover the outcome/);
    }
  }
});

test("one managed host invocation owns all lane stream files",()=>{
  const req={...request(),lanes:SPECS.slice(0,2)};
  const read=roots=>parseValidationResult(log(transcript(req,req.lanes.map(({name},index)=>({name,exitCode:0,privateStreams:Object.fromEntries(["stdout","stderr"].map(channel=>[channel,{file:"/tmp/vibe-lane-results-"+roots[index]+"/"+index+"."+channel,bytes:0,sha256:"a".repeat(64)}]))})),{count:2})),req,{managedHost:true});
  assert.equal(read(["AAA111","AAA111"]).passed,true);
  assert.throws(()=>read(["AAA111","BBB222"]),/private stream/);
});

/** The run log of a plain result file: the provider kept only each lane's last part, and the runner's lines are folded. */
function plainResult(lanes, rows, { artifact = true, parts = "last", record = {}, key, checkout = {}, setup = [], failure = "", damage = (sent) => sent } = {}) {
  const req = { ...request(checkout.commit, checkout.worktree), lanes, resultArtifact: { path: "eval/result.json", branch: "vibe-eval-results/fixture" } };
  const digest = key ?? createHash("sha256").update(JSON.stringify(req)).digest("hex");
  const names = [...setup, ...lanes.map(({ name }) => name)];
  const sent = transcript(req, names.map(name => ({ name, exitCode: 0, stdoutTail: EVIDENCE, stderrTail: "", diagnosis: "", ...record })),
    { count: names.length });
  if (parts === "last") sent.parts = sent.parts.filter(({ part, parts: size }) => part === size - 1);
  if (artifact === true) sent.summary.artifact = { ...req.resultArtifact, commit: "b".repeat(40), sha256: "c".repeat(64) };
  else if (artifact !== false) sent.summary.artifact = artifact;
  const runner = rows.map(row => `CLOUD_HOST_LANE_FINISHED ${digest} ${row}`).join(" ");
  const text = `[2026-12-25T21:14:02Z] tool_result: exit 0 ${runner} ${failure} CLOUD_HOST_LANE_TIME lane\n[2026-12-25T21:14:20Z] assistant: [thinking]\n${log(damage(sent))}`;
  return parseValidationResult(text, req, { managedHost: true, outcomeTransport: "eval-artifact" });
}
const ONE_LANE = [{ name: "plain", command: "node write-result.mjs" }];
/** A committed checkout for lanes that read the tree. */
function plainCheckout(t, files) {
  const fixture = makeHome("vibe-cloud-plain-result-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "checkout");
  makeCheckout({ ...fixture, checkout: worktree, remoteUrl: `https://github.com/${REPOSITORY}.git` });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), text);
  }
  git(worktree, ["add", "--all"], fixture.home);
  git(worktree, ["commit", "--quiet", "-m", "fixture files"], fixture.home);
  return { worktree, commit: git(worktree, ["rev-parse", "HEAD"], fixture.home) };
}
const summaryOf = ({ exitCode, passed, verification }) => [exitCode, passed, verification];

test("ISS-16226 AC-125: a plain result file's lane takes its outcome from the runner when the log lost the worker's record", (t) => {
  const stderr = capturePolicyStderr(t);
  for (const lane of [ONE_LANE[0], { name: "compose", command: "docker compose run check", docker: true }]) {
    const result = plainResult([lane], ["0 0 11"]);
    assert.deepEqual(result.lanes.map(summaryOf), [[0, true, undefined]], lane.name);
    assert.deepEqual([result.passed, result.verification, result.artifact.path], [true, undefined, "eval/result.json"], lane.name);
  }
  // The runner starts a lane only after its setup lanes passed, and records only the lane.
  const checkout = plainCheckout(t, { "pnpm-workspace.yaml": "packages: []\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
  const setup = plainResult(ONE_LANE, ["1 0 11"], { checkout, setup: ["setup:lockfile"] });
  assert.deepEqual(setup.lanes.map(({ name, passed }) => [name, passed]), [["setup:lockfile", true], ["plain", true]]);
  assert.equal(setup.passed, true);
  assert.equal(stderr(), "", "a lane the runner recorded is not called missing");
  const unstarted = plainResult(ONE_LANE, [], { checkout, setup: ["setup:lockfile"] });
  assert.deepEqual([unstarted.passed, ...unstarted.lanes.map(lane => lane.passed)], [false, false, false]);
});

test("ISS-16226 AC-125: a lane the runner saw fail is a failed lane, with or without its result file", (t) => {
  capturePolicyStderr(t);
  for (const [label, options] of [["no file", { artifact: false }], ["an empty file entry", { artifact: null }],
    ["a file entry without a commit", { artifact: { path: "eval/result.json", commit: null } }], ["a published file", {}],
    ["a worker record that says it passed", { artifact: false, parts: "all" }]]) {
    const result = plainResult(ONE_LANE, ["0 1 3"], options);
    assert.deepEqual(result.lanes.map(summaryOf), [[1, false, undefined]], label);
    assert.equal(result.passed, false, label);
  }
  const killed = plainResult(ONE_LANE, ["0 unrun 3"], { artifact: false, parts: "all" });
  assert.deepEqual([killed.passed, killed.lanes[0].exitCode, killed.lanes[0].passed], [false, null, false]);
  assert.equal(killed.lanes[0].notRun, "the runner recorded no exit code for this lane");
  const named = (exit) => ({ artifact: false, failure: `CLOUD_HOST_LANE_FAILED plain (exit ${exit}): result-writer: input missing` });
  assert.equal(plainResult(ONE_LANE, ["0 1 3"], named(1)).lanes[0].firstError, "result-writer: input missing");
  assert.equal(plainResult(ONE_LANE, ["0 unrun 3"], named("none")).lanes[0].notRun, "result-writer: input missing");
  const partly = plainResult([...ONE_LANE, { name: "second", command: "node --test second.test.mjs" }], ["0 0 11", "1 2 4"], { artifact: false });
  assert.deepEqual(partly.lanes.map(summaryOf), [[0, true, undefined], [2, false, undefined]]);
  assert.equal(partly.passed, false);
  assert.throws(() => plainResult(ONE_LANE, ["0 0 11"], { artifact: false }), /without a result artifact publication record/,
    "a passed lane still owes its file");
});

test("ISS-16226 AC-125: a worker record copied wrong does not cost the outcome the runner recorded", (t) => {
  capturePolicyStderr(t);
  const only = (part) => (sent) => ({ ...sent, parts: [{ ...sent.parts[0], part: 0, parts: 1, ...part }] });
  for (const [label, damage, problem] of [
    ["not base64", only({ data: "!" }), /invalid base64 payload/],
    ["not JSON", only({ data: Buffer.from("{").toString("base64") }), /lane 1 is not a JSON object/],
    ["two part counts", (sent) => ({ ...sent, parts: [sent.parts[0], { ...sent.parts[0], parts: 9 }] }), /inconsistent parts/],
  ]) {
    assert.equal(plainResult(ONE_LANE, ["0 0 11"], { damage }).passed, true, label);
    assert.deepEqual(plainResult(ONE_LANE, ["0 1 11"], { damage }).lanes.map(summaryOf), [[1, false, undefined]], label);
    assert.throws(() => plainResult(ONE_LANE, [], { damage }), problem, label);
  }
  assert.throws(() => plainResult(ONE_LANE, ["0 0 11"], { damage: only({ commit: "e".repeat(40) }) }), /another commit/);
});

test("ISS-16226 AC-125: a lane with no record that it passed is never reported as passed", (t) => {
  capturePolicyStderr(t);
  const checkout = plainCheckout(t, Object.fromEntries(["cloud-capability-probe.mjs", "cloud-capability-electron.cjs"]
    .map(name => ["plugins/vibe/lib/vibe/scripts/" + name, "fixture\n"])));
  for (const [label, lanes, rows, options] of [
    ["no runner line", ONE_LANE, []],
    ["another request's line", ONE_LANE, ["0 0 11"], { key: "d".repeat(64) }],
    ["conflicting lines", ONE_LANE, ["0 0 11", "0 1 11"]],
    ["a second lane that never ran", [...ONE_LANE, { name: "second", command: "node --test second.test.mjs" }], ["0 0 11"]],
    ["a worker record that claims the runner", ONE_LANE, [], { parts: "all", record: { recorded: true, runner: true } }],
    ["a worker record that says it failed", ONE_LANE, ["0 0 11"], { parts: "all", record: { exitCode: 1 } }],
    ["a lane whose output is its verdict", [{ name: "cloud-capabilities" }], ["0 0 11"], { checkout }],
  ]) {
    const result = plainResult(lanes, rows, options);
    assert.equal(result.passed, false, label);
    assert.equal(result.lanes.at(-1).passed, false, label);
  }
});
