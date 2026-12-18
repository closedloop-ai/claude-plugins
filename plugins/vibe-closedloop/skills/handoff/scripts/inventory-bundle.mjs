// The prebuilt evidence bundle `handoff-inventory.mjs` adds in the handoff and
// pull-request phases, so `vibe-handoff-summarizer`
// writes prose over data instead of deriving it: the backend paths grouped by
// kind, the guard predicates and feature flag reads on the changed lines, the
// session's flag keys, the Storybook links to each changed story, and a blast
// bundle (owner, importing hosts, tests, stories, feature map ids) for each
// changed source file. Every field is read from the diff, the session record
// or the worktree; none is invented, and a field with nothing to say is an
// empty list, never a claim. A bound graph's tools are not called here:
// `blastBundle.source` says it is worktree evidence and the summarizer's graph
// calls stay owed.

import { createGraphPack } from "../../vibe/scripts/graph-pack.mjs";
import { execCommand } from "../../vibe/scripts/ws3-exec.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
import { isE2ePath, isTestFile } from "../../vibe/scripts/test-files.mjs";
import { fixedTestWaits } from "../../vibe/scripts/dist/qa-impact-parser.mjs";
import { parseUnifiedDiff, storyId } from "./diff-rules.mjs";
import { renameLines } from "./guardrails-gate.mjs";
import { storyExportNames, storyMetaTitle } from "./storybook-taxonomy.mjs";
import { changedLineRange, lineIndex } from "./line-index.mjs";

