import { readFileSync } from "node:fs";
import path from "node:path";
import { createImportResolver, importSpecifiers, SOURCE_FILE } from "../../handoff/scripts/source-imports.mjs";
import { directoryReadReasons, fileReadDependencies, genericGuardReasons, pathReaderFiles, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile } from "./test-files.mjs";

const IMPORT_SOURCE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less)$/i;

/** Walk reverse imports once per changed source, including barrels and test helpers. */
function addTransitiveImporters(files, changed, readMany, resolve, add) {
  const sources = changed.filter(file => SOURCE_FILE.test(file) && !isCollectedTestFile(file));
  if (!sources.length) return;
  const readers = new Map();
  const modules = files.filter(file => IMPORT_SOURCE.test(file));
  for (let offset = 0; offset < modules.length; offset += 200) {
    for (const [file, source] of readMany(modules.slice(offset, offset + 200))) {
      for (const specifier of importSpecifiers(file, source, { includeRequire: true })) {
        const target = resolve(file, specifier);
        if (!target) continue;
        if (!readers.has(target)) readers.set(target, new Set());
        readers.get(target).add(file);
      }
    }
  }
  for (const source of sources) {
    const visited = new Set([source]);
    for (const file of visited) {
      for (const reader of readers.get(file) ?? []) {
        if (isCollectedTestFile(reader)) add(reader, `imports ${source}`);
        visited.add(reader);
      }
    }
  }
}

/** Pick every importer, path reader, and directory scanner of the changed files, retaining the reason for each edge. */
export function selectTargetedTests({ files, changed, read, readMany = paths => paths.map(file => [file, read(file)]),
  importers = {}, transitive = false, aliases }) {
  const inventory = new Set([...files, ...changed]);
  const resolve = createImportResolver(inventory, aliases && (() => aliases));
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
  if (transitive) addTransitiveImporters(files, changed, readMany, resolve, add);
  for (const test of files.filter(file => isCollectedTestFile(file))) {
    if (changedSet.has(test)) add(test, "changed test");
    const source = read(test);
    const imports = new Set(importSpecifiers(test, source));
    for (const spec of imports) {
      const file = resolve(test, spec);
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
  return selectTargetedTests({ files, changed, importers, transitive: true, read: (file) => {
    try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return ""; }
  } });
}
