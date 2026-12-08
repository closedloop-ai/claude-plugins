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
  "plugins/vibe/lib/handoff/scripts/proof-scope.mjs": [
    "export const ProofExemption = Object.freeze({ Ruling: \"ruling\", Main: \"main\", Pushed: \"pushed\", Passed: \"passed\" });",
  ],
  "plugins/vibe/lib/vibe/scripts/cloud-validation-prerequisites.mjs": [
    "return typeof pkg.scripts?.build === \"string\" && ([\"main\", \"types\", \"module\", \"exports\", \"bin\"].some((field) => hasOutputReference(pkg[field]))",
  ],
  "plugins/vibe/lib/vibe/scripts/cloud-worker.mjs": [
    "const result = runCodex([\"cloud\", \"exec\", \"--env\", codexEnvironment(request), \"--branch\", \"main\", \"-c\", `model=${request.model}`, brief], { run, cwd });",
  ],
  "plugins/vibe/lib/vibe/scripts/fetched-default.mjs": [
    "export const FALLBACK_BRANCH = \"main\";",
  ],
  "plugins/vibe/skills/handoff/scripts/frozen-render.mjs": [
    "const main = named(\"main\");",
  ],
  "plugins/vibe/skills/vibe-seed-refresh/scripts/seed-walk-guard.mjs": [
    "const MAIN_REF = \"refs/heads/main\";",
    "const CAPTURED = \"refs/remotes/origin/main\";",
    "pr.base?.repo?.full_name?.toLowerCase() === repo.toLowerCase() && pr.base.ref === \"main\" && SHA.test(pr.merge_commit_sha ?? \"\");",
  ],
  "plugins/vibe/skills/vibe/scripts/plugin-version.mjs": [
    "let base = \"main\";",
  ],
  "plugins/vibe/skills/vibe/scripts/pre-pr-lanes.mjs": [
    "return git(values.worktree, [\"merge-base\", \"HEAD\", \"refs/remotes/origin/main\"]);",
    "try { base = git(values.worktree, [\"merge-base\", \"HEAD\", \"refs/remotes/origin/main\"]); } catch { base = null; }",
    "const main = git(worktree, [\"rev-parse\", \"--verify\", \"refs/remotes/origin/main^{commit}\"]);",
  ],
  "tools/vibe-workers/src/main-sync-main-comparison.ts": [
    "private runOnMain(command: CheckCommand, selection: Selection | undefined, prefix: string, env: NodeJS.ProcessEnv): MainComparison[\"main\"] {",
    "export function classifyAgainstMain(mainSha: string, failed: RunEvidence, main: MainComparison[\"main\"], sessionTimedOut: boolean,",
  ],
};

function hardCodedBases(file, source) {
  const ref = /^["'`](?:refs\/(?:heads\/|remotes\/))?(?:origin\/)?main(?:\^\{commit\}|:refs\/remotes\/origin\/main)?["'`]$/;
  if (!source.includes("main")) return [];
  const allowed = [...(existing[file] ?? [])];
  const spans = literalTextSpans(file, source);
  if (spans === null) return [`${file}: cannot inspect branch literals`];
  return spans.flatMap(({ start, end }) => {
    if (!ref.test(source.slice(start, end))) return [];
    const before = source.slice(0, start).split("\n");
    const line = (before.at(-1) + source.slice(start).split("\n", 1)[0]).trim();
    const match = allowed.indexOf(line);
    if (match < 0) return [`${file}:${before.length}`];
    allowed.splice(match, 1);
    return [];
  });
}

test("avoid hard-coding main as a comparison branch in new Vibe call sites", () => {
  const files = execFileSync("git", ["ls-files", "-z", "plugins/vibe", "tools/vibe-workers/src"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.(?:mjs|ts)$/.test(file) && !/\/(?:dist|fixtures)\/|(?:test|fixture|\.d)\.[^.]+$|(?:test-)?fixtures\.|-fixtures\.|-fixture\.|-test-support\.|\/markdown-blocks\.mjs$/.test(file));
  const violations = files.flatMap(file => hardCodedBases(file, readFileSync(new URL(file, `file://${root}`), "utf8")));
  assert.deepEqual(violations, []);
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
