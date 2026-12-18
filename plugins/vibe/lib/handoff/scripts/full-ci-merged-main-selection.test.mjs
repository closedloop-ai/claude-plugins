import assert from "node:assert/strict";
import test from "node:test";
import { mergedMainFixture } from "../../../skills/vibe/scripts/merged-main-test-fixture.mjs";
import { packageLaneRequirements, packageLaneStatus } from "./full-ci-check.mjs";

test("use whole-package lanes until the changed tests have a merged-main or descendant comparison", (t) => {
  const r = mergedMainFixture(t, { packageLanes: true });
  const fallback = packageLaneRequirements(r.worktree, r.head);
  assert.match(fallback.problem, /does not contain fetched origin\/main/);
  assert.deepEqual(fallback.lanes.map(({ command }) => command), [r.wholePackage]);

  const recorded = r.recordProof();
  assert.equal(recorded.status, 0, recorded.stderr);
  const status = packageLaneStatus(r.worktree, r.head);
  assert.deepEqual(status, {
    targeted: true, problem: null, missing: [],
    lanes: [{ name: "apps/web/only.test.mjs", command: r.command }],
  });
  const checked = r.check();
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /^CHANGED-TESTS .*apps\/web\/only.test.mjs/m);
  assert.doesNotMatch(checked.stdout, /^CI-NOT-RUN|^MISSING-LANE/m);

  r.git("merge", "--no-edit", r.base);
  const descendant = r.git("rev-parse", "HEAD");
  assert.deepEqual(packageLaneRequirements(r.worktree, descendant), { targeted: true, lanes: status.lanes });
  assert.deepEqual(packageLaneStatus(r.worktree, descendant).missing, status.lanes, "the old record does not cover this new head");
});
