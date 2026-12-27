import { readFileSync } from "node:fs";
import path from "node:path";
import { createImportResolver, importSpecifiers } from "../../handoff/scripts/source-imports.mjs";
import { declaredReadReasons, directoryReadReasons, fileReadDependencies, genericGuardReasons, helperReadReasons, pathReaderFiles, sourceNames, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile } from "./test-files.mjs";

const SELECTION_TIMEOUT_MS = 5000;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
// Each batch starts one Git process, so small batches spend the budget on starting them.
const READ_BATCH = 512;

function checkDeadline(now, deadline) {
  const remaining = deadline - now();
  if (remaining <= 0) throw Object.assign(new Error("selection deadline"), { code: "ETIMEDOUT" });
  return remaining;
}

/** Read the files that share the most folders with a change first, so a list cut short holds the likeliest tests. */
function nearestFirst(files, changedPaths) {
  const folders = file => file.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));
  const near = new Set([...changedPaths].flatMap(folders));
  const depth = new Map(files.map(file => [file, folders(file).filter(folder => near.has(folder)).length]));
  return [...files].sort((a, b) => depth.get(b) - depth.get(a));
}

/** Whether a selected test reaches the change only through other modules. */
export const isIndirect = ({ reasons }) => reasons.every(reason => reason.startsWith("reaches "));

const cutShort = (error, timeout) => error.code === "ETIMEDOUT"
  ? `Test selection timed out after ${timeout} ms. This list is incomplete.`
  : "Test selection could not finish reading the outgoing files. This list is incomplete.";

const sortedSelection = (selected) => [...selected].sort(([a], [b]) => a.localeCompare(b))
  .map(([test, reasons]) => ({ test, reasons: [...reasons].sort() }));

/** Any quoted module after from, import or require, comments and quoted source included: a cheap superset of the real imports. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
const POSSIBLE_IMPORT = new RegExp(`\\b(?:from|import|require)${GAP}(?:\\(${GAP})?["']([^"']+)["']`, "g");

const resolved = (file, specifiers, resolve) => new Set(specifiers.map(specifier => resolve(file, specifier)).filter(Boolean));
const possibleTargets = (file, source, resolve) => resolved(file, [...source.matchAll(POSSIBLE_IMPORT)].map(match => match[1]), resolve);
/** The exact imports. A module's erased type imports cannot change what it runs. */
const exactTargets = (file, source, resolve) =>
  resolved(file, importSpecifiers(file, source, { includeRequire: true, valueOnly: !isCollectedTestFile(file) }), resolve);

/**
 * Add each test that reaches a changed file only through other modules, with the module it imports on the shortest
 * way there. `imports` holds the targets the caller already read; those of a file in `sources` are only possible ones
 * and are parsed exactly when the walk gets to them. Reading stops at four fifths of the budget, so the links read so
 * far can still be followed. The returned warning says when the list is incomplete.
 */
function addIndirectTests({ selected, present, changedPaths, imports, sources, readMany, resolve, now, deadline, timeout }) {
  if (!changedPaths.size) return undefined;
  let warning;
  try {
    const readBy = deadline - timeout / 5;
    const unread = nearestFirst([...present].filter(file => SCRIPT_FILE.test(file) && !imports.has(file)), changedPaths);
    for (let offset = 0; offset < unread.length; offset += READ_BATCH) {
      for (const [file, source] of readMany(unread.slice(offset, offset + READ_BATCH), checkDeadline(now, readBy))) {
        checkDeadline(now, readBy);
        sources.set(file, source ?? "");
        imports.set(file, possibleTargets(file, source ?? "", resolve));
      }
    }
  } catch (error) {
    warning = cutShort(error, timeout);
  }
  const importers = new Map();
  for (const [file, targets] of imports) {
    for (const target of targets) {
      if (!importers.has(target)) importers.set(target, []);
      importers.get(target).push(file);
    }
  }
  const reached = new Map([...changedPaths].map(file => [file, file]));
  try {
    // The map grows while it is walked, so each module is visited once, nearest first.
    for (const [file, origin] of reached) {
      for (const importer of importers.get(file) ?? []) {
        if (reached.has(importer)) continue;
        if (sources.has(importer)) {
          checkDeadline(now, deadline);
          imports.set(importer, exactTargets(importer, sources.get(importer), resolve));
          sources.delete(importer);
        }
        if (!imports.get(importer).has(file)) continue;
        reached.set(importer, origin);
        if (isCollectedTestFile(importer) && !selected.has(importer)) selected.set(importer, new Set([`reaches ${origin} through ${file}`]));
      }
    }
  } catch (error) {
    warning ??= cutShort(error, timeout);
  }
  return warning;
}

/** Readers and directory scanners imported by a test contribute the same evidence to both selectors. */
function importedReadReasons(source, targets, module, changed) {
  const helpers = [...targets].filter(file => SCRIPT_FILE.test(file)).map(module).filter(Boolean);
  return new Set([
    ...helperReadReasons(sourceNames(source), helpers, changed),
    ...helpers.flatMap(helper => directoryReadReasons(helper.dependencies, changed)
      .filter(reason => reason.startsWith("scans directory "))
      .map(reason => `${reason} through ${helper.file}`)),
  ]);
}

const moduleReader = (file, source) => ({ file, ...sourceNames(source), dependencies: fileReadDependencies(file, source) });

