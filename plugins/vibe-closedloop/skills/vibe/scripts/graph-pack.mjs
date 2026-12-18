#!/usr/bin/env node
// One context pack for the writer and the Spec Card: for each file or directory a request will touch, the owner,
// the importing hosts, the tests and stories that cover it, the feature map
// entries that name it (when the bound provider's recipe names the
// repository's feature map file), and the precedents for the request's terms,
// read from the worktree in one pass. It replaces the three advisor launches
// that each searched for the same things (`vibe-backend-worker`,
// `vibe-primitive-worker`, `vibe-storybook-decomposer` placement mode), and it
// is the evidence a session without a graph reads in its place.
//
// It is worktree evidence, not graph evidence: a bound graph provider's tools
// are MCP calls this script cannot make, so the pack lists them under
// `graphCallsStillOwed` (the provider's `data.graph.packCallsOwed`; none
// without one), and a required Graph block is not satisfied by it.
//
// Usage: graph-pack.mjs --worktree <path> --paths <a,b,...> [--terms <t1,t2,...>] [--out <file>]
// Prints the pack JSON (`vibe.graph-pack/1`); with --out writes it too. Reads
// only: `git ls-files`, `git grep`, the CODEOWNERS and feature map files.

import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createImportResolver, escapeRegExp, IMPORT_SPECIFIER, SOURCE_FILE } from "../../handoff/scripts/source-imports.mjs";
import { directoryReadReasons, fileReadDependencies, pathReaderFiles, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile, isTestFile } from "./test-files.mjs";
import { DEFAULT_TIMEOUT_MS, execCommand } from "./ws3-exec.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

export const PACK_SCHEMA = "vibe.graph-pack/1";
const STORY = /\.stories\.[jt]sx?$/;
const COMPONENT = /\.[jt]sx$/;
const WORKTREE_SOURCE = "worktree: git ls-files, git grep and CODEOWNERS";
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const MAX_LIST = 25;
const MAX_PRECEDENTS = 10;
const MIN_TERM = 3;
const MIN_TOKEN = 8;
const IMPORT_PATHSPECS = ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs"];
const fileStem = file => path.posix.basename(file).replace(/\.[jt]sx?$/, "");

