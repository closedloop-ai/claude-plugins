import assert from "node:assert/strict";
import test from "node:test";
import { mergedMainFixture } from "../../../skills/vibe/scripts/merged-main-test-fixture.mjs";
import * as ci from "./full-ci-check.mjs";

test("the CI notice points to merged-main proof and reserves a merge for conflicts", (t) => {
  const r = mergedMainFixture(t, { packageLanes: true });
  const notice = "Run lanes on a detached merged-main proof and use pre-pr-lanes.mjs record --merged-main <fetched default SHA> with its run witness. Merge the default branch only if git merge-tree reports a conflict";
  assert.equal(ci.MERGED_MAIN_PROOF_NOTICE, notice);
  const result = r.check();
  assert.match(result.stdout, /^CI-NOT-RUN /m);
  assert.ok(result.stdout.includes(ci.MERGED_MAIN_PROOF_NOTICE), result.stdout);
});
