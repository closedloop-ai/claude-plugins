import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { admitMeasurement, budgetFindings, recordMeasurementStart, recordReplan, recordVerdict, releaseMeasurement,
  setMeasurementBudget } from "./run-ledger.mjs";

const RECORD = fileURLToPath(new URL("../../../skills/fleet-orchestrator/scripts/fleet-run-record.mjs", import.meta.url));
const T0 = Date.parse("2026-12-21T12:00:00Z");
const HOUR = 3_600_000;
const SUBJECT = { ticket: "TASK-7", attempt: 1 };

function program(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "measurement-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (executionId, { now = T0, ...subject } = {}) => {
    const admission = await admitMeasurement(dir, { ...SUBJECT, ...subject, executionId, now });
    if (admission.admitted) await recordMeasurementStart(dir, { executionId, now });
    return admission;
  };
  const runs = async (count, prefix, options) => {
    for (let index = 1; index <= count; index++) assert.deepEqual(await run(`${prefix}-${index}`, options), { admitted: true });
  };
  return { dir, run, runs };
}

test("under budget admits, and a ticket at its default limits stays quiet", async (t) => {
  const { dir, run, runs } = program(t);
  await runs(8, "run");
  assert.deepEqual(budgetFindings(dir, T0 + 4 * HOUR), []);
  assert.deepEqual(await run("crossing", { now: T0 + 4 * HOUR }), { admitted: true });
});

test("the run over the limit crosses it; the next admission is refused with the finding", async (t) => {
  const { dir, run, runs } = program(t);
  await runs(8, "run");
  assert.deepEqual(await admitMeasurement(dir, { ...SUBJECT, executionId: "crossing", now: T0 }), { admitted: true });
  assert.deepEqual(await admitMeasurement(dir, { ...SUBJECT, executionId: "racing", now: T0 }),
    { admitted: false, finding: "EXPERIMENT-BUDGET TASK-7 attempt=1 runs=9/8 hours=0/4" });
  assert.deepEqual(budgetFindings(dir, T0), []);
  await recordMeasurementStart(dir, { executionId: "crossing", now: T0 + HOUR / 2 });
  assert.deepEqual(budgetFindings(dir, T0 + HOUR / 2), ["EXPERIMENT-BUDGET TASK-7 attempt=1 runs=9/8 hours=0.5/4"]);
  assert.deepEqual(await run("later", { now: T0 + HOUR }), { admitted: false, finding: "EXPERIMENT-BUDGET TASK-7 attempt=1 runs=9/8 hours=1/4" });
  assert.deepEqual(await run("new-attempt", { now: T0 + HOUR, attempt: 2 }),
    { admitted: false, finding: "EXPERIMENT-BUDGET TASK-7 attempt=1 runs=9/8 hours=1/4" });
  assert.deepEqual(await run("other-ticket", { now: T0 + HOUR, ticket: "TASK-8" }), { admitted: true });
});

test("elapsed hours over the limit refuse admission and report the finding", async (t) => {
  const { dir, run } = program(t);
  await run("first");
  assert.deepEqual(budgetFindings(dir, T0 + 4 * HOUR), []);
  assert.deepEqual(await run("at-limit", { now: T0 + 4 * HOUR }), { admitted: true });
  const over = T0 + 4 * HOUR + 60_000;
  assert.deepEqual(budgetFindings(dir, over), ["EXPERIMENT-BUDGET TASK-7 attempt=1 runs=2/8 hours=4.02/4"]);
  assert.deepEqual(await run("after", { now: over }), { admitted: false, finding: "EXPERIMENT-BUDGET TASK-7 attempt=1 runs=2/8 hours=4.02/4" });
});

test("a continue re-plan admits runs again until the next crossing", async (t) => {
  const { dir, run, runs } = program(t);
  await setMeasurementBudget(dir, { runs: 2, hours: 4 });
  await runs(2, "early");
  await assert.rejects(recordReplan(dir, { ...SUBJECT, decision: "continue", tradeoff: "Queue is empty", now: T0 }), /has not exceeded/);
  await runs(1, "crossing");
  assert.equal((await run("refused")).admitted, false);
  await recordReplan(dir, { ...SUBJECT, decision: "continue", tradeoff: "Finish the sample before TASK-9 starts", now: T0 + HOUR });
  assert.deepEqual(budgetFindings(dir, T0 + HOUR), []);
  await runs(3, "second", { now: T0 + 2 * HOUR });
  assert.deepEqual(budgetFindings(dir, T0 + 2 * HOUR), ["EXPERIMENT-BUDGET TASK-7 attempt=1 runs=3/2 hours=0/4"]);
  assert.deepEqual(await run("again", { now: T0 + 2 * HOUR }), { admitted: false, finding: "EXPERIMENT-BUDGET TASK-7 attempt=1 runs=3/2 hours=0/4" });
});

