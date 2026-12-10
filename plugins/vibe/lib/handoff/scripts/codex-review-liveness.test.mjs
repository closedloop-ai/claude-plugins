import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { detachedReviewStatus } from "./codex-review-liveness.mjs";

async function until(fn) {
  for (let tries = 0; tries < 150; tries++) {
    const result = fn();
    if (result) return result;
    await delay(20);
  }
  assert.fail("review did not reach the expected state");
}

function launcher(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "review-liveness-"));
  const module = new URL("./codex-review-liveness.mjs", import.meta.url).href;
  const fixture = path.join(root, "fixture.mjs");
  writeFileSync(fixture, `import { launchDetachedReview, runDetachedReview } from ${JSON.stringify(module)};
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
if (process.argv[2] === "run-owned") {
  await runDetachedReview(process.argv[3], async (input, directory) => {
    writeFileSync(path.join(directory, "ready"), "");
    while (!existsSync(path.join(directory, "finish"))) {
      if (existsSync(path.join(directory, "exit"))) process.exit(5);
      await delay(25);
    }
    return { report: input.report };
  });
} else {
  const report = path.join(process.argv[2], "expected-report");
  console.log(JSON.stringify(await launchDetachedReview({ orchDir: process.argv[2], helper: "fixture", report }, import.meta.filename)));
}
`);
  const result = spawnSync(process.execPath, [fixture, root], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  const { directory, pid } = JSON.parse(result.stdout);
  t.after(async () => {
    writeFileSync(path.join(directory, "finish"), "");
    await until(() => ["completed", "failed"].includes(detachedReviewStatus(root, directory).status));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, pid, status: () => detachedReviewStatus(root, directory) };
}

test("ISS-15803 the owned review survives launcher exit and publishes its terminal result", async t => {
  const review = launcher(t);
  await until(() => existsSync(path.join(review.directory, "ready")));
  assert.equal(review.status().status, "running");
  assert.equal(review.status().pid, review.pid);
  writeFileSync(path.join(review.directory, "finish"), "");
  const result = await until(() => { const state = review.status(); return state.status === "completed" && state; });
  assert.equal(result.result.report, path.join(review.root, "expected-report"));
});

test("ISS-15803 status persists a terminal reason when the exact review process dies", async t => {
  const review = launcher(t);
  await until(() => existsSync(path.join(review.directory, "ready")));
  assert.equal(review.status().status, "running");
  writeFileSync(path.join(review.directory, "exit"), "");
  const result = await until(() => { const state = review.status(); return state.status === "failed" && state; });
  assert.match(result.reason, /exited before writing a terminal result/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(review.directory, "terminal.json"), "utf8")), result);
});
