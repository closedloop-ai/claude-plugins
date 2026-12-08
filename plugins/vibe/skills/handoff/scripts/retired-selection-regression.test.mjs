import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { bindProviderInProcess, git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { selectionProblems } from "./pr-facts.mjs";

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