const SOURCE = /\.(?:tsx?|jsx?|mjs|cjs)$/;
const STORY = /\.stories\.[jt]sx?$/;
const MAX_ITEMS = 50;
const MAX_BLAST_FILES = 40;
export const INVENTORY_BUNDLE_BUDGET_MS = 30_000;
const BUDGET_EXPIRED = Symbol("inventory bundle budget exhausted");
// A flag read: the key is a string literal or an upper-case constant; the call or tag may span lines.
const FLAG_CALL = /\b(?:useFeatureFlag(?:Enabled)?|isFlagEnabled|getFeatureFlag|checkFeatureFlag)\s*\(\s*(?:["'`]([^"'`]+)["'`]|([A-Z][A-Z0-9_]*)\b)|<FeatureFlagged\b[^>]*?\b(?:flag|flagKey|name)=(?:["']([^"']+)["']|\{\s*(?:["'`]([^"'`]+)["'`]|([A-Z][A-Z0-9_]*)\b))/g;
const MAX_ALIAS_DEPTH = 4;
const FLAG_MODULE_PATHSPECS = ["*-flag.ts", "*-flags.ts", "*/feature-flags.ts", "*/feature-flags/*.ts"];
const GUARD = /\b(?:withAnyAuth|requireRole|requireOrg|requireAuth|assertOrg|assertCan|isAdmin|hasRole|hasPermission|canManage|can\()|\b(?:orgId|organizationId)\b.*(?:!==|===)|\bif\s*\(\s*!\s*(?:user|session|org|auth|isAdmin|canEdit|isOwner)\w*/;
const FLAG_NAME = /\bfeature[- ]?flag\w*|\buseFeatureFlag\w*|\bFeatureFlagged\b|\bisFlagEnabled\b/i;

/**
 * Backend files grouped by what they are: routes, services, schema, migrations, shared types, desktop main, other.
 * `groups` are the repository's folders for each (the provider's `recipes.areas.backendGroups`); the file name
 * shapes apply in any repository.
 */
export function backendGroups(backendFiles, groups = providerDataOr(sessionBinding(), "recipes", "areas", null)?.backendGroups ?? {}) {
  const under = (file, name) => (groups[name] ?? []).some((prefix) => file.startsWith(prefix));
  const kind = (file) => {
    if (/\/migrations\/|\/prisma\/migrations\//.test(`/${file}`)) return "migrations";
    if (/(?:^|\/)schema\.prisma$/.test(file) || under(file, "schema")) return "schema";
    if (/\/route\.tsx?$/.test(file) || under(file, "routes")) return "routes";
    if (/\/(?:lib|services?)\//.test(file) || /service[^/]*\.tsx?$/.test(file)) return "services";
    if (under(file, "sharedTypes")) return "sharedTypes";
    if (under(file, "desktopMain")) return "desktopMain";
    return "other";
  };
  const grouped = {};
  for (const entry of backendFiles) {
    const file = typeof entry === "string" ? entry : entry.path;
    (grouped[kind(file)] ??= []).push(file);
  }
  return Object.fromEntries(Object.entries(grouped).map(([name, list]) => [name, list.sort()]));
}

/** Added lines in changed source files that read a guard (auth, role, org match) or a feature flag; import lines and comments are not predicates. */
export function guardPredicates(files, readHead = () => undefined, checkpoint) {
  const found = [];
  for (const file of files.filter((entry) => entry.status !== "D" && SOURCE.test(entry.path) && !isTestFile(entry.path))) {
    const imports = renameLines(readHead(file.path) ?? "");
    for (const { line, text } of file.added) {
      checkpoint?.();
      if (imports.has(line) || /^\s*(?:import|export)\b[^=]*\bfrom\b/.test(text) || /^\s*(?:\/\/|\/\*|\*)/.test(text)) continue;
      if (GUARD.test(text) || FLAG_NAME.test(text)) found.push({ file: file.path, line, text: text.trim().slice(0, 200) });
    }
  }
  return { predicates: found.slice(0, MAX_ITEMS), total: found.length };
}

const escapeName = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The literal a constant resolves to through string definitions and aliases, searching `texts` then `lookup(name)`; null when it does not. */
export function resolveConstant(name, texts, lookup, depth = 0) {
  if (depth > MAX_ALIAS_DEPTH) return null;
  const definition = new RegExp(`export\\s+const\\s+${escapeName(name)}\\s*(?::[^=]+)?=\\s*(?:"([^"]+)"|'([^']+)'|([A-Z][A-Z0-9_]*))\\s*(?:as const)?\\s*;`);
  for (const text of [...texts, ...lookup(name)]) {
    const match = definition.exec(text);
    if (!match) continue;
    const literal = match[1] ?? match[2];
    if (literal) return { key: literal, source: "definition" };
    const inner = resolveConstant(match[3], texts, lookup, depth + 1);
    if (inner) return { key: inner.key, source: `alias of ${match[3]}` };
  }
  return null;
}

/** Flag keys read in the changed source files (literal or constant, calls spanning lines included) on added lines, and the keys the session record proposed. */
export function flagKeys(files, record, readHead = () => undefined, lookup = () => [], checkpoint) {
  const reads = [];
  const sources = files.filter((entry) => entry.status !== "D" && SOURCE.test(entry.path) && !isTestFile(entry.path));
  const texts = sources.map((entry) => readHead(entry.path)).filter((text) => typeof text === "string");
  for (const file of sources) {
    const added = file.added.map((entry) => entry.line).sort((a, b) => a - b);
    const head = readHead(file.path);
    const scanned = typeof head === "string" ? head : file.added.map((entry) => entry.text).join("\n");
    const offsetToLine = lineIndex(scanned);
    const lineOf = typeof head === "string" ? offsetToLine : (index) => file.added[offsetToLine(index) - 1]?.line ?? 0;
    let changed = 0;
    for (const match of scanned.matchAll(FLAG_CALL)) {
      checkpoint?.();
      const line = lineOf(match.index);
      while (added[changed] < line) changed++;
      if (changed === added.length) break;
      const close = scanned.indexOf(match[0].startsWith("<") ? ">" : ")", match.index + match[0].length);
      const endLine = close === -1 ? line : lineOf(close);
      if (added[changed] > Math.max(line, endLine)) continue;
      const literal = match[1] ?? match[3] ?? match[4];
      const constant = match[2] ?? match[5];
      if (literal) { reads.push({ key: literal, file: file.path, line }); continue; }
      const resolved = constant ? resolveConstant(constant, texts, lookup) : null;
      reads.push(resolved ? { key: resolved.key, file: file.path, line, constant, resolvedBy: resolved.source } : { key: null, file: file.path, line, constant, unresolved: true });
    }
  }
  const seen = new Set();
  const unique = reads.filter((item) => { const id = `${item.file}:${item.line}:${item.key ?? item.constant}`; if (seen.has(id)) return false; seen.add(id); return true; });
  return { readInDiff: unique.slice(0, MAX_ITEMS), recorded: record?.flagKeys ?? null };
}

/** Looks a constant's definition up in the repository's flag key modules (`git grep`, a few lines of context). */
export function flagModuleLookup(worktree, run = execCommand, remainingMs) {
  return (name) => {
    const grepped = run("git", ["-C", worktree, "grep", "-h", "-A3", "-E", `export const ${name}\\b`, "--", ...FLAG_MODULE_PATHSPECS],
      remainingMs ? { timeoutMs: remainingMs() } : undefined);
    remainingMs?.();
    return grepped.status === 0 ? grepped.stdout.split(/^--$/m) : [];
  };
}

/** The full-UI Storybook link for each story in a changed story file (`environment.md`, "Storybook links"). */
export function storybookLinks(files, record, readHead) {
  const base = record?.vercel?.storybookUrl ?? record?.stack?.storybookUrl ?? null;
  const stories = [];
  for (const file of files.filter((entry) => entry.status !== "D" && STORY.test(entry.path))) {
    const source = readHead(file.path);
    const title = source ? storyMetaTitle(source) : null;
    if (!title) continue;
    for (const name of storyExportNames(source)) {
      const id = storyId(title, name);
      stories.push({ file: file.path, storyId: id, url: base ? `${base.replace(/\/$/, "")}/?path=/story/${id}` : null });
    }
  }
  return { base, source: record?.vercel?.storybookUrl ? "verified Vercel storybookUrl" : record?.stack?.storybookUrl ? "local storybookUrl on the stack" : null, stories: stories.slice(0, MAX_ITEMS * 2), total: stories.length };
}

/** Advisory findings on added lines in E2E specs, helpers and Storybook files. */
export function testTimingAdvice(files, readHead, checkpoint) {
  const findings = [];
  for (const file of files) {
    if (file.status === "D" || !file.added.length || !SOURCE.test(file.path)
      || (!isE2ePath(file.path) && !STORY.test(file.path))) continue;
    const text = readHead(file.path);
    if (typeof text !== "string" || !text.includes("waitForTimeout")) continue;
    const lineOf = lineIndex(text);
    const rangeTouched = changedLineRange(file.added.map(entry => entry.line));
    for (const wait of fixedTestWaits(file.path, text)) {
      checkpoint?.();
      const line = lineOf(wait.start);
      const end = lineOf(wait.end);
      if (!rangeTouched(line, end)) continue;
      findings.push({ file: file.path, line, kind: wait.kind, advice: wait.kind === "fixed-hold"
        ? "Use the repository's gesture helper and wait for the expected state before releasing."
        : "Wait for the visible element, settled request or stable value the next step needs." });
    }
  }
  return findings;
}

/** Owner, importing hosts, tests, stories and feature map ids for each changed source file, from the worktree. */
export function blastBundle(worktree, files, pack = createGraphPack(), remainingMs) {
  const paths = files.filter((entry) => entry.status !== "D" && SOURCE.test(entry.path) && !isTestFile(entry.path) && !STORY.test(entry.path)).map((entry) => entry.path);
  const result = pack.pack({ worktree, paths: paths.slice(0, MAX_BLAST_FILES), terms: [], remainingMs });
  return {
    source: result.source,
    files: result.paths.map(({ path: file, owner, importers, tests, stories, featureMap }) => ({ path: file, owner, importers, tests, stories, featureMap })),
    truncated: Math.max(0, paths.length - MAX_BLAST_FILES),
    graphCallsStillOwed: result.graphCallsStillOwed,
  };
}

/**
 * Collect optional evidence under one monotonic deadline, including the lazy diff read.
 * Preserve completed fields on expiry and name the omitted fields in `skipped`.
 */
export function buildInventoryBundle({ worktree, diffText, backendFiles, record, readHead, pack, lookup,
  now = () => performance.now(), budgetMs = INVENTORY_BUNDLE_BUDGET_MS }) {
  const deadline = now() + budgetMs;
  const remainingMs = () => {
    const remaining = deadline - now();
    if (remaining <= 0) throw BUDGET_EXPIRED;
    return Math.ceil(remaining);
  };
  const read = file => {
    remainingMs();
    return readHead?.(file);
  };
  let files;
  const steps = [
    ["backendPaths", () => backendGroups(backendFiles)],
    ["guards", () => guardPredicates(files, read, remainingMs)],
    ["flagKeys", () => flagKeys(files, record, read, lookup ?? flagModuleLookup(worktree, execCommand, remainingMs), remainingMs)],
    ["storybookLinks", () => storybookLinks(files, record, read)],
    ["testTimingAdvice", () => testTimingAdvice(files, read, remainingMs)],
    ["blastBundle", () => blastBundle(worktree, files, pack, remainingMs)],
  ];
  const result = {};
  let completed = 0;
  try {
    const text = typeof diffText === "function" ? diffText(remainingMs()) : diffText;
    remainingMs();
    files = parseUnifiedDiff(text);
    for (const [name, collect] of steps) {
      remainingMs();
      const evidence = collect();
      remainingMs();
      result[name] = evidence;
      completed++;
    }
    return result;
  } catch (error) {
    if (error === BUDGET_EXPIRED || (error?.code === "ETIMEDOUT" && now() >= deadline)) {
      return { ...result, skipped: steps.slice(completed).map(([name]) => name) };
    }
    return { unavailable: String(error?.message ?? error).split("\n")[0] };
  }
}
