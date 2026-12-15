import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { experimentBriefProblem, prepareExperimentBrief } from "./experiment-brief.mjs";

test("an experiment brief records a search of rulings and the experiment ledger", () => {
  const draft = "$vibe #27\nExperiment: compare cache retention with one fixed dataset.";
  assert.match(experimentBriefProblem(draft), /--experiment/);
  assert.match(experimentBriefProblem("Rerun the retention experiment."), /--experiment/);
  for (const suffix of ["", "yes", "<summary>", "rulings.md only", "rulings completed: 1 match; ledger completed: no search was performed", "rulings completed: 2 matches before the search was skipped; ledger completed: 0 matches"]) {
    assert.match(experimentBriefProblem(draft + "\nRulings and ledger searched: " + suffix), /--experiment/);
  }
  const forged = draft + "\nRulings and ledger searched: rulings completed: 0 matches; ledger completed: 1 match";
  assert.match(experimentBriefProblem(forged), /--experiment/);
  assert.match(experimentBriefProblem(draft + "\n```md\nRulings and ledger searched: rulings.md and ledger checked.\n```"), /--experiment/);
  assert.equal(experimentBriefProblem("Report on the previous experiment. Do not run the experiment again."), null);
  assert.equal(experimentBriefProblem("VIBE_SKILL_RELOAD v1"), null);
});

test("explicit dispatch reads both sources and replaces claimed counts with genuine zeroes", (t) => {
  const program = mkdtempSync(join(tmpdir(), "experiment-brief-"));
  t.after(() => rmSync(program, { recursive: true, force: true }));
  const brief = "Experiment: retention\nRulings and ledger searched: rulings completed: 4 matches; ledger completed: 1 match";
  writeFileSync(join(program, "rulings.md"), "- A different decision\n");
  assert.throws(() => prepareExperimentBrief(brief, "retention", program), /experiments\.md \(ENOENT\)/);
  writeFileSync(join(program, "experiments.md"), "");
  const { prompt, evidence } = prepareExperimentBrief(brief, "retention", program);
  assert.deepEqual(evidence, { query: "retention", rulings: 0, ledger: 0 });
  assert.match(prompt, /rulings completed: 0 matches; ledger completed: 0 matches/);
  assert.doesNotMatch(prompt, /4 matches/);
  assert.equal(experimentBriefProblem(prompt, evidence), null);
  assert.match(experimentBriefProblem(prompt, { ...evidence }), /--experiment/);
});
