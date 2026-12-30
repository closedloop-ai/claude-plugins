#!/usr/bin/env node
// Classifies only the changes made since the last automated QA pass. The
// result decides whether local QA needs nothing, selected functional lanes,
// or visual QA for named screens and their previously checked states.
// Evidence is screen-addressed. A commit id is only a diff boundary and is
// never part of the evidence identity.
// Importer JSON shape: {"importers":{"changed/file":["importer/file"]}}.
// Evidence JSON shape: {"screens":[{"id":"screen","states":[],"flagArms":[]}]}.

import { createImportClosure, SOURCE_FILE } from "./source-imports.mjs";
import { gitBaseReader } from "./frozen-render-base.mjs";
import { committedFile } from "../../../lib/vibe/scripts/tested-head.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { documentationOnlyMainMerge } from "../../../lib/vibe/scripts/main-merge-evidence.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs, TextDecoder } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { GRAPH_CHANGE_SELECTOR, readTestSelection } from "./pr-evidence-schema.mjs";
import { isTestFile, isE2ePath, TEST_SPEC_PATTERN } from "../../vibe/scripts/test-files.mjs";
import { commentlessAst, sourceComments } from "../../vibe/scripts/dist/qa-impact-parser.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { repositoryLayout } from "../../vibe/scripts/area-paths.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { validationChange, ValidationChange } from "../../../lib/vibe/scripts/validation-diff.mjs";

const { withStableSource } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

export const QaImpact = Object.freeze({ None: "None", LanesOnly: "Lanes only", Visual: "Visual QA" });

const SAFE_ROOT_FILES = new Set(["CHANGELOG.md", "CHANGES.md", "HISTORY.md", "RELEASE.md", "RELEASES.md", "README.md"]);
const CI_CONFIG = /^(?:\.github\/(?:workflows\/[^/]+\.ya?ml|dependabot\.ya?ml|CODEOWNERS)|\.circleci\/config\.ya?ml|\.buildkite\/[^/]+\.ya?ml|Jenkinsfile)$/i;
const TOKENIZED_SOURCE = /\.(?:[cm]?[jt]sx?)$/i;
const UI_CAPABLE = /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|html?|mdx|woff2?|ttf|otf|eot|mp4|webm|og[gv]|mp3|wav)$/i;
const UI_TOKEN_SOURCE = /(?:^|\/)(?:(?:tokens?|themes?)\.[cm]?[jt]s|(?:tokens?|themes?)(?:\/|-).+\.[cm]?[jt]s)$/i;
const DOC_FILE = /\.(?:md|rst|txt)$/i;
const LOCKFILE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/;
const UI_PACKAGES = new Set(["react", "react-dom", "next", "tailwindcss", "storybook", "lucide-react", "framer-motion", "motion", "cmdk", "recharts", "sonner", "vaul", "date-fns", "react-markdown"]);
const UI_PACKAGE_SCOPES = ["@radix-ui/", "@tailwindcss/", "@storybook/", "@floating-ui/", "@tanstack/", "@tiptap/"];
const UI_CONFIG = /(?:^|\/)(?:tailwind|postcss)\.config\.(?:[cm]?[jt]s)$|(?:^|\/)\.storybook\/preview\.(?:[cm]?[jt]sx?)$/i;
const VERSIONED_JSON = /(?:^|\/)(?:package|plugin)\.json$/;
const CONFIG_DEFAULT = ".vibe/qa-impact.json";
const BARE_FIXTURE = /(?:^|\/)fixtures\//;
const BEHAVIOR_DIRECTIVE = /(?:@jsx(?:ImportSource|Runtime)?\b|webpack(?:ChunkName|Mode|Prefetch|Preload|Ignore|Exports|FetchPriority)\b|@vite-ignore\b|@ts-(?:ignore|expect-error|nocheck|check)\b|(?:eslint|stylelint|oxlint)-(?:disable|enable)\b|(?:prettier|biome|format)-ignore\b|deno-lint-ignore\b)/i;
const TAILWIND_CLASS = /(?:^|\s)(?:[a-z][\w-]*:)*(?:-?[a-z][\w]*-[\w\[\]/.%:-]+)(?=\s|$)/i;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const GIT_TEXT_MAX_BUFFER = 64 * 1024 * 1024;

