import { readFileSync } from "node:fs";
import path from "node:path";
import { createImportResolver, importSpecifiers } from "../../handoff/scripts/source-imports.mjs";
import { directoryReadReasons, fileReadDependencies, genericGuardReasons, pathReaderFiles, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile } from "./test-files.mjs";

/** Select direct test importers and changed tests within a fixed PR budget. */
export function directPrTests({ files, changed, readMany, aliases, now = Date.now, timeout = 5000 }) {
  const deadline = now() + timeout;
  const present = new Set(files);
  const changedPaths = new Set(changed);
  const candidates = [...present].filter(isCollectedTestFile);
  const selected = new Map(candidates.filter(file => changedPaths.has(file)).map(file => [file, new Set(["changed test"])]));
  const resolve = createImportResolver(new Set([...present, ...changedPaths]), aliases && (() => aliases));
  let warning;
  try {
    for (let offset = 0; changedPaths.size && offset < candidates.length; offset += 64) {
      const remaining = deadline - now();
      if (remaining <= 0) throw Object.assign(new Error("selection deadline"), { code: "ETIMEDOUT" });
      for (const [file, source] of readMany(candidates.slice(offset, offset + 64), remaining)) {
        if (now() >= deadline) throw Object.assign(new Error("selection deadline"), { code: "ETIMEDOUT" });
        for (const specifier of importSpecifiers(file, source ?? "", { includeRequire: true })) {
          const target = resolve(file, specifier);
          if (!changedPaths.has(target)) continue;
          if (!selected.has(file)) selected.set(file, new Set());
          selected.get(file).add(`imports ${target}`);
        }
      }
    }
  } catch (error) {
    warning = error.code === "ETIMEDOUT" ? `Direct test selection timed out after ${timeout} ms.`
      : "Direct test selection could not finish reading the outgoing tests.";
  }
  return { tests: [...selected].sort(([a], [b]) => a.localeCompare(b))
    .map(([test, reasons]) => ({ test, reasons: [...reasons].sort() })), warning };
}

/** Pick every importer, path reader, and directory scanner of the changed files, retaining the reason for each edge. */
export function selectTargetedTests({ files, changed, read, importers = {}, aliases }) {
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
  return selectTargetedTests({ files, changed, importers, read: (file) => {
    try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return ""; }
  } });
}