test("a park re-plan quiets the finding and keeps refusing every attempt of the ticket", async (t) => {
  const { dir, run, runs } = program(t);
  await setMeasurementBudget(dir, { runs: 1, hours: 4 });
  await runs(2, "run");
  await recordReplan(dir, { ...SUBJECT, decision: "park", tradeoff: "TASK-9 and TASK-10 come first", now: T0 });
  assert.deepEqual(budgetFindings(dir, T0 + HOUR), []);
  assert.deepEqual(await run("parked", { now: T0 + HOUR }), { admitted: false, finding: "EXPERIMENT-PARKED TASK-7 attempt=1 runs=2/1 hours=1/4" });
  assert.equal((await run("parked-new-attempt", { now: T0 + HOUR, attempt: 2 })).admitted, false);
  await recordReplan(dir, { ...SUBJECT, decision: "continue", tradeoff: "The queue drained", now: T0 + 2 * HOUR });
  assert.deepEqual(await run("resumed", { now: T0 + 2 * HOUR }), { admitted: true });
});

test("a verdict closes its attempt and authorizes no runs beyond a later attempt's budget", async (t) => {
  const { dir, run, runs } = program(t);
  await setMeasurementBudget(dir, { runs: 1, hours: 4 });
  await runs(2, "first");
  assert.equal(budgetFindings(dir, T0).length, 1);
  await recordVerdict(dir, { ...SUBJECT, criterion: "AC5 throughput", outcome: "passed", now: T0 });
  assert.deepEqual(budgetFindings(dir, T0), []);
  assert.deepEqual(await run("closed"), { admitted: false, finding: "EXPERIMENT-CLOSED TASK-7 attempt=1" });
  await runs(2, "second", { attempt: 2 });
  assert.deepEqual(budgetFindings(dir, T0), ["EXPERIMENT-BUDGET TASK-7 attempt=2 runs=2/1 hours=0/4"]);
  assert.equal((await run("third", { attempt: 2 })).admitted, false);
});

test("a released reservation leaves no charge, and a started run cannot be released", async (t) => {
  const { dir, run } = program(t);
  await setMeasurementBudget(dir, { runs: 1, hours: 4 });
  assert.deepEqual(await admitMeasurement(dir, { ...SUBJECT, executionId: "never-started", now: T0 }), { admitted: true });
  assert.deepEqual(await releaseMeasurement(dir, { executionId: "never-started" }), { released: true });
  await assert.rejects(recordMeasurementStart(dir, { executionId: "never-started", now: T0 }), /no measurement reservation/);
  assert.deepEqual(await run("started"), { admitted: true });
  assert.deepEqual(await releaseMeasurement(dir, { executionId: "started" }), { released: false });
  assert.deepEqual(budgetFindings(dir, T0), []);
  assert.deepEqual(await run("crossing"), { admitted: true });
  assert.deepEqual(budgetFindings(dir, T0), ["EXPERIMENT-BUDGET TASK-7 attempt=1 runs=2/1 hours=0/4"]);
});

test("a duplicate start or admission of one execution charges once", async (t) => {
  const { dir } = program(t);
  await setMeasurementBudget(dir, { runs: 1, hours: 4 });
  assert.deepEqual(await admitMeasurement(dir, { ...SUBJECT, executionId: "retry", now: T0 }), { admitted: true });
  assert.deepEqual(await admitMeasurement(dir, { ...SUBJECT, executionId: "retry", now: T0 }), { admitted: true });
  assert.deepEqual(await recordMeasurementStart(dir, { executionId: "retry", now: T0 }), { charged: true });
  assert.deepEqual(await recordMeasurementStart(dir, { executionId: "retry", now: T0 }), { charged: false });
  assert.deepEqual(budgetFindings(dir, T0), []);
  await assert.rejects(admitMeasurement(dir, { ticket: "TASK-8", attempt: 1, executionId: "retry", now: T0 }), /already belongs to TASK-7/);
});

test("fleet-run-record.mjs sets the budget and records findings, re-plans and verdicts for the orchestrator", async (t) => {
  const { dir, runs } = program(t);
  const cli = (...args) => spawnSync(process.execPath, [RECORD, ...args], { encoding: "utf8" });
  assert.equal(cli("budget", dir, "--runs", "1", "--hours", "2").stdout, "measurement budget runs=1 hours=2\n");
  await runs(2, "run", { now: Date.now() });
  assert.match(cli("findings", dir).stdout, /^EXPERIMENT-BUDGET TASK-7 attempt=1 runs=2\/1 hours=0(\.\d+)?\/2\n$/);
  const refused = cli("replan", dir, "--ticket", "TASK-7", "--attempt", "1", "--decision", "later", "--tradeoff", "x");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /park or continue/);
  assert.equal(cli("replan", dir, "--ticket", "TASK-7", "--attempt", "1", "--decision", "park", "--tradeoff", "TASK-9 first").stdout,
    "re-plan recorded TASK-7 attempt=1 decision=park\n");
  assert.equal(cli("findings", dir).stdout, "");
  assert.equal(cli("verdict", dir, "--ticket", "TASK-7", "--attempt", "1", "--criterion", "AC5", "--outcome", "failed").status, 0);
});
