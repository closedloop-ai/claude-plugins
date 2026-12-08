import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bodyProblems } from "../../handoff/scripts/pr-facts.mjs";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const remaining = new Set([
  // Known workflow call sites held for the concurrent handoff and fleet work.
  "plugins/vibe/lib/handoff/scripts/full-ci-check.mjs",
  "plugins/vibe/lib/handoff/scripts/handoff-gate-check.mjs",
  "plugins/vibe/skills/fleet-orchestrator/scripts/board.mjs",
  "plugins/vibe/skills/handoff/scripts/handoff-gate.mjs",
  "plugins/vibe/skills/vibe/scripts/pre-pr-lanes.mjs",
  // The seed refresh explicitly operates on the seed repository's main workflow.
  "plugins/vibe/skills/vibe-seed-refresh/scripts/seed-walk-guard.mjs",
]);

test("avoid hard-coding main as a comparison branch in new Vibe call sites", () => {
  const files = execFileSync("git", ["ls-files", "-z", "plugins/vibe", "tools/vibe-workers/src"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.(?:mjs|ts)$/.test(file) && !/\/(?:dist|fixtures)\/|(?:test|fixture|\.d)\.[^.]+$|(?:test-)?fixtures\.|-fixtures\.|-fixture\./.test(file));
  const directRef = /["'`](?:refs\/(?:heads\/|remotes\/))?(?:origin\/)?main(?:\^\{commit\}|:refs\/remotes\/origin\/main)?["'`]/;
  const comparisonCall = /\b(?:merge-base|rev-parse|fetch|symbolic-ref|ls-remote|vibe\.baseRef)\b|\bbranch\s*=\s*["']main|head_branch:\s*z\.literal|const\s+\w+_REF\b/;
  const violations = files.filter(file => !remaining.has(file) && !file.endsWith("/fetched-default.mjs")).flatMap(file => {
    const lines = readFileSync(new URL(file, `file://${root}`), "utf8").split("\n");
    return lines.flatMap((line, index) => !/^\s*(?:\/\/|\/\*|\*)/.test(line) && directRef.test(line) && comparisonCall.test(line)
      ? [`${file}:${index + 1}`] : []);
  });
  assert.deepEqual(violations, []);
});

test("a PR against the repository's default branch does not require a stacked PR disclosure", () => {
  const facts = { overlap: [], assertionChanges: [], contractChanges: [], refusals: [], asks: [] };
  assert.deepEqual(bodyProblems("Fix the session lifecycle", facts, [], "master", "", null, null, "master"), []);
  assert.match(bodyProblems("Fix the session lifecycle", facts, [], "vibe/dependency", "", null, null, "master").join("\n"),
    /base is vibe\/dependency/);
});
