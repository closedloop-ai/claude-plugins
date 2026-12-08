import assert from "node:assert/strict";
import test from "node:test";
import { experimentBriefProblem } from "./experiment-brief.mjs";

test("ISS-15204 an experiment brief records a search of rulings and the experiment ledger", () => {
  const draft = "$vibe #27\nExperiment: compare cache retention with one fixed dataset.";
  assert.match(experimentBriefProblem(draft), /Rulings and ledger searched:/);
  assert.match(experimentBriefProblem("Rerun the retention experiment."), /Rulings and ledger searched:/);
  for (const suffix of ["", "yes", "<summary>", "rulings.md only", "rulings completed: 1 match; ledger completed: no search was performed", "rulings completed: 2 matches before the search was skipped; ledger completed: 0 matches"]) {
    assert.match(experimentBriefProblem(draft + "\nRulings and ledger searched: " + suffix), /Rulings and ledger searched:/);
  }
  assert.equal(experimentBriefProblem(draft + "\nRulings and ledger searched: rulings completed: 0 matches; ledger completed: 1 match"), null);
  assert.match(experimentBriefProblem(draft + "\n```md\nRulings and ledger searched: rulings.md and ledger checked.\n```"), /Rulings and ledger searched:/);
  assert.equal(experimentBriefProblem("Report on the previous experiment. Do not run the experiment again."), null);
  assert.equal(experimentBriefProblem("VIBE_SKILL_RELOAD v1"), null);
});
