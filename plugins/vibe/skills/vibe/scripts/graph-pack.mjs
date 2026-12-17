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
import { escapeRegExp, IMPORT_SPECIFIER, resolveImport, SOURCE_FILE } from "../../handoff/scripts/source-imports.mjs";
import { pathReaderFiles, testPathIndex } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { isCollectedTestFile, isTestFile } from "./test-files.mjs";
import { execCommand } from "./ws3-exec.mjs";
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

const FILE_READ = /\b(?:readFileSync|readFile)\s*\(/;
const DIRECTORY_SCAN = /\b(?:readdirSync|readdir|opendirSync|opendir|globSync|glob)\s*\(/;
const MODULE_URL = /\bnew URL\(\s*['"]([^'"\n]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
const READ_LITERAL = /\b(?:readFileSync|readFile|readdirSync|readdir|opendirSync|opendir)\s*\(\s*['"]([^'"\n]+)['"]/g;

/** A file reader can declare a dynamic dependency with a repo-relative
 * `@vibe-test-reads path/` comment. Use a trailing slash for a directory. */
export function fileReadDependencies(test, text) {
  const scans = DIRECTORY_SCAN.test(text);
  const dependencies = [...text.matchAll(/(?:\/\/|#)\s*@vibe-test-reads\s+([^\r\n]+?)[ \t]*$/gm)]
    .map(([, target]) => ({ target, directory: target.endsWith("/") }));
  if (scans || FILE_READ.test(text)) {
    for (const [, target] of text.matchAll(MODULE_URL)) {
      if (target.startsWith(".")) dependencies.push({
        target: path.posix.join(path.posix.dirname(test), target),
        directory: scans,
      });
    }
    for (const [call, target] of text.matchAll(READ_LITERAL)) {
      dependencies.push({ target, directory: DIRECTORY_SCAN.test(call) });
    }
  }
  return dependencies.flatMap(({ target, directory }) => {
    const resolved = path.posix.normalize(target).replace(/\/$/, "");
    return path.posix.isAbsolute(resolved) || resolved === ".." || resolved.startsWith("../") || resolved.includes("\\")
      ? [] : [{ target: resolved, directory }];
  });
}

/** Map changed paths to collected tests that read them without importing them. */
export function fileReaderTests(worktree, files, tracked, read = (file) => readFileSync(file, "utf8")) {
  const byFile = new Map(files.map(file => [file, []]));
  const changed = new Set(files);
  const pathIndex = testPathIndex(tracked, changed);
  for (const test of [...tracked].filter(isCollectedTestFile).sort()) {
    let text;
    try { text = read(path.join(worktree, test)); } catch { continue; }
    const dependencies = fileReadDependencies(test, text);
    const named = new Set(pathReaderFiles(text, test, pathIndex, changed));
    for (const [file, matches] of byFile) {
      if (test !== file && (named.has(file) || dependencies.some(({ target, directory }) =>
        file === target || (directory && (target === "." || file.startsWith(`${target}/`)))))) {
        matches.push({ test, node: /\bfrom\s+['"]node:test['"]|\brequire\(\s*['"]node:test['"]\s*\)/.test(text) });
      }
    }
  }
  return byFile;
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
  const git = (worktree, args) => run("git", ["-C", worktree, ...args]);

  function trackedFiles(worktree) {
    const result = readGitInventory(worktree, ["ls-files"], { run });
    return new Set(result.status === 0 ? result.stdout.split("\n").filter(Boolean) : []);
  }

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

  /** Tracked source files whose imports resolve to `file`. */
  function importers(worktree, file, tracked) {
    const stem = path.posix.basename(file).replace(/\.[jt]sx?$/, "");
    const hits = git(worktree, ["grep", "-lF", "-e", stem, "--", "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs"]).stdout.split("\n").filter(Boolean);
    const found = [];
    for (const hit of hits.filter((candidate) => candidate !== file && SOURCE_FILE.test(candidate))) {
      let text;
      try { text = read(path.join(worktree, hit)); } catch { continue; }
      for (const match of text.matchAll(IMPORT_SPECIFIER)) {
        if (resolveImport(hit, match[1], tracked) === file) { found.push(hit); break; }
      }
    }
    return found.sort();
  }

  function siblingTests(file, tracked) {
    const stem = path.posix.basename(file).replace(/\.[jt]sx?$/, "");
    const directory = path.posix.dirname(file);
    const names = [directory, path.posix.join(directory, "__tests__")];
    return [...tracked].filter((candidate) => names.includes(path.posix.dirname(candidate))
      && new RegExp(`^${escapeRegExp(stem)}\\.(?:test|spec)\\.[jt]sx?$`).test(path.posix.basename(candidate))).sort();
  }

  function siblingStories(file, tracked) {
    const stem = path.posix.basename(file).replace(/\.[jt]sx?$/, "");
    const directory = path.posix.dirname(file);
    return [...tracked].filter((candidate) => path.posix.dirname(candidate) === directory && path.posix.basename(candidate).startsWith(`${stem}.stories.`)).sort();
  }

  function describePath(worktree, file, tracked, texts, readers) {
    const normalized = file.replace(/^\.\//, "").replace(/\/$/, "");
    const isFile = tracked.has(normalized);
    const entry = { path: normalized, tracked: isFile || [...tracked].some((candidate) => candidate.startsWith(`${normalized}/`)), kind: isFile ? "file" : "directory" };
    const owner = nearest(worktree, isFile ? normalized : `${normalized}/x`, tracked);
    const ownersFile = texts.codeowners;
    entry.owner = { ...owner, codeowners: ownersFile ? codeowners(ownersFile, normalized) : [] };
    entry.featureMap = texts.featureMap ? featureMapIds(texts.featureMap, normalized) : [];
    if (!isFile) return { ...entry, importers: null, tests: null, stories: null };
    const all = importers(worktree, normalized, tracked);
    const fileReaders = (readers.get(normalized) ?? []).map(({ test }) => test);
    const tests = [...new Set([...all.filter((item) => isTestFile(item)), ...siblingTests(normalized, tracked)])].sort();
    const stories = [...new Set([...all.filter((item) => STORY.test(item)), ...siblingStories(normalized, tracked)])].sort();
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

  function precedents(worktree, term) {
    const grepped = git(worktree, ["grep", "-liwF", "-e", term, "--", "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs"]).stdout.split("\n").filter(Boolean)
      .filter((file) => !isTestFile(file));
    return { term, total: grepped.length, files: grepped.slice(0, MAX_PRECEDENTS) };
  }

  function pack({ worktree, paths, terms = [] }) {
    const bound = binding === undefined ? sessionBinding(worktree) : binding;
    const featureMap = providerDataOr(bound, "recipes", "featureMap", null);
    const tracked = trackedFiles(worktree);
    const readIf = (candidates) => {
      const found = candidates.find((file) => tracked.has(file));
      return found ? read(path.join(worktree, found)) : null;
    };
    const texts = {
      codeowners: readIf(CODEOWNERS_PATHS),
      featureMap: featureMap ? readIf([...tracked].filter((file) => new RegExp(featureMap).test(file)).slice(0, 1)) : null,
    };
    const readers = fileReaderTests(worktree, paths.map(file => file.replace(/^\.\//, "")), tracked, read);
    return {
      schema: PACK_SCHEMA,
      head: git(worktree, ["rev-parse", "HEAD"]).stdout.trim(),
      source: providerDataOr(bound, "graph", "packSource", WORKTREE_SOURCE),
      paths: paths.map((file) => describePath(worktree, file, tracked, texts, readers)),
      precedents: terms.filter((term) => term.length >= MIN_TERM).map((term) => precedents(worktree, term)),
      graphCallsStillOwed: graphCallsStillOwed(bound),
    };
  }

  return { pack };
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
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    process.exit(failScript(error, 2));
  }
}
