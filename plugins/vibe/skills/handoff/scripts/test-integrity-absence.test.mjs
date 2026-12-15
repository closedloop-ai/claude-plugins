import assert from "node:assert/strict";
import test from "node:test";
import { testIntegrityCandidates } from "./test-integrity.mjs";

test("ISS-14881 AC-20 negated property, containment and call matchers keep value proofs", () => {
  const source = [
    'test("hidden data and side effects are absent", () => {',
    '  expect(value).not.toHaveProperty("token");',
    '  expect(values).not.toContain("hidden");',
    "  expect(send).not.toHaveBeenCalled();",
    '  expect(value).toHaveProperty("id");',
    "});",
  ];
  const file = {
    path: "src/absence-matchers.test.ts",
    status: "M",
    hunks: [{ added: source.slice(1, -1).map((text, index) => ({ text, line: index + 2 })) }],
  };
  const candidates = testIntegrityCandidates([file], (name) => name === file.path ? source.join("\n") : null);
  assert.deepEqual(candidates.map(({ kind, line }) => [kind, line]), [["value", 2], ["value", 3], ["value", 4]]);
});
