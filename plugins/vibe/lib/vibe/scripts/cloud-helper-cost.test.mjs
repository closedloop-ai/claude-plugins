import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { bindHelperCost, HELPER_COST_LIMIT_USD, recordHelperCall, withHelperCost } from "./cloud-helper-cost.mjs";
import { helperState } from "./cloud-helper-launch.mjs";
import { runPrePrShards } from "./cloud-pre-pr-batch.mjs";
import { chromeRemoval } from "./cloud-routines.mjs";
import { remoteTrigger, validateCommit } from "./cloud-worker.mjs";

const HAIKU = "claude-haiku-5-5", OPUS = "claude-opus-5-6";
const priced = (usd, model = HAIKU, usage = {}) => ({ type: "result", subtype: "success", is_error: false, total_cost_usd: usd, usage, modelUsage: { [model]: { costUSD: usd } } });
const printed = (...rows) => ({ status: 0, stderr: "", stdout: rows.map((row) => JSON.stringify(row)).join("\n") });
const record = (usd, { model, ...options } = {}) => recordHelperCall({ action: "list_runs", result: printed(priced(usd, model)), ...options });
/** One cloud action whose helpers are recorded by `work`, with every warning it printed. */
async function run(work, warnings = []) {
  const result = await withHelperCost(async () => { await work(); return { passed: true }; }, { say: (line) => warnings.push(line) });
  return { result, warnings };
}
function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "helper-cost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ISS-16226 AC-75 a run's result shows its helper calls, their list price and the models", async () => {
  const { result, warnings } = await run(() => { record(0.0007); record(0.0013); record(1.4463, { action: "update", model: OPUS, settings: true }); });
  assert.deepEqual(result, { passed: true, helperCost: `3 helper calls, $1.45 at list price, ${HAIKU}, ${OPUS}` });
  assert.deepEqual(warnings, []);
  assert.equal((await run(() => record(0.0012))).result.helperCost, `1 helper call, $0.0012 at list price, ${HAIKU}`);
});

test("ISS-16226 AC-75 an unknown cost or model is shown as unknown, never as zero", async () => {
  const silent = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
  const unpriced = printed({ type: "result", subtype: "success", total_cost_usd: null });
  const cut = { status: null, stdout: '{"type":"assistant"}\n{"type":"result","total_cost', stderr: "" };
  for (const result of [silent, unpriced, cut]) {
    assert.equal((await run(() => recordHelperCall({ action: "run", result }))).result.helperCost, "1 helper call, cost unknown, model unknown");
  }
  const mixed = await run(() => { record(0.5); recordHelperCall({ action: "run", result: silent }); recordHelperCall({ action: "run", result: unpriced }); });
  assert.equal(mixed.result.helperCost, `3 helper calls, at least $0.50 at list price (2 calls reported no cost), ${HAIKU}`);
});

test("ISS-16226 AC-75 a result without helper calls is unchanged, and a program that never started is no call", async () => {
  const missing = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync claude ENOENT"), { code: "ENOENT" }) };
  assert.deepEqual((await run(() => recordHelperCall({ action: "list", result: missing }))).result, { passed: true });
});

test("ISS-16226 AC-75 every real helper launch is counted: a read, its fallback and a browser removal", async (t) => {
  const home = scratch(t);
  const input = { action: "list_runs", trigger_id: "trig_a" };
  const answered = (result) => printed({ type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "one", input }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one", content: 'HTTP 200\n{"data":[]}' }] } }, result);
  const refused = { ...printed({ ...priced(0.1), is_error: true, result: "model refused" }), status: 1 };
  const replies = [refused, answered(priced(0.2, OPUS, { input_tokens: 10, output_tokens: 5 }))];
  const { result } = await run(() => remoteTrigger("list_runs", { trigger_id: "trig_a" },
    { home, cwd: home, env: {}, helper: helperState(() => {}), pause: () => {}, run: () => replies.shift() }));
  assert.equal(result.helperCost, `2 helper calls, $0.30 at list price, ${HAIKU}, ${OPUS}`);
  const removed = await run(() => chromeRemoval({ run: () => printed(priced(0.4, OPUS)) })([{ id: "trig_old", name: "old" }]));
  assert.equal(removed.result.helperCost, `1 helper call, $0.40 at list price, ${OPUS}`);
});

test("ISS-16226 AC-75 a removal that fails still names Claude's own reason", async () => {
  for (const reason of [{ result: "Chrome is not connected\nmore" }, { errors: ["Chrome is not connected"] }]) {
    const failed = { status: 1, stderr: "", stdout: JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, ...reason }) };
    await assert.rejects(chromeRemoval({ run: () => failed })([{ id: "trig_old", name: "old" }]), { message: "claude --chrome exited 1: Chrome is not connected" });
  }
});

test("ISS-16226 AC-75 a resumed poll adds to the same run, and a new launch after it ended starts again", async (t) => {
  const receipt = path.join(scratch(t), "cloud-validate.json");
  const bound = async (saved, work) => (await run(() => { bindHelperCost(receipt, saved); work(); })).result.helperCost;
  await bound(null, () => { record(0.2, { action: "update" }); record(0.1); });
  assert.equal(await bound({ status: "running" }, () => record(0.1)), `3 helper calls, $0.40 at list price, ${HAIKU}`);
  assert.equal(await bound({ status: "completed" }, () => {}), `3 helper calls, $0.40 at list price, ${HAIKU}`, "a saved result keeps its line");
  const saved = JSON.parse(readFileSync(`${receipt}.helper-cost`, "utf8")).total;
  assert.deepEqual([saved.calls, saved.unpriced, saved.causes.list_runs.calls], [3, 0, 2]);
  assert.equal(await bound({ status: "failed" }, () => { record(0.01, { action: "list" }); record(0.3, { action: "update" }); }), `2 helper calls, $0.31 at list price, ${HAIKU}`);
  writeFileSync(`${receipt}.helper-cost`, "{broken");
  assert.equal(await bound({ status: "running" }, () => record(0.1)), `1 helper call, $0.10 at list price, ${HAIKU}`);
});

