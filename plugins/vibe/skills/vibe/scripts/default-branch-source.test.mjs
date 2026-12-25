// @vibe-test-reads plugins/vibe/
// @vibe-test-reads tools/vibe-workers/src/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { literalTextSpans } from "./dist/qa-impact-parser.mjs";
import { bodyProblems } from "../../handoff/scripts/pr-facts.mjs";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
// Existing deferred call sites, the resolver fallback, and uses unrelated to a branch.
const existing = {
  "plugins/vibe/lib/vibe/scripts/cloud-validation-prerequisites.mjs": [
    "return typeof pkg.scripts?.build === \"string\" && ([\"main\", \"types\", \"module\", \"exports\", \"bin\"].some((field) => hasOutputReference(pkg[field]))",
  ],
  "plugins/vibe/lib/vibe/scripts/fetched-default.mjs": [
    "export const FALLBACK_BRANCH = \"main\";",
  ],
  "plugins/vibe/skills/handoff/scripts/frozen-build-output.mjs": [
    "const main = named(\"main\");",
  ],
  "tools/vibe-workers/src/main-sync-main-comparison.ts": [
    "private runOnMain(command: CheckCommand, selection: Selection | undefined, prefix: string, env: NodeJS.ProcessEnv): MainComparison[\"main\"] {",
    "export function classifyAgainstMain(mainSha: string, failed: RunEvidence, main: MainComparison[\"main\"], sessionTimedOut: boolean,",
  ],
};

function hardCodedBases(file, source, { unused = false } = {}) {
  const ref = /^["'`](?:refs\/(?:heads\/|remotes\/))?(?:origin\/)?main(?:\^\{commit\}|:refs\/remotes\/origin\/main)?["'`]$/;
  if (!source.includes("main") && !existing[file]) return [];
  const allowed = [...(existing[file] ?? [])];
  const spans = literalTextSpans(file, source);
  if (spans === null) return [`${file}: cannot inspect branch literals`];
  const found = spans.flatMap(({ start, end }) => {
    if (!ref.test(source.slice(start, end))) return [];
    const before = source.slice(0, start).split("\n");
    const line = (before.at(-1) + source.slice(start).split("\n", 1)[0]).trim();
    const match = allowed.indexOf(line);
    if (match < 0) return [`${file}:${before.length}`];
    allowed.splice(match, 1);
    return [];
  });
  return unused ? [...found, ...allowed.map((line) => `${file}: no longer has ${line}`)] : found;
}

test("avoid hard-coding main as a comparison branch in new Vibe call sites", () => {
  const files = execFileSync("git", ["ls-files", "-z", "plugins/vibe", "tools/vibe-workers/src"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.(?:mjs|ts)$/.test(file) && !/\/(?:dist|fixtures)\/|(?:test|fixture|\.d)\.[^.]+$|(?:test-)?fixtures\.|-fixtures\.|-fixture\.|-test-support\.|\/markdown-blocks\.mjs$/.test(file));
  const violations = files.flatMap(file => hardCodedBases(file, readFileSync(new URL(file, `file://${root}`), "utf8"), { unused: true }));
  assert.deepEqual(violations, []);
});

test("shell and Python scripts name main only as the last fallback", () => {
  const files = execFileSync("git", ["ls-files", "-z", "plugins/vibe"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.(?:sh|py)$/.test(file) && !/\/(?:dist|fixtures|evals)\/|(?:^|\/)(?:test_|conftest)[^/]*$|\.test\.sh$/.test(file));
  const lines = files.flatMap(file => readFileSync(new URL(file, `file://${root}`), "utf8").split("\n")
    .filter(line => !/^\s*#/.test(line) && /(?:origin|heads)\/main\b|(?:--branch|--base)[\s=]+main\b|["']main["']/.test(line))
    .map(line => `${file}: ${line.trim()}`));
  assert.deepEqual(lines, ['plugins/vibe/skills/fleetops/scripts/ci_verdict.py: return "main"']);
});

test("a PR against the repository's default branch does not require a stacked PR disclosure", () => {
  const facts = { overlap: [], assertionChanges: [], contractChanges: [], refusals: [], asks: [] };
  assert.deepEqual(bodyProblems("Fix the session lifecycle", facts, [], "master", "", null, null, "master"), []);
  assert.match(bodyProblems("Fix the session lifecycle", facts, [], "vibe/dependency", "", null, null, "master").join("\n"),
    /base is vibe\/dependency/);
});


test("the guard catches a new indirect branch literal in a previously exempt file", () => {
  const file = "plugins/vibe/skills/vibe/scripts/pre-pr-lanes.mjs";
  assert.deepEqual(hardCodedBases(file, 'const comparison = "origin/main";\ngit(cwd, ["merge-base", comparison, "HEAD"]);'), [`${file}:1`]);
});
