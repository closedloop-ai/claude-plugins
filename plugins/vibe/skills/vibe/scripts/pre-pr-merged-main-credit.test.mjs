import assert from "node:assert/strict";
import test from "node:test";
import { mergedMainFixture } from "./merged-main-test-fixture.mjs";
import { readRecords } from "./pre-pr-lanes.mjs";

test("a witnessed detached merge counts for the exact candidate", (t) => {
  const r = mergedMainFixture(t);
  assert.match(r.check().stdout, /^MISSING-LANE/m);
  const recorded = r.recordProof();
  assert.equal(recorded.status, 0, recorded.stderr);
  const [record] = readRecords(r.worktree);
  assert.deepEqual(record.ranOn.mergedMain, { head: r.head, base: r.base });
  assert.equal(record.ranOn.gitTree, r.tree);
  const result = r.check();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /^MISSING-LANE/m);
  assert.equal(r.git("rev-parse", "HEAD"), r.head);
  assert.equal(r.git("status", "--porcelain"), "");
});
