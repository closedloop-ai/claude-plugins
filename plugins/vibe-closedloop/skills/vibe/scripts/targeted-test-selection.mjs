import { readFileSync } from "node:fs";
import path from "node:path";
import { importSpecifiers, resolveImport } from "../../handoff/scripts/source-imports.mjs";
import { directoryReadReasons, fileReadDependencies, genericGuardReasons, pathReaderFiles, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile } from "./test-files.mjs";

/** Pick every importer, path reader, and directory scanner of the changed files, retaining the reason for each edge. */
export function selectTargetedTests({ files, changed, read, importers = {} }) {
  const inventory = new Set([...files, ...changed]);
  const changedSet = new Set(changed);
  const changedTests = changed.filter(isCollectedTestFile);
  const paths = testPathIndex(inventory, changedSet);
  const tests = new Map();
  const add = (test, reason) => {
    if (!tests.has(test)) tests.set(test, new Set());
    tests.get(test).add(reason);
  };
  for (const file of changedSet) {
    for (const test of importers[file] ?? []) {
      if (isCollectedTestFile(test) && inventory.has(test)) add(test, `imports ${file}`);
    }
  }
  for (const test of files.filter(file => isCollectedTestFile(file))) {
    if (changedSet.has(test)) add(test, "changed test");
    const source = read(test);
    const imports = new Set(importSpecifiers(test, source));
    for (const spec of imports) {
      const file = resolveImport(test, spec, inventory);
      if (changedSet.has(file)) add(test, `imports ${file}`);
    }
    for (const file of pathReaderFiles(source, test, paths, changedSet, [], imports)) add(test, `reads path ${file}`);
    const dependencies = fileReadDependencies(test, source);
    for (const reason of directoryReadReasons(dependencies, changed)) add(test, reason);
    for (const reason of genericGuardReasons(test, dependencies, changedTests)) add(test, reason);
  }
  return [...tests].sort(([a], [b]) => a.localeCompare(b)).map(([test, reasons]) => ({ test, reasons: [...reasons].sort() }));
}

/** Read tracked and unignored test sources, including newly added tests in the worktree. */
export function worktreeTargetedTests(worktree, files, changed, importers) {
  return selectTargetedTests({ files, changed, importers, read: (file) => {
    try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return ""; }
  } });
}