test("ISS-16226 AC-75 calls made before the run's receipt is known still count", async (t) => {
  const receipt = path.join(scratch(t), "cloud-validate.json");
  const early = async (saved, work = () => {}) => (await run(() => { record(0.1); bindHelperCost(receipt, saved); work(); })).result.helperCost;
  assert.equal(await early(null, () => record(0.2)), `2 helper calls, $0.30 at list price, ${HAIKU}`);
  assert.equal(await early({ status: "running" }), `3 helper calls, $0.40 at list price, ${HAIKU}`);
  assert.equal(await early({ status: "failed", runId: "one" }, () => record(0.5, { action: "update" })), `2 helper calls, $0.60 at list price, ${HAIKU}`);
});

test("ISS-16226 AC-76 launches that fail one after another add up, until one starts a run", async (t) => {
  const receipt = path.join(scratch(t), "cloud-validate.json");
  const warnings = [];
  const launch = async (saved) => (await run(() => { bindHelperCost(receipt, saved); record(1.5, { action: "update", model: OPUS, settings: true }); }, warnings)).result.helperCost;
  const ended = { status: "failed", runId: "one" };
  for (let attempt = 1; attempt <= 3; attempt += 1) await launch(ended);
  assert.deepEqual(warnings, []);
  assert.equal(await launch(ended), `4 helper calls, $6.00 at list price, ${OPUS}`);
  assert.equal(warnings.length, 1);
  assert.equal(await launch({ status: "failed", runId: "two" }), `1 helper call, $1.50 at list price, ${OPUS}`);
});

test("ISS-16226 AC-75 a run started while another is checked keeps its own cost", async () => {
  const outer = (work) => run(async () => { record(0.1); return work(); });
  const inner = () => withHelperCost(() => { record(0.5); return { passed: true }; });
  const nested = await withHelperCost(async () => { record(0.1); return inner(); });
  assert.equal(nested.helperCost, `1 helper call, $0.50 at list price, ${HAIKU}`);
  await assert.rejects(outer(() => withHelperCost(() => { record(0.5); throw new Error("stopped"); })), { helperCost: `1 helper call, $0.50 at list price, ${HAIKU}` });
});

test("ISS-16226 AC-75 runs in one process keep separate totals, and a failed run keeps its own line", async () => {
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  const twice = (usd) => run(async () => { record(usd); await wait(); record(usd); });
  const [first, second] = await Promise.all([twice(0.1), twice(0.3)]);
  assert.deepEqual([first.result.helperCost, second.result.helperCost], [`2 helper calls, $0.20 at list price, ${HAIKU}`, `2 helper calls, $0.60 at list price, ${HAIKU}`]);
  const failing = () => withHelperCost(async () => { record(0.1); throw new Error("the run failed"); });
  await assert.rejects(failing(), { message: "the run failed", helperCost: `1 helper call, $0.10 at list price, ${HAIKU}` });
  const plan = { commit: "a".repeat(40), tree: "b".repeat(40), base: { commit: "c".repeat(40) }, tests: ["plugins/a/one.test.mjs"], reverts: [] };
  const batch = await runPrePrShards(plan, 2, failing);
  assert.equal(batch.shards[0].helperCost, `1 helper call, $0.10 at list price, ${HAIKU}`);
});

test("ISS-16226 AC-75 a validation that started no helper claims no cost", async (t) => {
  const worktree = scratch(t);
  await assert.rejects(validateCommit({ provider: "claude", worktree }, { stderr: () => {}, home: worktree }), (error) => !("helperCost" in error));
});

test("ISS-16226 AC-76 one warning names the cause when a run's helpers pass the limit, and the run goes on", async (t) => {
  assert.equal(HELPER_COST_LIMIT_USD, 5);
  const receipt = path.join(scratch(t), "cloud-validate.json");
  const warnings = [];
  const poll = (count) => run(() => {
    bindHelperCost(receipt, { status: "running" });
    for (let index = 0; index < count; index += 1) record(0.35, { model: OPUS, settings: true });
  }, warnings);
  await poll(14);
  assert.deepEqual(warnings, [], "$4.90 is under the limit");
  const { result } = await poll(3);
  assert.deepEqual(warnings, ["CLOUD_HELPER_COST: the helper calls of this cloud run have cost $5.25 at list price, above the expected $5.00. " +
    `Most of it: 15 list_runs calls for $5.25 on ${OPUS}, each loading your Claude settings. The run continues.`]);
  assert.equal(result.passed, true);
  await poll(5);
  assert.equal(warnings.length, 1, "a later poll of the same run does not repeat it");
});

test("ISS-16226 AC-76 a healthy 100 minute run stays silent, and recording never fails a run", async (t) => {
  const { warnings } = await run(() => {
    record(1.4463, { action: "update", model: OPUS, settings: true });
    for (let index = 0; index < 5; index += 1) record(0.35, { action: "get", model: OPUS, settings: true });
    for (let index = 0; index < 110; index += 1) record(0.002);
  });
  assert.deepEqual(warnings, []);
  const file = path.join(scratch(t), "file");
  writeFileSync(file, "");
  const broken = await withHelperCost(async () => { bindHelperCost(path.join(file, "receipt.json"), null); record(6); return { passed: true }; },
    { say: () => { throw new Error("closed output"); } });
  assert.match(broken.helperCost, /^1 helper call, \$6\.00/);
});
