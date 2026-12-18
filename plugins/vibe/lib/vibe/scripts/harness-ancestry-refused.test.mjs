import assert from "node:assert/strict";
import test from "node:test";
import { fakePs, HARNESS_IDS } from "./fake-ps-test-fixture.mjs";
import { Harness, harnessActor } from "./harness-identity.mjs";
import { sessionBinding } from "./provider.mjs";

test("an unreadable ancestry stays cached and keeps the Codex fallback", (t) => {
  const reads = fakePs(t, {});
  for (let call = 0; call < 20; call += 1) {
    sessionBinding(null, HARNESS_IDS);
    assert.deepEqual(harnessActor(HARNESS_IDS), { runtime: Harness.Codex, id: HARNESS_IDS.CODEX_THREAD_ID });
  }
  assert.equal(reads().length, 1);
});
