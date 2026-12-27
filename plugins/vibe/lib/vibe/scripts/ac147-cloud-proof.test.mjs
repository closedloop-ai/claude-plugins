import assert from "node:assert/strict";
import test from "node:test";

test("AC-147 deliberately failing fixture", () => {
  assert.fail("AC-147 deliberate failure");
});
