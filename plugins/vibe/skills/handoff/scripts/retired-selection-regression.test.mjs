import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { bindProviderInProcess, git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { prEvidenceValidationProblems, readDiff, selectionProblems } from "./pr-facts.mjs";

bindProviderInProcess(after);

test("a selected test deleted and retired by this change does not require a passing run", t => {
  const path = "src/deleted.test.ts";
  const evidence = {
    testSelection: [{ file: "src/example.ts", selector: "related", tests: [path] }],
    testRuns: [],
  };
  const files = [{ path, status: "D" }];
  assert.match(selectionProblems(evidence, files, [], null).join("\n"), /selected but no passing/);
  const fixture = makeHome("vibe-retired-selection-");
  t.after(fixture.cleanup);
  git(fixture.root, ["init", "-q"], fixture.home);
  const recordDir = join(fixture.root, ".git");
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(join(recordDir, "vibe-retired-tests.json"),
    JSON.stringify([{ path, retiredBy: "ISS-13999", covers: "retired feature" }]));
  assert.deepEqual(selectionProblems(evidence, files, [], null, undefined, null, fixture.root), []);
  assert.match(selectionProblems(evidence, [{ path, status: "M" }], [], null, undefined, null, fixture.root).join("\n"), /selected but no passing/);
});

test("a Git-deleted retired E2E spec is absent from tier requirements while a live spec stays", t => {
  const fixture = makeHome("vibe-retired-e2e-");
  t.after(fixture.cleanup);
  const run = (...args) => git(fixture.root, args, fixture.home);
  run("init", "-q");
  const retired = "e2e/retired.spec.ts";
  const live = "e2e/control.spec.ts";
  mkdirSync(join(fixture.root, "e2e"));
  for (const file of [retired, live]) writeFileSync(join(fixture.root, file), "// spec\n");
  run("add", ".");
  run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "add specs");
  const base = run("rev-parse", "HEAD");
  run("update-ref", "refs/remotes/origin/main", base);
  run("rm", "-q", retired);
  run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "retire spec");
  writeFileSync(join(fixture.root, ".git", "vibe-retired-tests.json"),
    JSON.stringify([{ path: retired, retiredBy: "ISS-13999", covers: "retired feature" }]));
  const evidence = {
    targetedInventory: { entries: [retired, live].map(path => ({ path, kind: "e2e" })) },
    e2eCapability: { tier: null },
  };
  const problems = prEvidenceValidationProblems(evidence, run("rev-parse", "HEAD"), {
    worktree: fixture.root, files: readDiff(fixture.root, base),
  });
  assert.deepEqual(problems.filter(problem => problem.includes("unavailable E2E spec")), [
    `${live}: unavailable E2E spec is not left explicitly for CI`,
  ]);
});
