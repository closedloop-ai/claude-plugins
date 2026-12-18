import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { mergedMainFixture } from "./merged-main-test-fixture.mjs";
import { readRecords } from "./pre-pr-lanes.mjs";

test("checking merged-main evidence refuses mismatched and unrecomputable trees", (t) => {
  const r = mergedMainFixture(t);
  // A real same-tree witness and log agree with the forged proof tree. Only the merge recomputation exposes it.
  const legacy = r.recordHead();
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(r.check().status, 0);
  const [record] = readRecords(r.worktree);
  record.ranOn.mergedMain = { head: r.head, base: r.base };
  const ledger = path.join(r.git("rev-parse", "--absolute-git-dir"), "vibe-lane-results.json");
  writeFileSync(ledger, JSON.stringify([record]));
  const mismatch = r.check();
  assert.equal(mismatch.status, 1, mismatch.stdout + mismatch.stderr);
  assert.match(mismatch.stdout, /^WITNESS-MISMATCH-LANE .* differs from the recomputed merged-main tree/m);

  r.git("checkout", "-q", "main");
  writeFileSync(path.join(r.worktree, "anchor.txt"), "conflicting change\n");
  r.git("add", "anchor.txt");
  r.git("commit", "-qm", "conflict on default");
  const advanced = r.git("rev-parse", "HEAD");
  r.git("update-ref", "refs/remotes/origin/main", advanced);
  r.git("checkout", "-q", "candidate");
  const stale = r.check();
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stdout, /needs the exact PR head and fetched default-branch commit/);
  record.ranOn.mergedMain.base = advanced;
  writeFileSync(ledger, JSON.stringify([record]));
  const conflict = r.check();
  assert.equal(conflict.status, 1, conflict.stdout + conflict.stderr);
  assert.match(conflict.stdout, /^WITNESS-MISMATCH-LANE .* git merge-tree conflict/m);
});