/** Select changed tests, direct importers and tests that declare or show they scan a changed file, then tests that reach a change through other modules, in one PR time budget. */
export function directPrTests({ files, changed, readMany, aliases, now = Date.now, timeout = SELECTION_TIMEOUT_MS }) {
  const deadline = now() + timeout;
  const present = new Set(files);
  const changedPaths = new Set(changed);
  const candidates = nearestFirst([...present].filter(isCollectedTestFile), changedPaths);
  const selected = new Map(candidates.filter(file => changedPaths.has(file)).map(file => [file, new Set(["changed test"])]));
  const resolve = createImportResolver(new Set([...present, ...changedPaths]), aliases && (() => aliases));
  const imports = new Map();
  const sources = new Map();
  const testSources = new Map();
  let warning;
  try {
    for (let offset = 0; changedPaths.size && offset < candidates.length; offset += READ_BATCH) {
      for (const [file, source] of readMany(candidates.slice(offset, offset + READ_BATCH), checkDeadline(now, deadline))) {
        checkDeadline(now, deadline);
        testSources.set(file, source ?? "");
        for (const reason of [...declaredReadReasons(source ?? "", changed), ...directoryReadReasons(fileReadDependencies(file, source ?? ""), changed)]) {
          if (!selected.has(file)) selected.set(file, new Set());
          selected.get(file).add(reason);
        }
        const possible = possibleTargets(file, source ?? "", resolve);
        if (![...possible].some(target => changedPaths.has(target))) {
          imports.set(file, possible);
          sources.set(file, source ?? "");
          continue;
        }
        const targets = exactTargets(file, source ?? "", resolve);
        imports.set(file, targets);
        for (const target of targets) {
          if (!changedPaths.has(target)) continue;
          if (!selected.has(file)) selected.set(file, new Set());
          selected.get(file).add(`imports ${target}`);
        }
      }
    }
    const helpers = [...new Set([...imports.values()].flatMap(targets => [...targets]))]
      .filter(file => present.has(file) && SCRIPT_FILE.test(file));
    const modules = new Map();
    const readBy = deadline - timeout / 5;
    for (let offset = 0; offset < helpers.length; offset += READ_BATCH) {
      for (const [file, source] of readMany(helpers.slice(offset, offset + READ_BATCH), checkDeadline(now, readBy))) {
        checkDeadline(now, readBy);
        modules.set(file, moduleReader(file, source ?? ""));
        if (!imports.has(file)) {
          sources.set(file, source ?? "");
          imports.set(file, possibleTargets(file, source ?? "", resolve));
        }
      }
    }
    for (const [file, source] of testSources) {
      checkDeadline(now, readBy);
      const module = target => modules.get(target);
      if (!importedReadReasons(source, imports.get(file), module, changed).size) continue;
      const targets = exactTargets(file, source, resolve);
      sources.delete(file);
      imports.set(file, targets);
      for (const reason of importedReadReasons(source, targets, module, changed)) {
        if (!selected.has(file)) selected.set(file, new Set());
        selected.get(file).add(reason);
      }
    }
  } catch (error) {
    warning = cutShort(error, timeout);
  }
  const indirectWarning = addIndirectTests({ selected, present, changedPaths, imports, sources, readMany, resolve, now, deadline, timeout });
  return { tests: sortedSelection(selected), warning: warning ?? indirectWarning };
}

/**
 * Pick every importer, path reader, and directory scanner of the changed files, retaining the reason for each edge.
 * The walk through other modules has its own time limit; `warn` hears when that cuts the list short.
 */
export function selectTargetedTests({ files, changed, read, importers = {}, aliases, now = Date.now, timeout = SELECTION_TIMEOUT_MS, warn = () => {} }) {
  const inventory = new Set([...files, ...changed]);
  const resolve = createImportResolver(inventory, aliases && (() => aliases));
  const changedSet = new Set(changed);
  const changedTests = changed.filter(isCollectedTestFile);
  const paths = testPathIndex(inventory, changedSet);
  const tests = new Map();
  const targets = new Map();
  const modules = new Map();
  const moduleNames = (file) => {
    if (!modules.has(file)) modules.set(file, moduleReader(file, read(file)));
    return modules.get(file);
  };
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
    targets.set(test, new Set([...imports].map(spec => resolve(test, spec)).filter(Boolean)));
    for (const file of targets.get(test)) {
      if (changedSet.has(file)) add(test, `imports ${file}`);
    }
    for (const reason of importedReadReasons(source, targets.get(test), moduleNames, changed)) add(test, reason);
    for (const file of pathReaderFiles(source, test, paths, changedSet, [], imports)) add(test, `reads path ${file}`);
    const dependencies = fileReadDependencies(test, source);
    for (const reason of directoryReadReasons(dependencies, changed)) add(test, reason);
    for (const reason of genericGuardReasons(test, dependencies, changedTests)) add(test, reason);
  }
  const warning = addIndirectTests({ selected: tests, present: new Set(files), changedPaths: changedSet, imports: targets, sources: new Map(),
    readMany: batch => batch.map(file => [file, read(file)]), resolve, now, deadline: now() + timeout, timeout });
  if (warning) warn(warning);
  return sortedSelection(tests);
}

/** Read tracked and unignored test sources, including newly added tests in the worktree. */
export function worktreeTargetedTests(worktree, files, changed, importers, warn) {
  return selectTargetedTests({ files, changed, importers, warn, read: (file) => {
    try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return ""; }
  } });
}
