import assert from "node:assert/strict";
import test from "node:test";
import { firstFailure, firstFailureLines, lastOutputLine, withLastOutput } from "./first-failure.mjs";

test("a failed lane's tails yield the first failing test and its first error line, for each runner's output", () => {
  assert.deepEqual(firstFailure("▶ suite\n✖ refuses a stale head (12.5ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n✖ second (1ms)\n✖ failing tests:"),
    { test: "refuses a stale head", error: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:" });
  assert.deepEqual(firstFailure(" FAIL  src/cost.test.ts > totals > sums tokens\nAssertionError: expected 3 to be 4"),
    { test: "src/cost.test.ts > totals > sums tokens", error: "AssertionError: expected 3 to be 4" });
  assert.deepEqual(firstFailure("  1) [chromium] › e2e/branches.spec.ts:40:3 › shows the list\n\n    Error: expect(locator).toBeVisible() failed"),
    { test: "[chromium] › e2e/branches.spec.ts:40:3 › shows the list", error: "Error: expect(locator).toBeVisible() failed" });
  assert.deepEqual(firstFailure("FAILED tests/test_run.py::test_mirror - assert 1 == 2"),
    { test: "tests/test_run.py::test_mirror", error: "assert 1 == 2" });
  assert.deepEqual(firstFailure("", "✖ only the stderr tail names it"), { test: "only the stderr tail names it" });
  assert.equal(firstFailure("ERR_PNPM_META_FETCH_FAIL GET https://registry.npmjs.org/pnpm failed", undefined), null);
});

test("the first failure is redacted and bounded like the tails it comes from", () => {
  const failure = firstFailure(`✖ posts with ${"x".repeat(400)}\n  Error: request to https://user:hunter2secret@proxy.internal failed`);
  assert.ok(failure.test.length <= 240);
  assert.doesNotMatch(failure.error, /hunter2secret/);
});

test("the session's last output line is named, redacted, or reported as absent", () => {
  assert.equal(lastOutputLine("lane 0 passed\nrunning lane 1: pnpm test\n\n"), "running lane 1: pnpm test");
  assert.equal(lastOutputLine("  \n"), null);
  assert.doesNotMatch(lastOutputLine("GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789"), /ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
});

test("a refusal that names no step gains the session's last output line", () => {
  assert.equal(withLastOutput(new Error("no publication record."), "assistant: starting lanes\nrunning lane 0: pnpm lint").message,
    "no publication record. The session's last output line: running lane 0: pnpm lint");
  assert.equal(withLastOutput(new Error("no publication record."), "").message, "no publication record. The cause is unknown: the session printed nothing.");
});

test("validate prints one first-failure line per failed lane that names its test", () => {
  assert.deepEqual(firstFailureLines({ lanes: [
    { name: "lint", passed: true },
    { name: "unit", passed: false, firstFailure: { test: "sums tokens", error: "AssertionError: expected 3 to be 4" } },
    { name: "e2e", passed: false, firstFailure: { test: "[chromium] › list.spec.ts:4:1 › lists" } },
    { name: "build", passed: false },
  ] }), ["FIRST-FAILURE unit: sums tokens: AssertionError: expected 3 to be 4", "FIRST-FAILURE e2e: [chromium] › list.spec.ts:4:1 › lists"]);
  assert.deepEqual(firstFailureLines(null), []);
});
