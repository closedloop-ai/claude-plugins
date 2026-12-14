import assert from "node:assert/strict";
import { test } from "node:test";
import { bundleBuildEvidenceProblem, vibeWorkerBundleImpact } from "./vibe-worker-bundle-impact.mjs";
import { git, makeCheckout, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import path from "node:path";
import { writeFileSync } from "node:fs";

test("a moved bundle export requires the full build-and-dist lane at the tested source", (t) => {
  const { root, home, cleanup } = makeHome("vibe-worker-bundle-impact-");
  t.after(cleanup);
  const worktree = path.join(root, "checkout");
  const input = "plugins/vibe/lib/vibe/scripts/first-line.mjs";
  makeCheckout({ root, home, checkout: worktree, files: {
    "tools/vibe-workers/build.mjs": "export const build = true;",
    "tools/vibe-workers/src/main-sync.ts": `import { firstLine } from "../../../${input}"; export { firstLine };`,
    [input]: "import { strip } from './strip.mjs'; export const firstLine = strip;",
    "plugins/vibe/lib/vibe/scripts/strip.mjs": "export const strip = (s) => s.trim();",
    "plugins/vibe/lib/vibe/scripts/unrelated.mjs": "export const unrelated = true;",
  } });
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  writeFileSync(path.join(worktree, "plugins/vibe/lib/vibe/scripts/unrelated.mjs"), "export const unrelated = false;\n");
  assert.deepEqual(vibeWorkerBundleImpact(worktree, head), []);
  writeFileSync(path.join(worktree, input), "export { strip as firstLine } from './strip.mjs';\n");
  const impact = vibeWorkerBundleImpact(worktree, head);
  assert.deepEqual(impact, [input]);
  const name = "tools-ts[vibe-workers]";
  const command = JSON.stringify({ matrix: { tool: "vibe-workers" }, job: { steps: [{
    run: "npm run build && git -C ../.. diff --exit-code && git status --porcelain",
  }] } });
  const evidence = { targetedInventory: { laneReport: { matches: [{ name, command }] } }, testRuns: [] };
  assert.match(bundleBuildEvidenceProblem(impact, evidence, { head }), /npm run build and verifies committed dist/);
  evidence.testRuns = [{ lane: name, command, status: "passed", exitCode: 0, commit: "a".repeat(40) }];
  assert.ok(bundleBuildEvidenceProblem(impact, evidence, { head }));
  evidence.testRuns[0].commit = head;
  assert.equal(bundleBuildEvidenceProblem(impact, evidence, { head }), null);
});