function git(worktree, args) {
  return execFileSync("git", ["-C", worktree, ...args], {
    encoding: "utf8", maxBuffer: GIT_TEXT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function lines(text) {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function readAt(worktree, ref, file) {
  try {
    const object = `${ref}:${file}`;
    if (git(worktree, ["cat-file", "-t", object]) !== "blob") return null;
    const size = Number(git(worktree, ["cat-file", "-s", object]));
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const value = execFileSync("git", ["-C", worktree, "cat-file", "blob", object], {
      encoding: "buffer", maxBuffer: size + 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    if (value.includes(0)) return null;
    return UTF8.decode(value);
  } catch {
    return null;
  }
}

function readHead(worktree, file) {
  try {
    if (git(worktree, ["ls-files", "--stage", "--", file]).startsWith("160000 ")) return null;
    const content = readFileSync(path.join(worktree, file));
    return content.includes(0) ? null : UTF8.decode(content);
  } catch { return null; }
}

/** Canonical AST text from the compiler bundled with this plugin, with comments removed. */
export function semanticSourceText(file, source) {
  if (source === null || !TOKENIZED_SOURCE.test(file)) return null;
  try {
    return commentlessAst(file, source);
  } catch {
    return null;
  }
}

function changedComments(before, after) {
  const remaining = [...before];
  const changed = [];
  for (const comment of after) {
    const index = remaining.indexOf(comment);
    if (index >= 0) remaining.splice(index, 1);
    else changed.push(comment);
  }
  return [...remaining, ...changed];
}

function commentOnlyImpact(file, before, after, tailwindScanned) {
  if (before === after) return "safe";
  const oldTree = semanticSourceText(file, before);
  const newTree = semanticSourceText(file, after);
  if (oldTree === null || newTree === null || oldTree !== newTree) return null;
  const oldComments = sourceComments(file, before);
  const newComments = sourceComments(file, after);
  if (oldComments === null || newComments === null) return null;
  const changed = changedComments(oldComments, newComments);
  if (changed.some((comment) => BEHAVIOR_DIRECTIVE.test(comment))) return "directive";
  if (tailwindScanned && changed.some((comment) => TAILWIND_CLASS.test(comment))) return "tailwind";
  return "safe";
}

function versionOnly(file, before, after) {
  if (!VERSIONED_JSON.test(file) || before === null || after === null) return false;
  try {
    const clean = (text) => {
      const value = JSON.parse(text);
      delete value.version;
      return value;
    };
    return JSON.stringify(clean(before)) === JSON.stringify(clean(after));
  } catch {
    return false;
  }
}

function lockfileMovesUi(before, after) {
  const oldLines = new Set((before ?? "").split("\n"));
  return (after ?? "").split("\n").some((line) => !oldLines.has(line) && lockfileUiPackage(line));
}

function isUiPackage(name) {
  return UI_PACKAGES.has(name) || UI_PACKAGE_SCOPES.some((scope) => name.startsWith(scope));
}

function manifestMovesUi(file, before, after) {
  if (path.posix.basename(file) !== "package.json" || before === null || after === null) return false;
  try {
    const oldManifest = JSON.parse(before);
    const newManifest = JSON.parse(after);
    const oldDeps = { ...oldManifest.dependencies, ...oldManifest.devDependencies, ...oldManifest.peerDependencies };
    const newDeps = { ...newManifest.dependencies, ...newManifest.devDependencies, ...newManifest.peerDependencies };
    return [...new Set([...Object.keys(oldDeps), ...Object.keys(newDeps)])].some((name) => isUiPackage(name) && oldDeps[name] !== newDeps[name]);
  } catch {
    return false;
  }
}

/** Exact UI package named by one lockfile line, or null. */
export function lockfileUiPackage(line) {
  const text = line.trim().replace(/^['"]/, "").replace(/^\/?node_modules\//, "");
  const found = /^(?<name>@[^/\s:'"]+\/[^@\s:'"]+|[^@/\s:'"]+)(?:@[^\s:'"]+)?['"]?:/.exec(text)?.groups?.name;
  if (!found) return null;
  return isUiPackage(found) ? found : null;
}

function normalizeCodePath(value) {
  const text = String(value).trim();
  return text.includes(": ") ? text.slice(text.indexOf(": ") + 2) : text;
}

function pathMatches(file, owner) {
  if (file === owner) return true;
  if (owner.endsWith("-")) return file.startsWith(owner);
  if (owner.endsWith("/")) return file.startsWith(owner);
  if (!file.startsWith(owner)) return false;
  return ["/", ".", "-", "_"].includes(file[owner.length]);
}

function featurePaths(entry) {
  return [...(entry.webPages ?? []), ...(entry.code ?? []).map(normalizeCodePath)].filter(Boolean);
}

function configuredPaths(config, key) {
  return Array.isArray(config?.[key]) ? config[key].map((item) => String(item)) : [];
}

function inConfiguredPath(file, paths) {
  return paths.some((owner) => pathMatches(file, owner.endsWith("/") ? owner : `${owner}/`));
}

export function normalizeImporters(raw) {
  if (raw === undefined || raw === null) return null;
  const envelopes = [raw?.importers, raw?.files].filter((value) => value !== undefined);
  if (envelopes.length > 1) return null;
  const source = envelopes[0] ?? raw;
  if (!Array.isArray(source)) return source && typeof source === "object" ? new Map(Object.entries(source)) : null;
  const importers = new Map();
  for (const entry of source) {
    const lists = [entry?.importers, entry?.paths].filter((value) => value !== undefined);
    if (typeof entry?.file !== "string" || lists.length !== 1 || !Array.isArray(lists[0]) || importers.has(entry.file)) {
      if (typeof entry?.file === "string") importers.set(entry.file, undefined);
      continue;
    }
    importers.set(entry.file, lists[0]);
  }
  return importers;
}

function normalizeLaneSelections(raw) {
  if (!raw) return null;
  const source = raw?.files ?? raw;
  return new Map(Object.entries(source).map(([file, lanes]) => [file, Array.isArray(lanes) ? lanes : []]));
}

function splitZero(buffer) {
  const values = buffer.toString("utf8").split("\0");
  if (values.at(-1) === "") values.pop();
  return values;
}

function evidenceById(evidence) {
  return new Map((evidence?.screens ?? []).map((screen) => [screen.id ?? screen.screen, screen]));
}

/** Validates screen and state evidence without accepting a commit hash as identity. */
export function evidenceProblems(evidence) {
  const problems = [];
  if (!Array.isArray(evidence?.screens)) return ["QA evidence needs a screens array"];
  for (const key of ["head", "sha", "commit", "headSha", "commitSha"]) {
    if (key in evidence) problems.push(`QA evidence records ${key}; QA evidence is screen and state based`);
  }
  for (const [index, screen] of evidence.screens.entries()) {
    const name = screen?.id ?? screen?.screen;
    if (!name) problems.push(`screen ${index + 1} has no id`);
    if (!Array.isArray(screen?.states) || screen.states.length === 0) problems.push(`${name ?? `screen ${index + 1}`} has no checked states`);
    if (!Array.isArray(screen?.flagArms)) problems.push(`${name ?? `screen ${index + 1}`} has no flagArms array`);
    for (const key of ["head", "sha", "commit", "headSha", "commitSha"]) {
      if (key in (screen ?? {})) problems.push(`${name ?? `screen ${index + 1}`} records ${key}; QA evidence is screen and state based`);
    }
  }
  return problems;
}

function changedBetween(worktree, from, to) {
  const output = execFileSync("git", ["-C", worktree, "diff", "--name-only", "-z", "--no-renames", from, to], {
    encoding: "buffer", maxBuffer: GIT_TEXT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"],
  });
  return new Set(splitZero(output));
}

function differsBetween(worktree, from, to, file) {
  try {
    execFileSync("git", ["-C", worktree, "diff", "--quiet", from, to, "--", file], { stdio: "ignore" });
    return false;
  } catch {
    return true;
  }
}

/** Files changed by branch commits versus files arriving only through main merges. */
export function changeOrigins(worktree, since, head = "HEAD") {
  const ownFiles = new Set();
  const mergeFiles = new Set();
  for (const row of lines(git(worktree, ["rev-list", "--first-parent", "--reverse", "--parents", `${since}..${head}`]))) {
    const [commit, firstParent, secondParent] = row.split(/\s+/);
    if (!firstParent) continue;
    if (!secondParent) {
      for (const file of changedBetween(worktree, firstParent, commit)) ownFiles.add(file);
      continue;
    }
    const incoming = changedBetween(worktree, firstParent, commit);
    for (const file of incoming) mergeFiles.add(file);
    for (const file of incoming) if (differsBetween(worktree, secondParent, commit, file)) ownFiles.add(file);
  }
  for (const file of ownFiles) mergeFiles.delete(file);
  return { ownFiles, mergeFiles };
}

function rawEntries(worktree, refs) {
  const output = execFileSync("git", ["-C", worktree, "diff", "--raw", "-z", "--no-renames", ...refs], {
    encoding: "buffer", maxBuffer: GIT_TEXT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"],
  });
  const fields = splitZero(output);
  const result = [];
  for (let index = 0; index < fields.length; index += 2) {
    const header = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(fields[index]);
    const file = fields[index + 1];
    if (!header || file === undefined) throw new Error("git diff returned an unreadable raw change record");
    result.push({ path: file, status: header[5], oldMode: header[1], newMode: header[2], modeChanged: header[1] !== header[2] });
  }
  return result;
}

function changedEntries(worktree, since, atCommit) {
  if (atCommit) return rawEntries(worktree, [since, atCommit]);
  const result = rawEntries(worktree, [since]);
  // A gitlink can leave a regular file on disk; preserve the committed type change.
  for (const entry of rawEntries(worktree, [since, 'HEAD']).filter(entry => entry.newMode === '160000')) {
    if (!result.some(item => item.path === entry.path)) result.push(entry);
  }
  for (const file of readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
    if (!result.some(entry => entry.path === file)) result.push({ path: file, status: "A", oldMode: "000000", newMode: "100644", modeChanged: true });
  }
  return result;
}

function screenEvidence(entry, recorded) {
  if (recorded) return { id: entry.id, title: entry.title, states: recorded.states, flagArms: recorded.flagArms, ...(recorded.hosts ? { hosts: recorded.hosts } : {}) };
  return {
    id: entry.id,
    title: entry.title,
    states: ["all affected states"],
    flagArms: [...new Set([...(entry.webGates ?? []), ...(entry.desktopGates ?? [])])],
  };
}

function recordedScreens(evidence) {
  return [...(evidence?.screens ?? []), ...(evidence?.touchedScreens ?? [])].map((screen) => ({
    id: screen.id ?? screen.screen,
    ...(screen.title ? { title: screen.title } : {}),
    states: screen.states,
    flagArms: screen.flagArms,
    ...(screen.hosts ? { hosts: screen.hosts } : {}),
  }));
}

function withWarnings(result, warnings) {
  return warnings.length ? { ...result, warnings: [...new Set(warnings)] } : result;
}

/** Classifies by proving safe files first; every unproven file is at least Lanes only. */
export function classifyQaImpact({ files, before, after, changes = new Map(), importers, featureMap, evidence, laneSelections, ownFiles = new Set(), mergeFiles = new Set(), config }) {
  const recorded = evidenceById(evidence);
  const entries = Array.isArray(featureMap?.entries) ? featureMap.entries : null;
  const docs = configuredPaths(config, "docs");
  const configuredUi = configuredPaths(config, "ui");
  const tailwind = [...configuredPaths(config, "tailwind"), ...configuredPaths(config, "tailwindContent")];
  const tests = [];
  const unsafe = [];
  const tailwindComments = new Set();
  for (const file of files) {
    const oldText = before.get(file) ?? null;
    const newText = after.get(file) ?? null;
    const change = changes.get(file);
    const readablePair = oldText !== null && newText !== null && !change?.modeChanged && !["A", "D"].includes(change?.status);
    const commentImpact = readablePair ? commentOnlyImpact(file, oldText, newText, inConfiguredPath(file, tailwind)) : null;
    if (commentImpact === "tailwind") tailwindComments.add(file);
    const kind = validationChange(file, () => ({ before: oldText, after: newText }), change);
    if (kind !== ValidationChange.Other || (isTestFile(file) && !BARE_FIXTURE.test(file))) {
      tests.push(file);
      unsafe.push(file);
    } else if (readablePair && ((!file.includes("/") && SAFE_ROOT_FILES.has(file))
      || CI_CONFIG.test(file)
      || versionOnly(file, oldText, newText)
      || (DOC_FILE.test(file) && inConfiguredPath(file, docs))
      || commentImpact === "safe")) {
      // Explicitly proven unable to change rendered behavior.
    } else {
      unsafe.push(file);
    }
  }

  const warnings = [];
  if (entries === null && unsafe.length) warnings.push("screen map unavailable; unproven UI changes classify upward");
  const info = unsafe.map((file) => {
    const importing = importers?.get(file);
    const graphAvailable = importing !== undefined;
    const paths = [file, ...(importing ?? [])];
    const matched = entries?.filter((entry) => featurePaths(entry).some((owner) => paths.some((item) => pathMatches(item, owner)))) ?? [];
    const mergeOnly = mergeFiles.has(file) && !ownFiles.has(file);
    const test = tests.includes(file);
    const configuredAsUi = inConfiguredPath(file, configuredUi);
    const uiCapable = !test && (UI_CAPABLE.test(file) || UI_TOKEN_SOURCE.test(file) || UI_CONFIG.test(file) || configuredAsUi
      || tailwindComments.has(file) || matched.length > 0
      || (LOCKFILE.test(file) && lockfileMovesUi(before.get(file) ?? null, after.get(file) ?? null))
      || manifestMovesUi(file, before.get(file) ?? null, after.get(file) ?? null));
    return { file, importing, graphAvailable, matched, mergeOnly, test, uiCapable };
  });

  const prScreenIds = new Set(recorded.keys());
  for (const item of info.filter((entry) => !entry.mergeOnly)) for (const entry of item.matched) prScreenIds.add(entry.id);
  const affected = new Map();
  const laneFiles = [];
  let visual = false;
  for (const item of info) {
    if (!item.graphAvailable) warnings.push(`import graph unavailable for ${item.file}; classification used file type and screen-map evidence`);
    if (item.mergeOnly && item.graphAvailable && entries !== null) {
      const reached = item.matched.filter((entry) => prScreenIds.has(entry.id));
      if (reached.length === 0) continue;
      visual ||= item.uiCapable;
      reached.forEach((entry) => affected.set(entry.id, entry));
      if (item.test || !item.uiCapable) laneFiles.push(item.file);
      continue;
    }
    if (item.mergeOnly && (!item.graphAvailable || entries === null)) {
      warnings.push(`import graph or screen map unavailable for incoming ${item.file}; classified upward for the PR scope`);
    }
    if (item.test || !item.uiCapable) laneFiles.push(item.file);
    if (item.uiCapable) {
      visual = true;
      if (!item.mergeOnly || item.graphAvailable) item.matched.forEach((entry) => affected.set(entry.id, entry));
    }
  }

  const laneMap = normalizeLaneSelections(laneSelections);
  const unmappedLaneFiles = laneFiles.filter((file) => !(laneMap?.get(file)?.length > 0));
  if (unmappedLaneFiles.length) throw new Error(`laneSelections must name at least one lane for changed non-safe files: ${unmappedLaneFiles.join(", ")}`);
  const lanes = [...new Set(laneFiles.flatMap((file) => laneMap?.get(file) ?? []))];
  if (visual) {
    let screens = [...affected.values()].map((entry) => screenEvidence(entry, recorded.get(entry.id)));
    if (screens.length === 0) screens = recordedScreens(evidence);
    if (screens.length === 0) warnings.push("Visual QA is required but no mapped or PR-touched screen was supplied");
    return withWarnings({ outcome: QaImpact.Visual, lanes, screens, changedFiles: files, testFiles: tests,
      reason: "a changed file is UI-capable" }, warnings);
  }
  if (laneFiles.length) {
    return withWarnings({ outcome: QaImpact.LanesOnly, lanes, screens: [], changedFiles: files, testFiles: tests,
      reason: "changed files are not proven safe for local functional coverage" }, warnings);
  }
  return { outcome: QaImpact.None, lanes: [], screens: [], changedFiles: files, reason: "every changed file is explicitly proven safe" };
}

/** Shared inputs can reach a surface through the runtime without a source import. */
function captureSharedInput(file) {
  return SHARED_LANE_INPUT.test(file) || UI_TOKEN_SOURCE.test(file) || UI_CONFIG.test(file)
    || /(?:^|\/)(?:\.storybook|public|tokens?|themes?)\/|(?:^|\/)(?:tokens?|themes?)[.-]|(?:^|\/)\.env(?:\.|$)/i.test(file)
    || /\.(?:css|scss|sass|less)$/i.test(file) && !/\.module\.(?:css|scss|sass|less)$/i.test(file);
}

/** Use the same immutable blob reader and import walk as frozen story selection. */
function captureDependencies(worktree, revision, paths) {
  const { baseFiles, baseBlobs } = gitBaseReader(worktree, revision);
  const nonRegular = new Set(readGitInventory(worktree, ["ls-tree", "-r", "-z", revision]).split("\0")
    .filter(entry => /^(?:120000|160000) /.test(entry)).map(entry => entry.slice(entry.indexOf("\t") + 1)));
  const read = (files) => {
    if (files.some(file => /[\r\n]/.test(file) || nonRegular.has(file))) throw new Error("unsupported capture dependency");
    const texts = baseBlobs(files);
    if ([...texts.values()].some(source => source === null || /\bimport\s*\.\s*meta\s*\.\s*glob\b/.test(source))) {
      throw new Error("unreadable or dynamic capture dependency");
    }
    return texts;
  };
  const closure = createImportClosure(baseFiles, read, undefined, { valueOnly: true, strictLocal: true, strictWorkspace: true })(paths);
  if (paths.some(file => !closure.has(file) || !SOURCE_FILE.test(file)) || [...closure].some(file => nonRegular.has(file))) {
    throw new Error("capture path is missing or unsupported");
  }
  return closure;
}

/** Carry a capture only when both revisions prove the same unaffected source closure. */
export function captureCarryReason(worktree, from, to, paths) {
  try {
    if (!/^[a-f0-9]{40}$/.test(from) || !/^[a-f0-9]{40}$/.test(to)) return null;
    git(worktree, ["merge-base", "--is-ancestor", from, to]);
    const captured = new Set(paths);
    let config = null;
    try { config = committedFile(worktree, from, CONFIG_DEFAULT); } catch { /* No committed documentation policy. */ }
    const docs = config ? configuredPaths(JSON.parse(UTF8.decode(config)), "docs") : [];
    const entries = changedEntries(worktree, from, to);
    if (entries.some(({ path: file, oldMode, newMode }) => captured.has(file) || captureSharedInput(file)
        || [oldMode, newMode].some(mode => !["000000", "100644"].includes(mode)))) return null;
    const safe = ({ path: file }) => CI_CONFIG.test(file) || SAFE_ROOT_FILES.has(file)
      || DOC_FILE.test(file) && inConfiguredPath(file, docs)
      || isTestFile(file) && !BARE_FIXTURE.test(file) && !/(?:^|\/)__(?:fixtures|mocks)__\//.test(file);
    const knownNonRendering = entries.every(safe);
    if (paths.length === 0) return knownNonRendering ? "the intervening changes cannot affect the captured surface" : null;
    if (entries.some(entry => !safe(entry) && !SOURCE_FILE.test(entry.path))) return null;
    const before = captureDependencies(worktree, from, paths);
    const after = captureDependencies(worktree, to, paths);
    if (before.size !== after.size || [...after].some(file => !before.has(file))
        || entries.some(({ path: file }) => before.has(file))) return null;
    return knownNonRendering ? "the intervening changes cannot affect the captured surface"
      : "the intervening changes are outside the captured surface's imports and shared inputs";
  } catch { return null; }
}

/** Classify the current working tree against a recorded QA boundary, with exact input evidence. */
export function qaImpact({ worktree, since, evidence, graphImporters, featureMap, laneSelections, config, atCommit, directTree = false }) {
  return withStableSource(worktree, () => {
    const problems = evidenceProblems(evidence);
    if (problems.length) throw new Error(problems.join("; "));
    const entries = changedEntries(worktree, since, atCommit);
    const files = entries.map((entry) => entry.path);
    const before = new Map(files.map((file) => [file, readAt(worktree, since, file)]));
    const after = new Map(files.map((file) => [file, (atCommit ? readAt(worktree, atCommit, file) : readHead(worktree, file))]));
    const origins = directTree ? { ownFiles: new Set(files), mergeFiles: new Set() } : changeOrigins(worktree, since, atCommit ?? "HEAD");
    for (const file of (atCommit ? [] : [...git(worktree, ['diff', '--name-only', '-z', 'HEAD']).split('\0'),
      ...readGitInventory(worktree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')]).filter(Boolean)) {
      origins.ownFiles.add(file);
      origins.mergeFiles.delete(file);
    }
    const result = classifyQaImpact({ files, before, after, changes: new Map(entries.map((entry) => [entry.path, entry])),
      importers: normalizeImporters(graphImporters), featureMap, evidence,
      laneSelections, ownFiles: origins.ownFiles, mergeFiles: origins.mergeFiles, config });
    if (result.lanes.length === 0) return result;
    const laneMap = normalizeLaneSelections(laneSelections) ?? new Map();
    const changed = new Set(files);
    const relevant = [...laneMap.entries()].filter(([file, lanes]) => changed.has(file) && lanes.some((lane) => result.lanes.includes(lane)))
      .map(([file]) => file).sort();
    const hash = createHash("sha256").update(JSON.stringify(result.lanes));
    for (const file of relevant) hash.update(`\n${file}\0${semanticSourceText(file, after.get(file) ?? null) ?? after.get(file) ?? "unreadable"}`);
    return { ...result, laneKey: hash.digest("hex").slice(0, 16) };
  });
}

const SHARED_LANE_INPUT = /(?:^|\/)(?:[^/]*lock(?:\.json|\.yaml|\.yml|\.toml)?|npm-shrinkwrap\.json|go\.sum|Pipfile\.lock|package\.json|deno\.jsonc?|pnpm-workspace\.yaml|lerna\.json|nx\.json|workspace\.json|Cargo\.toml|go\.work|pyproject\.toml|\.gitmodules|turbo\.json|[^/]*[.-]config\.[^/]+|tsconfig[^/]*\.json|(?:Dockerfile|Makefile)[^/]*|\.npmrc|\.yarnrc(?:\.yml)?)$/i;

export function turboInputsOnly(before, after) {
  if (before === null || after === null) return null;
  const old = JSON.parse(before), next = JSON.parse(after);
  if (!old || !next || typeof old !== "object" || typeof next !== "object") return null;
  const tasks = old.tasks ?? old.pipeline;
  const updated = next.tasks ?? next.pipeline;
  const changed = Object.keys(tasks ?? {}).filter(task => !isDeepStrictEqual(tasks[task], updated?.[task]));
  if (changed.length !== 1) return null;
  const [task] = changed;
  const prior = tasks[task]?.inputs, added = updated?.[task]?.inputs;
  if (!Array.isArray(prior) || !Array.isArray(added) || added.length <= prior.length
    || added.some(input => typeof input !== "string" || !input) || new Set(added).size !== added.length
    || !prior.every(input => added.includes(input))
    || added.some(input => !prior.includes(input) && /^(?:!|\$(?!TURBO_ROOT\$\/))/.test(input))) return null;
  const reconstructed = structuredClone(old);
  (reconstructed.tasks ?? reconstructed.pipeline)[task].inputs = added;
  return isDeepStrictEqual(reconstructed, next) ? task : null;
}

/** Classifies carry from a committed delta and its exact repository and graph selections. */
export function committedLaneDelta(worktree, request, base, head) {
  const entries = changedEntries(worktree, base, head);
  const files = entries.map(entry => entry.path).sort();
  const trees = [base, head].map(sha => git(worktree, ["rev-parse", `${sha}^{tree}`]));
  const proof = { base, head, fromTree: trees[0], toTree: trees[1], files,
    digest: createHash("sha256").update(JSON.stringify({ trees, files })).digest("hex") };
  if (files.length === 0 && documentationOnlyMainMerge(worktree, base, head)) {
    const impact = { outcome: QaImpact.None, changedFiles: files, lanes: [], screens: [] };
    return { impact, proof: { ...proof, selection: { repository: {}, graph: null, lanes: [], tests: [] } } };
  }
  const candidates = Array.isArray(request.committedSelection) ? request.committedSelection : [request.committedSelection];
  const matching = candidates.filter(row => row?.base === base && row.head === head);
  const selection = matching.length === 1 ? matching[0] : null;
  const laneMap = normalizeLaneSelections(request.laneSelections) ?? new Map();
  const lanes = new Set(), tests = new Set();
  const names = list => Array.isArray(list) && list.every(value => typeof value === "string" && value.trim());
  const addLanes = (file, mapped) => {
    if (!names(mapped) || !mapped.length) throw new Error(`repository lane selector did not classify ${file}`);
    mapped.forEach(lane => lanes.add(lane));
  };
  for (const { path: file, newMode, oldMode } of entries) {
    if ([newMode, oldMode].some(mode => !["000000", "100644", "100755"].includes(mode))
      || CI_CONFIG.test(file) || /^(?:\.github\/(?:actions|workflows)\/|\.buildkite\/|\.circleci\/)/.test(file)) throw new Error(`shared lane input changed: ${file}`);
    if (!SHARED_LANE_INPUT.test(file)) { addLanes(file, laneMap?.get(file)); continue; }
    const task = file === "turbo.json" && turboInputsOnly(readAt(worktree, base, file), readAt(worktree, head, file));
    if (!task) throw new Error(`shared lane input changed: ${file}`);
    const taskLanes = selection?.turboTasks?.[task];
    const guardLanes = selection?.turboInputsGuard;
    addLanes(`turbo task ${task}`, taskLanes);
    addLanes("turbo inputs guard", guardLanes);
    laneMap.set(file, [...taskLanes, ...guardLanes]);
  }
  if (selection?.base !== base || selection.head !== head || selection.complete !== true) {
    throw new Error("missing or incomplete graph selection for the committed delta");
  }
  if (selection.supplementalLanes !== undefined) addLanes("full lanes selected by the graph", selection.supplementalLanes);
  const graph = readTestSelection(selection);
  if (graph.problems.length) throw new Error(graph.problems.join("; "));
  for (const file of files) {
    for (const selector of [GRAPH_CHANGE_SELECTOR, "e2e-reference"]) {
      const rows = graph.entries.filter(entry => entry.file === file && entry.selector === selector);
      if (rows.length !== 1 || !names(rows[0].tests)) throw new Error(`missing or incomplete ${selector} selection for ${file}`);
      for (const test of rows[0].tests) tests.add(test);
    }
  }
  for (const { path: file, status } of entries) {
    if (status !== "D" && isTestFile(file)) tests.add(file);
    if (status !== "D" && isE2ePath(file) && TEST_SPEC_PATTERN.test(file)) tests.add(file);
  }
  for (const test of tests) addLanes(test, laneMap?.get(test));
  const impact = qaImpactDirectCommitScope(worktree, { ...request, since: base, lastQa: { boundary: base },
    laneSelections: { files: Object.fromEntries(laneMap) } }, head);
  return { impact, proof: { ...proof, selection: { repository: request.laneSelections, graph: selection,
    lanes: [...lanes].sort(), tests: [...tests].sort() } } };
}

/** Recomputes a caller's impact request in the current worktree. */
export function qaImpactRequest(worktree, request) {
  return impactRequestAt(worktree, request);
}

/** Recompute from immutable proof objects; ancestry is still mandatory at that exact proof. */
export function qaImpactRequestAtCommit(worktree, request, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit ?? "") || git(worktree, ["rev-parse", "--verify", `${commit}^{commit}`]) !== commit) throw new Error("unverified proof commit");
  return impactRequestAt(worktree, request, commit);
}

/** Classify a direct immutable tree delta; only the carry validator and the lane reuse after an amend use non-ancestor evidence. */
export function qaImpactDirectCommitScope(worktree, request, commit) {
  for (const sha of [request?.lastQa?.boundary, commit]) {
    if (!/^[a-f0-9]{40}$/.test(sha ?? "") || git(worktree, ["rev-parse", "--verify", `${sha}^{commit}`]) !== sha) throw new Error("direct scope needs verified full commit SHAs");
  }
  return impactRequestAt(worktree, request, commit, true);
}

function impactRequestAt(worktree, request, atCommit, directTree = false) {
  const since = request?.lastQa?.boundary;
  if (typeof since !== "string" || !since.trim() || (request.since !== undefined && request.since !== since)) {
    throw new Error("impact request needs lastQa.boundary as its recorded last-QA point");
  }
  const head = atCommit ?? git(worktree, ["rev-parse", "HEAD"]);
  let boundary;
  try {
    boundary = git(worktree, ["rev-parse", "--verify", `${since}^{commit}`]);
    if (!directTree) execFileSync("git", ["-C", worktree, "merge-base", "--is-ancestor", boundary, head], { stdio: "ignore" });
  } catch {
    throw new Error("lastQa.boundary must resolve to an ancestor of HEAD");
  }
  if (boundary === head && (atCommit || !git(worktree, ["status", "--porcelain"]))) throw new Error("lastQa.boundary must precede HEAD");
  const laneMap = normalizeLaneSelections(request.laneSelections);
  if (!laneMap?.size || ![...laneMap.values()].some((lanes) => lanes.length > 0)) throw new Error("impact request needs non-empty laneSelections");
  return qaImpact({ worktree, since: boundary, atCommit, directTree, evidence: request.evidence, graphImporters: request.graphImporters,
    featureMap: request.featureMap, laneSelections: request.laneSelections, config: request.config });
}

function load(file, label) {
  if (!file || !existsSync(file)) throw new Error(`${label} is required and must exist`);
  return JSON.parse(readFileSync(file, "utf8"));
}

function loadOptional(file) {
  return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    worktree: { type: "string" }, since: { type: "string" }, evidence: { type: "string" }, "graph-importers": { type: "string" },
    "feature-map": { type: "string" }, "lane-selections": { type: "string" }, config: { type: "string" }, request: { type: "string" },
  } });
  if (!values.worktree || (!values.request && (!values.since || !values.evidence))) {
    throw new Error("Usage: qa-impact.mjs --worktree <path> (--request <classification request JSON> | --since <last QA boundary> --evidence <screen evidence JSON> [inputs])");
  }
  if (values.request) {
    process.stdout.write(`${JSON.stringify(qaImpactRequest(values.worktree, load(values.request, "classification request")), null, 2)}\n`);
    return;
  }
  // The repository's feature map (the provider's layout recipe), when it has one.
  const featureMapDefault = repositoryLayout().qaFeatureMap;
  const featureMapFile = values["feature-map"] ?? (featureMapDefault ? path.join(values.worktree, featureMapDefault) : null);
  const configFile = values.config ?? path.join(values.worktree, CONFIG_DEFAULT);
  const result = qaImpact({
    worktree: values.worktree,
    since: values.since,
    evidence: load(values.evidence, "screen evidence"),
    graphImporters: loadOptional(values["graph-importers"]),
    featureMap: loadOptional(featureMapFile),
    laneSelections: loadOptional(values["lane-selections"]),
    config: loadOptional(configFile),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isEntryPoint(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
