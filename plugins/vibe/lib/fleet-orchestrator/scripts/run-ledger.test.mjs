import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as ledger from "./run-ledger.mjs";

test("experiment admission counts runs and hours per ticket and resumes after a recorded re-plan", async t => {
  const { experimentFindings, updateExperimentBudget } = ledger;
  const dir = mkdtempSync(path.join(os.tmpdir(), "experiment-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = Date.parse("2026-11-30T12:00:00Z");
  const hour = 3_600_000;
  const run = (slug, now = start) => updateExperimentBudget(dir, "experiment-run", { slug, now });
  await updateExperimentBudget(dir, "experiment-budget", { runs: 2, hours: 1 });
  await run("TASK-7");
  await run("TASK-7");
  await run("TASK-8");
  assert.deepEqual(experimentFindings(dir, start + hour), []);
  await run("TASK-7");
  assert.deepEqual(experimentFindings(dir, start), [
    "EXPERIMENT-BUDGET TASK-7: 3/2 runs, 0.0/1 hours; record a re-plan against the queue before continuing",
  ]);
  await assert.rejects(run("TASK-7"), /record an experiment-replan/);
  await assert.rejects(run("TASK-8", start + hour + 1), /record an experiment-replan/);
  assert.match(experimentFindings(dir, start + hour + 1)[1], /^EXPERIMENT-BUDGET TASK-8: 1\/2 runs/);
  await updateExperimentBudget(dir, "experiment-replan", {
    slug: "TASK-7", reason: "Run the representative baseline once, then take the next assigned ticket", now: start + hour,
  });
  await run("TASK-7", start + hour);
  assert.deepEqual(experimentFindings(dir, start + hour + 1).map(line => line.split(":")[0]), ["EXPERIMENT-BUDGET TASK-8"]);
  await updateExperimentBudget(dir, "experiment-verdict", {
    slug: "TASK-8", reason: "Criterion 2 passed on the recorded baseline", now: start + hour + 1,
  });
  assert.deepEqual(experimentFindings(dir, start + hour + 1), []);
});