/** Map changed paths to collected tests that read them without importing them. */
export function fileReaderTests(worktree, files, tracked, read = (file) => readFileSync(file, "utf8"), checkpoint, tests) {
  const byFile = new Map(files.map(file => [file, []]));
  if (byFile.size === 0) return byFile;
  const changed = new Set(files);
  const pathIndex = testPathIndex(tracked, changed);
  for (const test of (tests ?? [...tracked].filter(isCollectedTestFile)).sort()) {
    checkpoint?.();
    let text;
    try { text = read(path.join(worktree, test)); } catch { continue; }
    const dependencies = fileReadDependencies(test, text);
    const targets = new Set(pathReaderFiles(text, test, pathIndex, changed));
    const directories = [];
    for (const dependency of dependencies) {
      if (dependency.directory) directories.push(dependency);
      else if (changed.has(dependency.target)) targets.add(dependency.target);
    }
    if (directories.length) {
      for (const file of changed) {
        if (directoryReadReasons(directories, [file]).length) targets.add(file);
      }
    }
    for (const file of targets) {
      if (file !== test) byFile.get(file).push({ test, node: /\bfrom\s+['"]node:test['"]|\brequire\(\s*['"]node:test['"]\s*\)/.test(text) });
    }
  }
  return byFile;
}

/** Index the requested sibling directories and collect test candidates in the same tracked-file pass. */
function trackedByDirectory(tracked, files, checkpoint) {
  const byDirectory = new Map();
  for (const file of files) {
    const directory = path.posix.dirname(file);
    byDirectory.set(directory, []);
    byDirectory.set(path.posix.join(directory, "__tests__"), []);
  }
  const tests = [];
  for (const file of tracked) {
    checkpoint?.();
    byDirectory.get(path.posix.dirname(file))?.push(file);
    if (isCollectedTestFile(file)) tests.push(file);
  }
  return { byDirectory, tests };
}

/** The CODEOWNERS pattern as a RegExp, or null for one it cannot express. */
export function ownersPattern(pattern) {
  if (!pattern || pattern.startsWith("!") || pattern.includes("[")) return null;
  const anchored = pattern.startsWith("/");
  const body = pattern.replace(/^\//, "");
  const directory = body.endsWith("/");
  const source = escapeRegExp(directory ? body.slice(0, -1) : body)
    .replace(/\\\*\\\*/g, "\u0000").replace(/\\\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${anchored || body.includes("/") ? "" : "(?:.*/)?"}${source}${directory ? "(?:/.*)?" : "(?:/.*)?"}$`);
}

/** The owners the last matching CODEOWNERS line gives `file`, or an empty list. */
export function codeowners(text, file) {
  let owners = [];
  for (const line of text.split("\n")) {
    const [pattern, ...rest] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (!pattern || rest.length === 0) continue;
    const matcher = ownersPattern(pattern);
    if (matcher?.test(file)) owners = rest;
  }
  return owners;
}

/** The feature map entry ids whose block names `file`, or a folder holding it, in backticks. */
export function featureMapIds(text, file) {
  const ids = [];
  for (const block of text.split(/^### /m).slice(1)) {
    const id = /\(`([^`]+)`\)/.exec(block.split("\n")[0])?.[1];
    if (!id) continue;
    const tokens = [...block.matchAll(/`([^`\n]*\/[^`\n]*)`/g)].flatMap((match) => match[1].split(/[,\s]+/).map((token) => token.replace(/^[a-z-]+:\s*/i, "")));
    if (tokens.some((token) => token.length >= MIN_TOKEN && (file === token || file.startsWith(token.endsWith("/") ? token : `${token}`) || (token.startsWith(`${file}/`))))) ids.push(id);
  }
  return ids;
}

/** The graph calls a pack leaves owed for `binding`: the bound graph provider's, or none. */
export function graphCallsStillOwed(binding) {
  return Object.freeze([...providerDataOr(binding, "graph", "packCallsOwed", [])]);
}

/**
 * `binding` is the session's provider binding (by default the one recorded for the worktree each pack reads).
 */
export function createGraphPack({ run = execCommand, read = (file) => readFileSync(file, "utf8"), binding } = {}) {
  /** The nearest tracked AGENTS.md at or above `file`'s folder, and the nearest package.json name. */
  function nearest(worktree, file, tracked) {
    let directory = path.posix.dirname(file);
    let agentsMd = null;
    let packageName = null;
    for (;;) {
      const prefix = directory === "." ? "" : `${directory}/`;
      if (!agentsMd && tracked.has(`${prefix}AGENTS.md`)) agentsMd = `${prefix}AGENTS.md`;
      if (!packageName && tracked.has(`${prefix}package.json`)) {
        try { packageName = JSON.parse(read(path.join(worktree, `${prefix}package.json`))).name ?? null; } catch { packageName = null; }
        if (packageName === null) packageName = `${prefix}package.json`;
      }
      if (directory === "." || directory === "/") break;
      directory = path.posix.dirname(directory);
    }
    return { agentsMd, package: packageName };
  }

  /** Match all stems in one Git pass and resolve each candidate file's imports once. */
  function collectImporters(worktree, files, tracked, git, checkpoint) {
    const stems = new Map(files.map(file => [file, fileStem(file)]));
    const found = new Map(files.map(file => [file, []]));
    if (stems.size === 0) return found;
    const patterns = [...new Set(stems.values())].flatMap(stem => ["-e", stem]);
    const hits = git(["grep", "-lF", ...patterns, "--", ...IMPORT_PATHSPECS]).stdout.split("\n");
    const resolve = createImportResolver(tracked);
    for (const hit of hits) {
      checkpoint?.();
      if (!SOURCE_FILE.test(hit)) continue;
      let text;
      try { text = read(path.join(worktree, hit)); } catch { continue; }
      const targets = new Set();
      for (const match of text.matchAll(IMPORT_SPECIFIER)) {
        checkpoint?.();
        const file = resolve(hit, match[1]);
        // Keep the per-target grep filter even when a directory import resolves to an index.
        if (file !== hit && stems.has(file) && text.includes(stems.get(file))) targets.add(file);
      }
      for (const file of targets) found.get(file).push(hit);
    }
    for (const hits of found.values()) hits.sort();
    return found;
  }

  function siblingTests(file, byDirectory) {
    const matcher = new RegExp(`^${escapeRegExp(fileStem(file))}\\.(?:test|spec)\\.[jt]sx?$`);
    const directory = path.posix.dirname(file);
    const nested = path.posix.join(directory, "__tests__");
    return [...byDirectory.get(directory), ...byDirectory.get(nested)].filter(candidate => matcher.test(path.posix.basename(candidate))).sort();
  }

  function siblingStories(file, byDirectory) {
    const prefix = `${fileStem(file)}.stories.`;
    return byDirectory.get(path.posix.dirname(file)).filter(candidate => path.posix.basename(candidate).startsWith(prefix)).sort();
  }

  function describePath(worktree, normalized, tracked, texts, readers, importers, byDirectory) {
    const isFile = tracked.has(normalized);
    const entry = { path: normalized, tracked: isFile || [...tracked].some((candidate) => candidate.startsWith(`${normalized}/`)), kind: isFile ? "file" : "directory" };
    const owner = nearest(worktree, isFile ? normalized : `${normalized}/x`, tracked);
    const ownersFile = texts.codeowners;
    entry.owner = { ...owner, codeowners: ownersFile ? codeowners(ownersFile, normalized) : [] };
    entry.featureMap = texts.featureMap ? featureMapIds(texts.featureMap, normalized) : [];
    if (!isFile) return { ...entry, importers: null, tests: null, stories: null };
    const all = importers.get(normalized);
    const fileReaders = (readers.get(normalized) ?? []).map(({ test }) => test);
    const tests = [...new Set([...all.filter((item) => isTestFile(item)), ...siblingTests(normalized, byDirectory)])].sort();
    const stories = [...new Set([...all.filter((item) => STORY.test(item)), ...siblingStories(normalized, byDirectory)])].sort();
    const hosts = all.filter((item) => !isTestFile(item) && !STORY.test(item));
    return {
      ...entry,
      importers: {
        components: hosts.filter((item) => COMPONENT.test(item)).slice(0, MAX_LIST),
        other: hosts.filter((item) => !COMPONENT.test(item)).slice(0, MAX_LIST),
        total: hosts.length,
      },
      tests: [...new Set([...tests.slice(0, MAX_LIST), ...fileReaders])].sort(),
      stories: stories.slice(0, MAX_LIST),
    };
  }

  function precedents(git, term) {
    const grepped = git(["grep", "-liwF", "-e", term, "--", ...IMPORT_PATHSPECS]).stdout.split("\n").filter(Boolean)
      .filter((file) => !isTestFile(file));
    return { term, total: grepped.length, files: grepped.slice(0, MAX_PRECEDENTS) };
  }

  /** `remainingMs` is the caller's optional deadline check and remaining command time. */
  function pack({ worktree, paths, terms = [], remainingMs }) {
    const checkedRun = (command, args, options) => {
      const result = run(command, args, remainingMs ? {
        ...options, timeoutMs: Math.min(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, remainingMs()),
      } : options);
      remainingMs?.();
      if (remainingMs && result.status === 124) throw new Error(result.stderr);
      return result;
    };
    const git = args => checkedRun("git", ["-C", worktree, ...args]);
    remainingMs?.();
    const bound = binding === undefined ? sessionBinding(worktree) : binding;
    const featureMap = providerDataOr(bound, "recipes", "featureMap", null);
    const inventory = readGitInventory(worktree, ["ls-files"], { run: checkedRun });
    const tracked = new Set(inventory.status === 0 ? inventory.stdout.split("\n").filter(Boolean) : []);
    const readIf = (candidates) => {
      const found = candidates.find((file) => tracked.has(file));
      return found ? read(path.join(worktree, found)) : null;
    };
    const texts = {
      codeowners: readIf(CODEOWNERS_PATHS),
      featureMap: featureMap ? readIf([firstMatchingFile(tracked, new RegExp(featureMap), remainingMs)]) : null,
    };
    const normalized = paths.map(file => file.replace(/^\.\//, "").replace(/\/$/, ""));
    const files = normalized.filter(file => tracked.has(file));
    const { byDirectory, tests } = trackedByDirectory(tracked, files, remainingMs);
    const readers = files.length ? fileReaderTests(worktree, paths.map(file => file.replace(/^\.\//, "")), tracked, read, remainingMs, tests) : new Map();
    const importers = collectImporters(worktree, files, tracked, git, remainingMs);
    return {
      schema: PACK_SCHEMA,
      head: git(["rev-parse", "HEAD"]).stdout.trim(),
      source: providerDataOr(bound, "graph", "packSource", WORKTREE_SOURCE),
      paths: normalized.map((file) => {
        remainingMs?.();
        return describePath(worktree, file, tracked, texts, readers, importers, byDirectory);
      }),
      precedents: terms.filter((term) => term.length >= MIN_TERM).map((term) => precedents(git, term)),
      graphCallsStillOwed: graphCallsStillOwed(bound),
    };
  }

  return { pack };
}

/** Find the first feature map in Git order without exhausting the inventory. */
function firstMatchingFile(tracked, matcher, checkpoint) {
  for (const file of tracked) {
    checkpoint?.();
    if (matcher.test(file)) return file;
  }
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { worktree: { type: "string" }, paths: { type: "string" }, terms: { type: "string" }, out: { type: "string" } } });
  if (!values.worktree || !values.paths) throw new Error("--worktree and --paths are required.");
  const list = (text) => (text ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const result = createGraphPack().pack({ worktree: path.resolve(values.worktree), paths: list(values.paths), terms: list(values.terms) });
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (values.out) {
    mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    writeFileSync(values.out, text);
  }
  process.stdout.write(text);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
