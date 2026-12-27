import assert from "node:assert/strict";
import test from "node:test";

test("deliberate failure for hosted batch verification", () => {
  assert.fail("deliberate batch verification failure");
});
