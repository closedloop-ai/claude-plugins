import assert from "node:assert/strict";
import test from "node:test";
import { ROUTE, SELECTED, SOURCES, selectionProblemsBound, TEST } from "./pr-facts-test-fixtures.mjs";

// ISS-13999: a diff that deletes a previously selected test file the evidence records as retired.
const COMMIT = "a".repeat(40);
const RETIRED = { path: TEST, retiredBy: "ISS-13999", covers: "the links limit the request retires" };
const files = [...SOURCES.map((path) => ({ path, status: "M" })), { path: TEST, status: "D" }];
const evidence = (extra = {}) => ({ ...SELECTED, testRuns: [], ...extra });
const selectedButNotRun = (problems) => problems.filter((problem) => problem.startsWith(`${TEST}: selected but no passing`));

test("ISS-13999 a deleted test file recorded as retired is never a selected test that must run", () => {
  assert.equal(selectedButNotRun(selectionProblemsBound(evidence(), files, [], COMMIT)).length, 1,
    "without a retirement record the deleted file is still reported");
  assert.deepEqual(selectedButNotRun(selectionProblemsBound(evidence({ retiredTests: [RETIRED] }), files, [], COMMIT)), []);
});

test("ISS-13999 only a whole-file retirement of a file the diff deletes lifts the selection", () => {
  const caseOnly = evidence({ retiredTests: [{ ...RETIRED, case: "limits" }] });
  assert.equal(selectedButNotRun(selectionProblemsBound(caseOnly, files, [], COMMIT)).length, 1, "one retired case retires no file");
  const kept = files.map((file) => file.path === TEST ? { ...file, status: "M" } : file);
  assert.equal(selectedButNotRun(selectionProblemsBound(evidence({ retiredTests: [RETIRED] }), kept, [], COMMIT)).length, 1,
    "a recorded file the diff keeps must still run");
  assert.ok(selectionProblemsBound(evidence({ retiredTests: [RETIRED] }), files, [], COMMIT).every((problem) => !problem.startsWith(ROUTE + ": no import")),
    "the sources' own selection is unchanged");
});
