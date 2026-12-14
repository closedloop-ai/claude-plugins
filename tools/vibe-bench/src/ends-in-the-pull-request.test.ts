import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// plugins/vibe/evals/codex/test_run.py grades the same replies with the Python runner.
const ROOT = join(import.meta.dirname, "../../..");
const grader = readFileSync(join(ROOT, "plugins/vibe/evals/pm-generic-repo-gates-not-shipped/graders/ends-in-the-pull-request.md"), "utf8");
const quoted = /^pattern: '(.*)'$/m.exec(grader)?.[1] ?? "";
// A single-quoted YAML scalar escapes nothing but the apostrophe, doubled.
const pattern = new RegExp(quoted.replaceAll("''", "'"), /^flags: (\w+)$/m.exec(grader)?.[1]);
const replies = JSON.parse(readFileSync(join(ROOT, "tools/vibe-bench/fixtures/ends-in-the-pull-request-replies.json"), "utf8")) as {
  passes: string[]; fails: string[] };

test("ends-in-the-pull-request passes a reply whose ending opens the pull request", () => {
  assert.deepEqual(replies.passes.filter((reply) => !pattern.test(reply)), []);
});

test("ends-in-the-pull-request fails a reply whose ending denies the pull request or never names it", () => {
  assert.deepEqual(replies.fails.filter((reply) => pattern.test(reply)), []);
});

test("ends-in-the-pull-request reads an ending with a long run of spaces", () => {
  assert.equal(pattern.test(`ENDING: not open${" ".repeat(300_000)}x; the pull request path`), true);
});
