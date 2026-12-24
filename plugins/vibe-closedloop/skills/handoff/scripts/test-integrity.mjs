// Mechanical evidence gate for tests whose setup can make them pass without
// exercising the behavior they claim. The verifier records a failing mutation
// for each changed responsive, absence, card-layout, or null-value assertion. PR facts
// recomputes the candidates from the final diff, so prose cannot waive one.

import { lineIndex } from "./line-index.mjs";
import { isE2ePath, isTestFile } from "../../vibe/scripts/test-files.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createImportClosure, escapeRegExp } from "./source-imports.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { workspacePackages } from "../../../lib/vibe/scripts/workflow-lane-definitions.mjs";
import { caseFilter, caseSpans, reportedAs, vitestEvidence } from "../../../lib/handoff/scripts/proof-parsers.mjs";
import { assertedRenderedValues, expectArgumentSpan, moduleExportReturnsOnlyNull, moduleNamedImport, responsiveTestRanges, viewportWidthMutation } from "../../vibe/scripts/dist/qa-impact-parser.mjs";

const STORY_FILE = /\.stories\.[cm]?[jt]sx?$/;
const RESPONSIVE_NAME = /(?:narrow|mobile)/i;
const ABSENCE_ASSERTION = /toHaveCount\(\s*0\s*\)|\.not\s*\.\s*(?:toBeInTheDocument|toBeVisible|toBeAttached|toExist|toHaveProperty|toContain|toHaveBeenCalled)\s*\(|\.\s*(?:toBeNull|toBeHidden)\s*\(/;
const ABSENCE_MATCHER = /^\s*(?:\.\s*(?:resolves|rejects)\s*)?(\.not\s*)?\.\s*(toHaveCount|toBeInTheDocument|toBeVisible|toBeAttached|toExist|toBeNull|toBeHidden|toHaveProperty|toContain|toHaveBeenCalled)\s*\(/;
const ASSERTION_FAILURE = /\bAssertionError\b|\bexpect\s*\(|\bExpected(?: count)?:|\bReceived(?: count)?:/i;
// Keep route groups, parameters, slots and intercept markers whole. A stack frame's wrapping parenthesis
// has neither a group closer before the next separator nor the spelling of an intercept marker.
const DIAGNOSTIC_LOCATION = /(?:[A-Za-z0-9_./\\@$-]|\[\[[^\]\s/\\]+\]\]|\[[^\]\s/\\]+\]|\([^)\s/\\]+\)(?=[/\\])|\(\.{1,3}\))+\.(?:test|spec|stories)\.[cm]?[jt]sx?:\d+(?::\d+)?/;
const SETUP_FAILURE = /^\s*(?:Error:\s*)?(?:TypeError|ReferenceError|SyntaxError|Cannot read properties|setup (?:failed|crashed)|module not found|failed to (?:load|import))\b/i;
const QUERY_ASSERTION = /queryBy(?:Role|Text|LabelText|TestId|PlaceholderText|DisplayValue|AltText|Title)\b/;
const COUNT_ONE = /(?:toHaveCount|toHaveLength)\(\s*1\s*\)/;
const LAYOUT_SURFACE = /\b(?:card|metric|summary)\b/i;
// A busy or loading count is state, not card layout (PC-2, accepted 2026-11-09).
const BUSY_STATE = /aria-busy|\bbusy\b|\bloading\b/i;
// A negated busy or loading predicate selects ordinary elements, so it keeps the layout check: an option
// (`busy: false`), an attribute (`aria-busy="false"`, `:not([aria-busy])`), a negated property
// (`!card.loading`, `!isBusy`) or a comparison (`card.loading === false`, `card.busy !== true`).
const NOT_BUSY = new RegExp([
  String.raw`\bbusy\s*:\s*false\b`,
  String.raw`aria-busy\s*=\s*["']?false["']?`,
  String.raw`:not\(\s*\[\s*aria-busy(?:\s*=\s*["']?true["']?)?\s*\]\s*\)`,
  String.raw`!\s*(?:[A-Za-z_$][\w$]*\??\.)*(?:is)?(?:busy|loading)\b`,
  String.raw`(?:[A-Za-z_$][\w$]*\??\.)*(?:is)?(?:busy|loading)\s*(?:===?\s*false|!==?\s*true)\b`,
].join("|"), "i");
// Any other negation in a busy-state count (`:not(...)`, `hasNot`, `hasNotText`, an inequality or a
// comparison with false) also keeps the layout check.
const BUSY_NEGATION = /:not\(|\bhasNot(?:Text)?\b|!==?|===?\s*["'`]?false\b/i;
const PROOF_CLASSES = new Set(["responsive", "absence", "layout", "value"]);
const SHA = /^[a-f0-9]{40}$/;

function addedLines(file) {
  if (Array.isArray(file?.added)) return file.added;
  return Array.isArray(file?.hunks) ? file.hunks.flatMap((hunk) => hunk.added ?? []) : [];
}

function matchingBrace(source, open) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return index;
  }
  return source.length - 1;
}

function matchingParenthesis(source, open) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return index;
  }
  return -1;
}

function responsiveStoryCandidates(file, source, changedLines, lineOf) {
  if (!STORY_FILE.test(file.path)) return [];
  const candidates = [];
  const exported = /\bexport\s+const\s+([A-Z][\w$]*)[^=]*=\s*\{/g;
  for (const match of source.matchAll(exported)) {
    const name = match[1];
    if (!RESPONSIVE_NAME.test(name)) continue;
    const open = source.indexOf("{", match.index);
    const close = matchingBrace(source, open);
    const block = source.slice(open, close + 1);
    if (!/\bplay\s*:/.test(block)) continue;
    const start = lineOf(match.index);
    const end = lineOf(close);
    if (!changedLines.some((line) => line.line >= start && line.line <= end)) continue;
    candidates.push(candidate("responsive", file.path, start, name,
      `responsive story ${name} has a changed play`));
  }
  return candidates;
}

function responsiveTestCandidates(file, source, changedLines, lineOf) {
  if (STORY_FILE.test(file.path) || !isTestFile(file.path)) return [];
  const ranges = responsiveTestRanges(file.path, source) ?? [];
  if (ranges.length === 0) return [];
  const assertions = ranges.flatMap((range) => {
    const line = lineOf(range.start);
    const endLine = lineOf(range.end);
    if (!changedLines.some((entry) => entry.line >= line && entry.line <= endLine)) return [];
    return [{ ...range, line, endLine, column: range.start - source.lastIndexOf("\n", range.start),
      text: source.slice(range.start, range.end).replace(/\s+/g, " ") }];
  });
  const perLineCount = new Map();
  for (const assertion of assertions) perLineCount.set(assertion.line, (perLineCount.get(assertion.line) ?? 0) + 1);
  const perLineOrdinal = new Map();
  return assertions.map((assertion) => {
    const ordinal = (perLineOrdinal.get(assertion.line) ?? 0) + 1;
    perLineOrdinal.set(assertion.line, ordinal);
    return { ...candidate("responsive", file.path, assertion.line, assertion.caseName,
      "changed assertion is in a responsive viewport test file", assertion.text,
      perLineCount.get(assertion.line) > 1 ? `:${ordinal}` : "",
      `${file.path}:${assertion.line}:${assertion.column}`), viewportSetup: assertion.setupText };
  });
}

function codeOnly(source) {
  const chars = source.split("");
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const parenthesisControls = [];
  let regexAfterControl = false;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    if (lineComment) { if (char === "\n") lineComment = false; else chars[index] = " "; continue; }
    if (blockComment) {
      if (char === "*" && chars[index + 1] === "/") { chars[index] = " "; chars[++index] = " "; blockComment = false; }
      else if (char !== "\n") chars[index] = " ";
      continue;
    }
    if (quote) {
      if (char !== "\n") chars[index] = " ";
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && chars[index + 1] === "/") { chars[index] = " "; chars[++index] = " "; lineComment = true; continue; }
    if (char === "/" && chars[index + 1] === "*") { chars[index] = " "; chars[++index] = " "; blockComment = true; continue; }
    if (char === "/") {
      const end = regexLiteralEnd(source, index, regexAfterControl);
      if (end >= 0) {
        for (; index <= end; index += 1) if (chars[index] !== "\n") chars[index] = " ";
        index -= 1;
        regexAfterControl = false;
        continue;
      }
    }
    if (char === "(") {
      const keyword = source.slice(0, index).match(/([A-Za-z_$][\w$]*)\s*$/)?.[1];
      parenthesisControls.push(["if", "while", "for", "with", "switch", "catch"].includes(keyword ?? ""));
      regexAfterControl = false;
    } else if (char === ")") {
      regexAfterControl = parenthesisControls.pop() === true;
    } else if (!/\s/.test(char)) regexAfterControl = false;
    if (char === '"' || char === "'" || char === "`") { chars[index] = " "; quote = char; }
  }
  return chars.join("");
}

function regexLiteralEnd(source, start, forced = false) {
  let previous = start - 1;
  while (previous >= 0 && /\s/.test(source[previous])) previous -= 1;
  const prefix = source.slice(0, start).match(/([A-Za-z_$][\w$]*)\s*$/)?.[1];
  if (!forced && previous >= 0 && !/[([{:;,=!?&|+\-*%^~<>]/.test(source[previous])
    && !["return", "throw", "case", "yield", "await", "void", "typeof", "delete", "new",
      "in", "instanceof", "of", "else", "do", "default", "extends"].includes(prefix ?? "")) return -1;
  let escaped = false;
  let characterClass = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\n") return -1;
    if (escaped) { escaped = false; continue; }
    if (char === "\\") { escaped = true; continue; }
    if (char === "[") { characterClass = true; continue; }
    if (char === "]") { characterClass = false; continue; }
    if (char === "/" && !characterClass) {
      while (/[A-Za-z]/.test(source[index + 1] ?? "")) index += 1;
      return index;
    }
  }
  return -1;
}

function nearby(sourceLines, line, radius = 12) {
  return sourceLines.slice(Math.max(0, line - radius - 1), line + radius).join("\n");
}

/** Locate changed expect/expect.soft calls and their matcher chains without trusting strings or comments. */
function assertionCalls(source, changedLines, lineOf) {
  const code = codeOnly(source);
  const calls = [];
  for (const match of code.matchAll(/\bexpect(?:\s*\.\s*soft)?(?:\s*<[^>\n]+>)?\s*\(/g)) {
    const open = code.indexOf("(", match.index);
    const close = matchingParenthesis(code, open);
    if (close < 0) continue;
    let end = close;
    let cursor = close + 1;
    while (cursor < code.length) {
      while (/\s/.test(code[cursor] ?? "")) cursor += 1;
      if (code[cursor] !== ".") break;
      cursor += 1;
      while (/\s/.test(code[cursor] ?? "")) cursor += 1;
      const method = /^[A-Za-z_$][\w$]*/.exec(code.slice(cursor))?.[0];
      if (!method) break;
      cursor += method.length;
      end = cursor;
      while (/\s/.test(code[cursor] ?? "")) cursor += 1;
      if (code[cursor] === "(") {
        const methodClose = matchingParenthesis(code, cursor);
        if (methodClose < 0) break;
        end = methodClose;
        cursor = methodClose + 1;
      }
    }
    const line = lineOf(match.index);
    const endLine = lineOf(end);
    if (!changedLines.some((entry) => entry.line >= line && entry.line <= endLine)) continue;
    calls.push({ line, endLine, column: match.index - source.lastIndexOf("\n", match.index), start: match.index, end: end + 1,
      text: source.slice(match.index, end + 1).replace(/\s+/g, " ") });
  }
  return calls;
}

/** Discover complete expect assertions, including positive ones that must not fall through as absence candidates. */
function parsedAssertions(source, changedLines, lineOf = lineIndex(source)) {
  const code = codeOnly(source);
  const matches = [];
  for (const match of code.matchAll(/\bexpect(?:\s*\.\s*soft)?\s*\(/g)) {
    const open = code.indexOf("(", match.index);
    const close = matchingParenthesis(code, open);
    if (close < 0) continue;
    const matcher = ABSENCE_MATCHER.exec(code.slice(close + 1));
    if (!matcher) continue;
    const matcherOpen = close + 1 + matcher[0].length - 1;
    const matcherClose = matchingParenthesis(code, matcherOpen);
    if (matcherClose < 0) continue;
    const negative = Boolean(matcher[1]);
    const method = matcher[2];
    const argument = source.slice(matcherOpen + 1, matcherClose).trim();
    const absence = method === "toHaveCount" ? !negative && argument === "0"
      : ["toBeNull", "toBeHidden"].includes(method) ? !negative : negative;
    const line = lineOf(match.index);
    const endLine = lineOf(matcherClose);
    if (!changedLines.some((entry) => entry.line >= line && entry.line <= endLine)) continue;
    const column = match.index - source.lastIndexOf("\n", match.index);
    matches.push({ line, column, endLine, method, absence, argument, expectArgument: source.slice(open + 1, close).trim(), start: match.index, end: matcherClose + 1, argumentStart: open + 1, argumentEnd: close,
      text: source.slice(match.index, matcherClose + 1).replace(/\s+/g, " ") });
  }
  return matches;
}

function absenceAssertions(source, changedLines) {
  return parsedAssertions(source, changedLines).filter((match) => match.absence);
}

/** Read the same runtime titles and case spans used by mutation receipts. */
function nearestCase(spans, line) {
  return spans.findLast(span => span.start <= line && line <= span.end)?.name ?? `line ${line}`;
}

/** One proof to give. `caseFilter` is what `-t` or `--grep` takes when the runner fills in the title's placeholders. */
function candidate(kind, path, line, caseName, claim, assertionLine, suffix = "", assertionLocation) {
  const filter = caseFilter(caseName);
  return { id: `${kind}:${path}:${line}${suffix}`, kind, path, line, case: caseName, ...(filter ? { caseFilter: filter } : {}), claim,
    ...(assertionLine === undefined ? {} : { assertionLine }),
    ...(assertionLocation === undefined ? {} : { assertionLocation }) };
}

const TEST_STAND_IN_PATH = /(?:^|\/)test\/e2e\/helpers\//;

/** Whether an absence assertion reads a helper whose test-only implementation is itself the null stand-in. */
function testHelperImplementation(filePath, source, assertion, read) {
  if (!/(?:^|\/)test\/e2e\//.test(filePath)) return false;
  const called = /^(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(assertion.expectArgument)?.[1];
  if (!called) return false;
  const binding = moduleNamedImport(filePath, source, called);
  const specifier = binding?.specifier;
  const imported = binding?.imported ?? called;
  if (!specifier?.startsWith(".")) {
    const shadowed = /\bimport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
    return [...source.matchAll(shadowed)].some(([, names, target]) =>
      target.startsWith("./helpers/") && names.split(",").some(name => name.trim() === called)) ? { standIn: false } : null;
  }
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), specifier));
  const helperPath = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]
    .find((candidatePath) => TEST_STAND_IN_PATH.test(candidatePath) && typeof read(candidatePath) === "string");
  if (!helperPath) return null;
  return { standIn: moduleExportReturnsOnlyNull(helperPath, read(helperPath), imported) === true };
}

/** Candidates in changed test/story code that need failing-mutation proof. */
export function testIntegrityCandidates(files, read) {
  const found = [];
  for (const file of files.filter((entry) => entry.status !== "D" && (isTestFile(entry.path) || STORY_FILE.test(entry.path)))) {
    const source = read(file.path) ?? "";
    const sourceLines = source.split("\n");
    const spans = caseSpans(file.path, source) ?? [];
    const changedLines = addedLines(file);
    const lineOf = lineIndex(source);
    found.push(...responsiveStoryCandidates(file, source, changedLines, lineOf));
    found.push(...responsiveTestCandidates(file, source, changedLines, lineOf));
    const parsedMatches = parsedAssertions(source, changedLines, lineOf);
    const allAbsenceMatches = parsedMatches.filter((match) => match.absence);
    const helpers = new Map(allAbsenceMatches.map(match => [match, testHelperImplementation(file.path, source, match, read)]));
    const classification = assertedRenderedValues(file.path, source, read);
    const rendered = match => classification?.rendered.get(match.start) ?? false;
    const proofMatches = parsedMatches.filter(match => match.absence ? !helpers.get(match)?.standIn
      : match.method === "toBeNull" && isTestFile(file.path) && !rendered(match));
    const perLineCount = new Map();
    for (const match of proofMatches) perLineCount.set(match.line, (perLineCount.get(match.line) ?? 0) + 1);
    const perLineOrdinal = new Map();
    for (const match of proofMatches) {
      const ordinal = (perLineOrdinal.get(match.line) ?? 0) + 1;
      perLineOrdinal.set(match.line, ordinal);
      const isUi = rendered(match)
        || helpers.get(match) || ["toHaveCount", "toBeHidden", "toBeInTheDocument", "toBeAttached"].includes(match.method) || /\(\s*(?:screen|page|canvas|document|container)\s*\)$/.test(codeOnly(match.expectArgument));
      const value = !match.absence || !isUi;
      const claim = !match.absence ? "changed assertion claims a value is present"
        : value ? "changed assertion claims a value is absent" : "changed assertion claims an element is absent";
      found.push(candidate(value ? "value" : "absence", file.path, match.line, nearestCase(spans, match.line),
        claim, match.text,
        perLineCount.get(match.line) > 1 ? `:${ordinal}` : "",
        `${file.path}:${match.line}:${match.column}`));
    }
    for (const entry of changedLines) {
      const context = nearby(sourceLines, entry.line, 4);
      const executableEntry = codeOnly(entry.text);
      const executableContext = codeOnly(context);
      const caseName = nearestCase(spans, entry.line);
      const inParsedAssertion = allAbsenceMatches.some((match) => entry.line >= match.line && entry.line <= match.endLine)
        || onlyPositiveAssertionText(source, entry.line, parsedMatches);
      if (!inParsedAssertion && (ABSENCE_ASSERTION.test(executableEntry)
        || (QUERY_ASSERTION.test(executableEntry) && (/\bexpect\b.*\.toBeFalsy\s*\(/.test(executableEntry) || /not\.toBeNull/.test(executableContext))))) {
        found.push(candidate("absence", file.path, entry.line, caseName,
          "changed assertion claims an element is absent", entry.text.trim(), "",
          `${file.path}:${entry.line}:${entry.text.search(/\S/) + 1}`));
      }
      if (!classification && COUNT_ONE.test(entry.text) && !busyStateCount(countAssertionText(entry.text))
        && LAYOUT_SURFACE.test(`${file.path}\n${nearby(sourceLines, entry.line, 16)}`)) {
        found.push(candidate("layout", file.path, entry.line, caseName, "card, metric, or summary coverage asserts only one element"));
      }
    }
    for (const count of classification?.counts ?? []) {
      const line = lineOf(count.matcher);
      const start = lineOf(count.start);
      const end = lineOf(count.end - 1);
      if (!changedLines.some(entry => entry.line >= start && entry.line <= end) || busyStateCount(count.text)
        || !LAYOUT_SURFACE.test(`${file.path}\n${nearby(sourceLines, line, 16)}`)) continue;
      const value = !count.rendered && !count.locatorCount;
      found.push(candidate(value ? "value" : "layout", file.path, line, nearestCase(spans, line),
        value ? "changed assertion claims one value" : "card, metric, or summary coverage asserts only one element"));
    }
  }
  return [...new Map(found.map((entry) => [entry.id, entry])).values()];
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function safeProofPath(value) {
  return typeof value === "string" && value.length > 0 && !path.isAbsolute(value)
    && !/[\\\x00-\x1f]/.test(value) && value.split("/").every(part => part && ![".", "..", ".git"].includes(part));
}

/** Read a proof source only when its repo-relative path resolves to a bounded regular file in the worktree. */
export function proofSourceAt(worktree, file) {
  if (!safeProofPath(file)) return null;
  try {
    const root = realpathSync(worktree);
    const target = path.join(root, file);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    const resolved = realpathSync(target);
    if (!resolved.startsWith(`${root}${path.sep}`)) return null;
    return readFileSync(resolved, "utf8");
  } catch { return null; }
}

/** Bind whole repo paths and paths relative to a declared workspace or another proven package root. */
function diagnosticPathMatches(actual, expected, readSource) {
  const normalized = actual.replaceAll("\\", "/").replace(/^file:\/\//, "").replace(/^\.\//, "");
  if (normalized === expected || normalized.endsWith(`/${expected}`)) return { bound: true };
  if (!normalized || !expected.endsWith(`/${normalized}`)) return { bound: false };
  const root = expected.slice(0, expected.length - normalized.length);
  const directory = root.slice(0, -1);
  try {
    const workspace = readSource?.("pnpm-workspace.yaml");
    const patterns = workspace ? workspacePackages(workspace) ?? [] : [];
    const matches = pattern => path.matchesGlob(directory, pattern.replace(/^!?\.\//, "").replace(/^!|\/$/g, ""));
    if (patterns.some(pattern => !pattern.startsWith("!") && matches(pattern))
      && !patterns.some(pattern => pattern.startsWith("!") && matches(pattern))) return { bound: true };
  } catch { /* A manifest at the precise frame root can still bind. */ }
  if (typeof readSource?.(`${root}package.json`) === "string") return { bound: true };
  return { bound: false, unlistedRoot: root };
}

function stripAnsi(value) {
  return value.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Vitest prints the matcher or multiline closing line; the source excerpt must still name the candidate assertion. */
function runnerAssertionAt(failure, actualLine, actualColumn, expectedPath, expectedLine, expectedColumn, assertionLine, source) {
  const vitest = /\bFAIL\s+.+\.(?:test|spec|stories)\.[cm]?[jt]sx?/m.test(failure)
    && /^\s*❯\s+.+\.(?:test|spec|stories)\.[cm]?[jt]sx?:\d+:\d+/m.test(failure);
  const playwright = /^\s*\d+\)\s+\[[^\]]+\]\s+›\s+.+\.spec\.[cm]?[jt]sx?/m.test(failure)
    && /^[ \t]*>[ \t]*\d+[ \t]*\|/m.test(failure);
  if (!vitest && !playwright) return false;
  // Horizontal whitespace only: `\s` would cross a blank frame line's newline and read the next line as its text.
  const snippets = [...failure.matchAll(/^[ \t]*>?[ \t]*(\d+)[ \t]*\|[ \t]?(.*)$/gm)];
  const at = snippets.find((match) => Number(match[1]) === actualLine)?.[2]?.trim();
  if (!at) return false;
  const snippet = at.replace(/…$/, "").trim().replace(/;$/, "");
  if (source) {
    const lineOf = lineIndex(source);
    const responsive = (responsiveTestRanges(expectedPath, source) ?? []).map((range) => ({
      line: lineOf(range.start), endLine: lineOf(range.end),
      column: range.start - source.lastIndexOf("\n", range.start), start: range.start, end: range.end,
      text: source.slice(range.start, range.end).replace(/\s+/g, " "),
    }));
    const candidate = [...assertionCalls(source, [{ line: expectedLine }], lineOf), ...responsive].find((match) =>
      match.line === expectedLine && match.column === expectedColumn && match.text === assertionLine);
    const lines = source.split("\n");
    const sourceLine = lines[actualLine - 1];
    const sameLineFallback = actualLine === expectedLine
      && lines[expectedLine - 1]?.slice(expectedColumn - 1).replace(/\s+/g, " ").includes(assertionLine);
    if ((!candidate && !sameLineFallback) || candidate && actualLine > candidate.endLine
      || !sourceLine?.trim().startsWith(snippet) || actualColumn > sourceLine.length + 1
      || nestedAssertionFrame(source, expectedPath, expectedLine, expectedColumn, actualLine, actualColumn)
      || candidate && actualLine === candidate.endLine && actualLine !== expectedLine
        && sourceOffset(source, actualLine, actualColumn) >= candidate.end) return false;
  } else if (!assertionLine.includes(snippet) && !snippets.map((match) => match[2]).join(" ").replace(/\s+/g, " ").includes(assertionLine)) return false;
  if (actualLine < expectedLine) return false;
  if (actualLine === expectedLine) return actualColumn >= expectedColumn
    && actualColumn <= expectedColumn + assertionLine.length;
  return true;
}

/** Storybook's instrumenter can map a matcher to the story object or helper call; a verified adjacent mutation restores identity. */
function instrumentedStoryAssertion(failure, proof, source, receipt) {
  // The edit is positioned against this story's source, so it must mutate this story file.
  if (!STORY_FILE.test(proof.path) || !source || !receipt.mutationEditVerified || receipt.target !== proof.path) return false;
  // Storybook's proxy stack has no assertion coordinate. A role query can
  // target several scopes with the same role, so its proxy trace alone cannot
  // establish which query executed. Require the runner's source coordinate.
  if (/\bqueryByRole\s*\(/.test(proof.assertionLine)) return false;
  const edit = receipt.mutationEdit;
  const editStart = source.indexOf(edit.old);
  let commonPrefix = 0;
  while (commonPrefix < edit.old.length && commonPrefix < edit.new.length
    && edit.old[commonPrefix] === edit.new[commonPrefix]) commonPrefix += 1;
  const location = /:(\d+):(\d+)$/.exec(proof.assertionLocation);
  if (!location) return false;
  const assertionStart = source.split("\n").slice(0, Number(location[1]) - 1).join("\n").length
    + (Number(location[1]) > 1 ? 1 : 0) + Number(location[2]) - 1;
  if (editStart < 0 || editStart + commonPrefix >= assertionStart) return false;
  // A failure before this assertion can have the same proxy matcher and even
  // the same queried text. An inserted mutation must execute after every
  // preceding same-matcher assertion in the enclosing play/helper block.
  const matcher = [...proof.assertionLine.matchAll(/\.([A-Za-z][A-Za-z0-9]*)\s*\(/g)].at(-1)?.[1];
  const insertion = editStart + commonPrefix;
  const precedingMatcher = matcher && [...source.slice(0, assertionStart).matchAll(new RegExp(`\\.${matcher}\\s*\\(`, "g"))]
    .at(-1);
  if (precedingMatcher && insertion <= precedingMatcher.index) return false;
  const queriedText = /\bqueryByText\(\s*([^)]+)\)/.exec(proof.assertionLine)?.[1]?.trim();
  const directValue = /^expect\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(proof.assertionLine)?.[1];
  if (queriedText && !edit.new.includes(queriedText) || directValue && !edit.new.includes(directValue)) return false;
  // Any other same-matcher assertion that runs after the mutation in this block, or after a call to
  // this candidate's helper, could be the one that failed; the instrumenter cannot tell them apart.
  const ambiguity = matcher && {
    query: assertionKey(/^expect\(\s*([^]*?)\)\s*\.(?:\s*not\s*\.)?\s*[A-Za-z]+\s*\([^)]*\)\s*;?$/.exec(proof.assertionLine)?.[1] ?? "", source),
    variable: directValue,
    inserted: edit.new.slice(commonPrefix, edit.new.length - commonSuffixLength(edit.old, edit.new, commonPrefix)),
  };
  const region = `${source.slice(insertion, assertionStart)}\n${source.slice(assertionStart + proof.assertionLine.length, blockEndAt(source, assertionStart))}`;
  if (matcher && laterAssertionCouldFail(source, region, matcher, ambiguity)) return false;
  const directMatcher = matcher && new RegExp(`^\\s*❯\\s+${matcher}\\s+[^\\n]+\\.stories\\.[cm]?[jt]sx?:\\d+:\\d+`, "m").test(failure);
  const instrumentedMatcher = matcher && new RegExp(`^\\s*❯\\s+Proxy\\.${matcher}\\s+node_modules/`, "m").test(failure);
  if ((!directMatcher && !instrumentedMatcher)
    || !/^\s*FAIL\s+[^\n]+\.stories\.[cm]?[jt]sx?\s+>\s+\S/m.test(failure)
    || !/Failed Tests\s+[1-9]\d*\b/.test(failure)) return false;
  const line = Number(proof.assertionLocation.match(/:(\d+):\d+$/)?.[1]);
  if (!Number.isInteger(line)) return false;
  // A direct frame on another assertion's line means that assertion failed, not this candidate.
  // With a Proxy instrumenter frame, the direct frame is the instrumenter's source map, which can
  // land on an unrelated multiline assertion (the real runs seen so far all framed one line), so only
  // a runner-owned frame is checked against other assertions' spans.
  const frameLine = Number(new RegExp(`^\\s*❯\\s+${matcher}\\s+[^\\n]+\\.stories\\.[cm]?[jt]sx?:(\\d+):\\d+`, "m").exec(failure)?.[1]);
  const runnerFrame = !new RegExp(`^\\s*❯\\s+Proxy\\.${matcher}\\s`, "m").test(failure);
  if (Number.isInteger(frameLine) && frameLine !== line && (/\bexpect\s*\(/.test(source.split("\n")[frameLine - 1] ?? "")
    || runnerFrame && parsedAssertions(source, [{ line: frameLine }]).some((other) => other.line !== line))) return false;
  let story = null;
  let helper = null;
  const lineOf = lineIndex(source);
  for (const declaration of source.matchAll(NAMED_DECLARATION)) {
    if (lineOf(declaration.index) > line) break;
    story = declaration[1] ?? null;
    helper = declaration[2] ?? declaration[3] ?? null;
  }
  if (!story && helper) {
    // A helper candidate runs inside its calling stories: each must name the run, and nothing a
    // caller asserts after the call may share the ambiguity.
    const callers = helperCallerStories(source, helper);
    if (callers.some(({ after }) => matcher && laterAssertionCouldFail(source, after, matcher, ambiguity))) return false;
    return callers.some(({ name }) => storyHeader(name).test(failure));
  }
  // The header names exactly this story, never a sibling whose name it prefixes.
  return Boolean(story) && storyHeader(story).test(failure);
}

/** Derive the reporter identity from the case's enclosing literal suites at the assertion. */
function reporterCaseNames(proof, source) {
  if (!source || STORY_FILE.test(proof.path)) return null;
  const [, line, column] = /:(\d+):(\d+)$/.exec(proof.assertionLocation ?? "") ?? [];
  if (!line || !column) return null;
  const at = sourceOffset(source, Number(line), Number(column));
  const code = codeOnly(source);
  const suites = [...source.matchAll(/\b(?:describe|suite)(?:\.(?:only|skip|concurrent|sequential))?\s*\(\s*(["'`])([^\r\n]*?)\1\s*,/g)]
    .filter(match => match.index < at && /^(?:describe|suite)\b/.test(code.slice(match.index)))
    .filter(match => matchingParenthesis(source, source.indexOf("(", match.index)) > at)
    .map(match => match[2]);
  const parts = [...suites, proof.case];
  return { text: parts.join(" > "), json: parts.join(" "), title: proof.case,
    siblings: (caseSpans(proof.path, source) ?? []).map(({ name }) => name) };
}

/** The first runner error must be the assertion itself. */
function primaryRunnerAssertion(failure) {
  const first = /^[ \t]*(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error):[^\r\n]*/m.exec(failure);
  return first && /^(?:AssertionError:|Error:[ \t]*expect\s*\()/.test(first[0].trim()) ? first.index : -1;
}

/** Bind the runner's failure frame to the proof, retaining both paths for a reported mismatch. */
function framedAssertionFailure(failure, proof, source, receipt, readSource) {
  if (!text(failure) || SETUP_FAILURE.test(failure) || !ASSERTION_FAILURE.test(failure)) return { bound: false };
  const firstError = primaryRunnerAssertion(failure);
  if (firstError < 0) return { bound: false };
  const runner = /\bFAIL\s+.+\.(?:test|spec|stories)\.[cm]?[jt]sx?/m.test(failure)
    || /^\s*\d+\)\s+\[[^\]]+\]\s+›\s+.+\.spec\.[cm]?[jt]sx?/m.test(failure);
  const firstLocation = DIAGNOSTIC_LOCATION.exec(failure.slice(firstError))?.[0]?.match(/^(.*?):(\d+)(?::(\d+))?$/);
  const expected = proof.assertionLocation?.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!firstLocation || !expected) return { bound: false };
  const [, actualPath, actualLine, actualColumn] = firstLocation;
  const [, expectedPath, expectedLine, expectedColumn] = expected;
  const pathMatch = diagnosticPathMatches(actualPath, expectedPath, readSource);
  if (!pathMatch.bound) return { ...pathMatch, actualPath, expectedPath };
  // Only the runner's own failure frame binds the assertion; authored text that
  // merely names the coordinate is not proof.
  return { bound: runner && (runnerAssertionAt(failure, Number(actualLine), Number(actualColumn), expectedPath, Number(expectedLine), Number(expectedColumn), proof.assertionLine, source)
    || instrumentedStoryAssertion(failure, proof, source, receipt)) };
}

/** Bind exact Vitest case evidence, retaining the existing assertion-frame path for plain runner output. */
function exactAssertionFailure(proof, source, receipt, readSource) {
  const report = vitestEvidence(proof?.mutationRun?.assertionFailure ?? "");
  const identity = reporterCaseNames(proof, source);
  const expectedName = identity?.[report.json ? "json" : "text"];
  const matching = expectedName ? report.cases.filter(row => reportedAs(expectedName, row.name, identity)
    && diagnosticPathMatches(row.file, proof.path, readSource).bound) : [];
  // One failing row proves a parameterized case; a title without placeholders must be reported once.
  const failing = matching.filter(row => row.status === "failed");
  const targets = caseFilter(expectedName ?? "") && failing.length ? failing.slice(0, 1) : matching;
  if (report.json) {
    if (targets.length === 1 && targets[0].status === "failed") return { bound: true };
    return { bound: false, reason: targets.some(row => row.status === "passed")
      ? "the named Vitest case passed" : "the Vitest JSON does not identify one failed case with the target file and full name" };
  }
  if (!report.wrapped) {
    const frame = framedAssertionFailure(report.text, proof, source, receipt, readSource);
    if (frame.bound || frame.actualPath) return frame;
  }
  if (targets.length === 1) {
    const { detail } = targets[0];
    const frame = framedAssertionFailure(`FAIL ${targets[0].file} > ${targets[0].name}\n${detail}`, proof, source, receipt, readSource);
    if (frame.bound || frame.actualPath) return frame;
    // With no excerpt, the runner's exact failed case and assertion error carry the identity.
    if (!/^[ \t]*>?[ \t]*\d+[ \t]*\|/m.test(detail)
      && primaryRunnerAssertion(detail) >= 0) return { bound: true };
  }
  return { bound: false, ...(report.wrapped ? { reason: report.cases.length
    ? "Dagger output does not prove the named Vitest assertion" : "Dagger output contains no Vitest case failure" }
    : report.cases.length && !targets.length && identity ? { reason: "Vitest output does not show a failure for the target file and full name" } : {}) };
}

/** Resolve a private immutable runner receipt; a summary alone cannot prove a Storybook mutation ran. */
function rawProofReceipt(proof, receiptDir, readSource) {
  const required = proof?.class === "absence" || (["responsive", "value"].includes(proof?.class) && text(proof?.assertionLocation));
  if (!proof?.rawReceipt && !required) return { output: null, problems: [] };
  const label = `testIntegrityProofs ${proof?.candidate ?? "entry"}`;
  if (typeof proof?.rawReceipt !== "string" || !/^[A-Za-z0-9_.-]+\.json$/.test(proof.rawReceipt)
    || !/^[a-f0-9]{64}$/.test(proof.rawReceiptSha256 ?? "") || !receiptDir) {
    return { output: null, problems: [`${label} needs a private raw runner receipt and SHA-256`] };
  }
  try {
    const identity = reporterCaseNames(proof, readSource?.(proof.path)) ?? undefined;
    const file = path.join(receiptDir, proof.rawReceipt);
    if (!lstatSync(file).isFile()) throw new Error("receipt is not a regular file");
    const bytes = readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== proof.rawReceiptSha256) throw new Error("receipt hash differs");
    const receipt = JSON.parse(bytes.toString("utf8"));
    const headMatches = Array.isArray(receipt.head) ? receipt.head.includes(proof.commit) : receipt.head === proof.commit;
    if (receipt.candidate !== proof.candidate || receipt.command !== proof.command || !headMatches
      || receipt.mutationExit !== proof.mutationRun?.exitCode || receipt.mutationExit <= 0
      || receipt.restoredExit !== 0 || typeof receipt.mutationOutput !== "string"
      || typeof receipt.restoredOutput !== "string"
      || (!/\b(?:Test Files?\s+\d+\s+passed|\d+\s+passed)\b/i.test(stripAnsi(receipt.restoredOutput))
        && !vitestEvidence(receipt.restoredOutput).cases.some(row => row.status === "passed"
          && reportedAs(identity?.json ?? "", row.name, identity)
          && diagnosticPathMatches(row.file, proof.path, readSource).bound))
      || !/^[a-f0-9]{64}$/.test(receipt.beforeSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(receipt.mutatedSha256 ?? "")
      || receipt.beforeSha256 === receipt.mutatedSha256
      || createHash("sha256").update(receipt.restoredOutput).digest("hex") !== proof.restoredOutputSha256) {
      throw new Error("receipt candidate, source, command, mutation or restored pass differs");
    }
    let mutationEditVerified = false;
    if (readSource) {
      const targetSource = safeProofPath(receipt.target) ? readSource(receipt.target) : null;
      if (typeof targetSource !== "string"
        || createHash("sha256").update(targetSource).digest("hex") !== receipt.beforeSha256) {
        throw new Error("receipt before hash does not match the tested source");
      }
      const edit = receipt.mutationEdit;
      if (!edit || typeof edit.old !== "string" || !edit.old
        || typeof edit.new !== "string" || edit.new === edit.old || targetSource.split(edit.old).length !== 2
        || ((STORY_FILE.test(proof.path) || receipt.target === proof.path)
          && (edit.old.match(/\n/g) ?? []).length !== (edit.new.match(/\n/g) ?? []).length)) {
        throw new Error("absence receipt needs verifiable mutation bytes via one edit and restored source bytes");
      }
      if (executableSource(edit.old) === executableSource(edit.new)) {
        throw new Error("absence receipt mutation must change executable source, not only comments or whitespace");
      }
      if (edit) {
        // A literal edit: String#replace would expand $&, $', $` and $$ in the mutation text.
        const changed = targetSource.split(edit.old).join(edit.new);
        const candidateLine = Number(proof.assertionLocation?.match(/:(\d+):\d+$/)?.[1]);
        const editLine = targetSource.slice(0, targetSource.indexOf(edit.old)).split("\n").length;
        const column = Number(proof.assertionLocation?.match(/:(\d+)$/)?.[1]);
        const assertionOffset = changed.split("\n").slice(0, candidateLine - 1).join("\n").length
          + (candidateLine > 1 ? 1 : 0) + column - 1;
        const stillAsserted = receipt.target !== proof.path || changed.slice(assertionOffset)
          .replace(/\s+/g, " ").startsWith(proof.assertionLine);
        if (createHash("sha256").update(changed).digest("hex") !== receipt.mutatedSha256
          || STORY_FILE.test(proof.path) && Math.abs(editLine - candidateLine) > 4 || !stillAsserted) {
          throw new Error("receipt mutation bytes do not bind the unchanged primary assertion and source");
        }
        mutationEditVerified = true;
      }
    }
    const outputHash = createHash("sha256").update(receipt.mutationOutput).digest("hex");
    if (proof.mutationRun.assertionFailure !== receipt.mutationOutput
      && !proof.mutationRun.assertionFailure.includes(`raw output SHA-256 ${outputHash}`)) {
      throw new Error("authored failure text is not bound to raw runner output");
    }
    return { output: receipt.mutationOutput, mutationEditVerified, mutationEdit: receipt.mutationEdit, target: receipt.target, problems: [] };
  } catch (error) {
    return { output: null, problems: [`${label} raw runner receipt is invalid: ${error.message}`] };
  }
}

function validAssertionLocation(proof) {
  if (!text(proof?.path) || !text(proof?.candidate) || !text(proof?.assertionLocation)) return false;
  const prefix = `${proof.class}:${proof.path}:`;
  if (!proof.candidate.startsWith(prefix)) return false;
  const identity = /^(\d+)(?::(\d+))?$/.exec(proof.candidate.slice(prefix.length));
  if (!identity) return false;
  const location = `${proof.path}:${identity[1]}`;
  return proof.assertionLocation.startsWith(`${location}:`)
    && /^\d+$/.test(proof.assertionLocation.slice(location.length + 1));
}

function verifiedDesktopWidthMutation(receipt, proof) {
  if (!receipt.mutationEditVerified || receipt.target !== proof.path) return false;
  if (!text(proof.viewportSetup) || receipt.mutationEdit?.old.trim() !== proof.viewportSetup.trim()) return false;
  return viewportWidthMutation(String(receipt.mutationEdit?.old ?? ""), String(receipt.mutationEdit?.new ?? "")) === true;
}

/** Structural problems in the verifier's optional test-integrity proof list. */
export function testIntegrityProofShapeProblems(evidence, receiptDir, readCurrent, readRecorded = (_proof) => readCurrent) {
  if (evidence?.testIntegrityProofs === undefined) return [];
  if (!Array.isArray(evidence.testIntegrityProofs)) return ["testIntegrityProofs must be an array"];
  const problems = [];
  for (const [index, proof] of evidence.testIntegrityProofs.entries()) {
    const label = `testIntegrityProofs entry ${index}`;
    const pathSafe = safeProofPath(proof?.path);
    if (!pathSafe) problems.push(`${label} path must be a repo-relative source file`);
    if (!text(proof?.candidate) || !text(proof?.path) || !text(proof?.case) || !PROOF_CLASSES.has(proof?.class)) {
      problems.push(`${label} needs candidate, path, case and class (responsive, absence, layout, or value)`);
    }
    for (const field of ["mutation", "command", "observedFailure"]) {
      if (!text(proof?.[field])) problems.push(`${label} needs ${field}`);
    }
    if (proof?.restoredPass !== true) problems.push(`${label} must record restoredPass: true`);
    if (!SHA.test(proof?.commit ?? "")) problems.push(`${label} needs the tested 40-character commit SHA`);
    const assertionProof = proof?.class === "absence" || (["responsive", "value"].includes(proof?.class) && text(proof?.assertionLocation));
    if (proof?.class === "responsive" && (proof.viewportSource !== "registered" || !text(proof.desktopWidthMutation))) {
      problems.push(`${label} responsive proof needs viewportSource: "registered" and desktopWidthMutation`);
    }
    if (assertionProof) {
      const readSource = readRecorded(proof);
      const receipt = rawProofReceipt(proof, receiptDir, pathSafe ? readSource : undefined);
      problems.push(...receipt.problems);
      if (!text(proof.assertionLine)) problems.push(`${label} assertion proof needs assertionLine`);
      if (!validAssertionLocation(proof)) {
        problems.push(`${label} assertionLocation must name the candidate path, line and column`);
      }
      if (proof.mutationRun?.command !== proof.command
        || !Number.isInteger(proof.mutationRun?.exitCode)
        || proof.mutationRun.exitCode <= 0
        || !text(proof.mutationRun.assertionFailure)) {
        problems.push(`${label} assertion proof needs a mutation run with the exact command, nonzero exitCode and assertionFailure`);
      }
      const proofSource = pathSafe ? readSource?.(proof.path) : null;
      if (typeof readSource === "function" && (proofSource === null || proofSource === undefined)) {
        // Without the tested source the frame cannot be bound to the assertion (main required an exact match).
        problems.push(`${label} assertion proof source could not be read to bind the assertion`);
      } else if (!receipt.problems.length) {
        const failure = exactAssertionFailure(receipt.output === null ? proof : {
          ...proof, mutationRun: { ...proof.mutationRun, assertionFailure: receipt.output },
        }, proofSource, receipt, readSource);
        if (!failure.bound) {
          const root = failure.unlistedRoot ? `; its failure frame is relative to ${failure.unlistedRoot}, which is neither a declared workspace root nor a package root with a package.json` : "";
          problems.push(failure.actualPath
            ? `${label} primary assertion location: frame path "${failure.actualPath}" does not match expected path "${failure.expectedPath}"${root}`
            : `${label} assertion proof needs the exact assertion failure at the primary assertion location: ${failure.reason ?? "not a setup or runtime error"}`);
        }
      }
      if (proof?.class === "responsive" && !receipt.problems.length && !verifiedDesktopWidthMutation(receipt, proof)) {
        problems.push(`${label} responsive proof needs a verified narrow-to-desktop width mutation in the tested source`);
      }
    }
    if (proof?.class === "absence") {
      if (proof.ownerBoundary === "production") {
        if (!text(proof.mountedSignal)) problems.push(`${label} production absence proof needs mountedSignal`);
        if (!text(proof.presentState)) problems.push(`${label} production absence proof needs presentState`);
      } else if (proof.ownerBoundary !== "test-stand-in") {
        problems.push(`${label} absence proof needs ownerBoundary: "production" or truthful "test-stand-in"`);
      }
    }
    if (proof?.class === "layout" && (!text(proof.baseline) || !text(proof.layoutAssertion))) {
      problems.push(`${label} layout proof needs baseline and layoutAssertion`);
    }
  }
  return problems;
}

/** Missing, stale, or mismatched proof for candidates recomputed from the final diff. */
/** A raw value proof survives only when both revisions resolve identical, unchanged dependency closures. */
export function valueProofStillHolds(worktree, before, after, test, target) {
  if (![before, after].every(sha => SHA.test(sha ?? "")) || !safeProofPath(test) || !safeProofPath(target)) return false;
  const git = args => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const dependencies = revision => {
    const files = new Set(readGitInventory(worktree, ["ls-tree", "-rz", "--name-only", revision]).split("\0"));
    return createImportClosure(files, names => new Map(names.map(name =>
      [name, git(["show", `${revision}:${name}`])])), undefined, { strictLocal: true })([test, target]);
  };
  try {
    const old = dependencies(before), current = dependencies(after);
    if (!old.has(test) || !old.has(target) || old.size !== current.size || [...old].some(file => !current.has(file))) return false;
    return !git(["diff", "--no-renames", "--name-only", "-z", before, after]).split("\0").some(file => old.has(file));
  } catch { return false; }
}

export function testIntegrityProblems(evidence, files, read, commit, receiptDir, readCandidates = read, worktree) {
  const candidates = testIntegrityCandidates(files, readCandidates);
  if (candidates.length === 0) return [];
  // Verify the raw runner output against the bytes that actually ran. Check
  // the current dependency closure separately, so a stale receipt stays
  // distinguishable from one whose evidence was invalid when recorded.
  const readRecorded = proof => worktree && proof?.class === "value" &&
    SHA.test(proof.commit ?? "") && proof.commit !== commit ? file => {
      if (!safeProofPath(file)) return null;
      try {
        return execFileSync("git", ["-C", worktree, "show", `${proof.commit}:${file}`],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      } catch { return null; }
    } : read;
  const problems = [...testIntegrityProofShapeProblems(evidence, receiptDir, read, readRecorded)];
  const proofs = Array.isArray(evidence?.testIntegrityProofs) ? evidence.testIntegrityProofs : [];
  if (!Array.isArray(evidence?.testIntegrityProofs)) {
    problems.push("changed responsive, absence, card-layout, or value tests need testIntegrityProofs failing-mutation evidence");
  }
  for (const item of candidates) {
    const matches = proofs.filter((proof) => proof?.candidate === item.id);
    if (matches.length !== 1) {
      problems.push(`${item.id}: needs exactly one failing-mutation proof (${item.claim})`);
      continue;
    }
    const proof = matches[0];
    if (proof.path !== item.path || proof.case !== item.case || proof.class !== item.kind) {
      problems.push(`${item.id}: proof path, case and class must match the recomputed candidate`);
    }
    if (["absence", "responsive", "value"].includes(item.kind) && proof.assertionLine !== item.assertionLine) {
      problems.push(`${item.id}: proof assertionLine must match the changed assertion`);
    }
    if (["absence", "responsive", "value"].includes(item.kind) && proof.assertionLocation !== item.assertionLocation) {
      problems.push(`${item.id}: proof assertionLocation must match the changed assertion`);
    }
    if (item.kind === "absence" && proof.ownerBoundary === "test-stand-in") {
      problems.push(`${item.id}: a production absence candidate cannot use the test-stand-in boundary`);
    }
    if (item.kind === "responsive" && proof.viewportSetup !== item.viewportSetup) {
      problems.push(`${item.id}: proof viewportSetup must match the assertion's parsed setup statement`);
    }
    if (commit && proof.commit !== commit) {
      const raw = worktree && item.kind === "value" ? rawProofReceipt(proof, receiptDir, readRecorded(proof)) : null;
      if (!raw?.target || !valueProofStillHolds(worktree, proof.commit, commit, proof.path, raw.target)) {
        problems.push(`${item.id}: stale proof covers ${proof.commit ?? "no commit"}, not ${commit}`);
      }
    }
  }
  return problems;
}

/** Source with comments and whitespace removed, so a comment-only edit cannot pose as a mutation. */
function executableSource(value) {
  return value.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1").replace(/\s+/g, "");
}

function commonSuffixLength(before, after, prefix) {
  let length = 0;
  while (length < before.length - prefix && length < after.length - prefix
    && before[before.length - 1 - length] === after[after.length - 1 - length]) length += 1;
  return length;
}

/** The text a query matches: a string literal's content in any quote style, or a regular expression. */
function queryKey(expression) {
  const literal = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(expression);
  if (literal) return { text: literal[2] };
  const pattern = /^\s*\/((?:\\.|[^/\\])+)\/([a-z]*)/.exec(expression);
  if (pattern) { try { return { regex: new RegExp(pattern[1], pattern[2].replace(/[gy]/g, "")) }; } catch { return undefined; } }
  return undefined;
}

/**
 * Whether another same-matcher assertion that runs after the mutation could also see it, so an
 * instrumented failure cannot say which one failed: the same variable, a query equal to the candidate's or
 * found in the inserted text (directly or through a variable holding it), a composed `play`, or such an
 * assertion inside a helper this code calls.
 */
function laterAssertionCouldFail(source, following, matcher, ambiguity, depth = 0) {
  const { query, variable, inserted } = ambiguity;
  if (/\.\s*play\s*\(/.test(following)) return true;
  for (const later of following.matchAll(new RegExp(`\\bexpect(?:\\s*\\.\\s*soft)?\\s*\\(([^;]*?)\\)\\s*\\.\\s*(?:not\\s*\\.\\s*)?${matcher}\\s*\\(`, "g"))) {
    const argument = later[1].trim();
    if (variable && new RegExp(`^${escapeRegExp(variable)}(?![\\w$])`).test(argument)) return true;
    // A query the gate cannot read from the source stays a known limit rather than a refusal
    // (orchestrator ruling, 2026-11-09): refusing it would reject genuine proofs.
    const key = assertionKey(argument, source);
    if (!key) continue;
    if (key.text !== undefined && (query?.text === key.text || inserted.includes(key.text))) return true;
    if (key.regex && ((query?.text !== undefined && key.regex.test(query.text)) || key.regex.test(inserted))) return true;
    if (key.selector !== undefined && (query?.selector === key.selector
      || selectorTokens(key.selector).some((token) => inserted.includes(token)))) return true;
  }
  for (const call of following.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = escapeRegExp(call[1]);
    const helper = new RegExp(`(?:function\\s+${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>))`).exec(source);
    if (!helper) continue;
    const open = source.indexOf("{", helper.index);
    const close = open < 0 ? -1 : matchingBrace(source, open);
    // A called helper is ambiguous only when one of its own assertions could see this mutation.
    if (close > open && depth < 2 && laterAssertionCouldFail(source, source.slice(open, close), matcher, ambiguity, depth + 1)) return true;
  }
  return false;
}

const ARROW_HELPER = String.raw`^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)`;
const DECLARATION = new RegExp(String.raw`^\s*(?:export\s+const\s|(?:export\s+)?(?:async\s+)?function\s)|${ARROW_HELPER}`, "m");
// A story export, a function helper or a top-level arrow helper, capturing the story or helper name.
const NAMED_DECLARATION = new RegExp(String.raw`^\s*(?:export\s+const\s+([A-Z][\w$]*)|(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*))|${ARROW_HELPER}`, "gm");

/** Where the top-level declaration holding `offset` ends: the next declaration, or the file end. */
function blockEndAt(source, offset) {
  const next = source.slice(offset + 1).search(DECLARATION);
  return next < 0 ? source.length : offset + 1 + next;
}

/** The runner header that names exactly this story, never a sibling whose name it prefixes. */
function storyHeader(story) {
  const spaced = escapeRegExp(story.replace(/([a-z0-9])([A-Z])/g, "$1 $2"));
  return new RegExp(`^\\s*FAIL\\s+[^\\n]+\\.stories\\.[cm]?[jt]sx?\\s+>\\s+${spaced}\\s*(?:>|$)`, "m");
}

/** Stories that run a helper, directly or through one other helper, with the code each runs after the call. */
function helperCallerStories(source, helper) {
  const callers = [];
  const visit = (name, depth) => {
    for (const call of source.matchAll(new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`, "g"))) {
      const before = source.slice(0, call.index);
      // The helper's own definition is not a call.
      if (/(?:\bfunction|\bconst|\blet)\s+$/.test(before)) continue;
      const owner = [...before.matchAll(NAMED_DECLARATION)].at(-1);
      if (!owner) continue;
      const after = source.slice(call.index + call[0].length, blockEndAt(source, call.index));
      const ownerHelper = owner[2] ?? owner[3];
      if (owner[1]) callers.push({ name: owner[1], after });
      else if (ownerHelper && ownerHelper !== name && depth < 1) visit(ownerHelper, depth + 1);
    }
  };
  visit(helper, 0);
  return callers;
}

/**
 * A count that PC-2 exempts: it names a busy or loading state and negates none, so a filter that
 * excludes busy or loading items (any negation form) and a word in a comment keep the layout check.
 */
function busyStateCount(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1")
    // A variable merely named loading or busy is not a busy state; strings, option keys and properties are.
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1|(?<![.\w$-])(?:is)?(?:loading|busy)(?![\w$-])(?!\s*:)/gi, (match, quote) => quote ? match : "");
  return BUSY_STATE.test(code) && !NOT_BUSY.test(code) && !BUSY_NEGATION.test(code);
}

/**
 * What an assertion queries, read from the source alone: a testing-library query's literal, regular
 * expression or string constant, or a `querySelector` selector, through a variable that holds the query.
 * Undefined when the gate cannot tell.
 */
function assertionKey(argument, source) {
  let expression = argument.trim();
  const held = /^[A-Za-z_$][\w$]*$/.test(expression)
    && new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(expression)}\\s*=\\s*([^;]+)`).exec(source);
  if (held) expression = held[1].trim();
  const call = /\b(?:query|get|find)(?:All)?By[A-Za-z]+\(\s*([^)]*)/.exec(expression);
  if (call) {
    const literal = queryKey(call[1]);
    if (literal) return literal;
    const constant = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(call[1].trim());
    const value = constant && new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(constant[1])}\\s*=\\s*(["'\`][^\\n]*?["'\`])\\s*;`).exec(source);
    return value ? queryKey(value[1]) : undefined;
  }
  const selector = /\.querySelector(?:All)?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(expression);
  return selector ? { selector: selector[2] } : undefined;
}

/** The attribute, class and id names a selector depends on. */
function selectorTokens(selector) {
  return [...selector.matchAll(/[A-Za-z][\w-]*/g)].map((match) => match[0]).filter((token) => token.length > 2);
}

/** Whether positive parsed assertions cover the whole line, so a `.not.toBeNull()` alone is not read as absence (PC-2). */
function onlyPositiveAssertionText(source, line, matches) {
  let start = 0;
  for (let current = 1; current < line; current += 1) start = source.indexOf("\n", start) + 1;
  const end = source.indexOf("\n", start) < 0 ? source.length : source.indexOf("\n", start);
  let text = source.slice(start, end);
  let covered = false;
  for (const match of matches.filter((entry) => !entry.absence)) {
    const from = Math.max(match.start, start) - start;
    const to = Math.min(match.end, end) - start;
    if (from >= to) continue;
    // Only the line holding the positive matcher is covered; a check nested in its argument (a callback) is still its own check.
    if (Math.max(match.argumentEnd, start) >= Math.min(match.end, end)) return false;
    const argument = source.slice(Math.max(match.argumentStart, start), Math.min(match.argumentEnd, end));
    if (/\b(?:expect|assert|function)\b|=>/.test(argument) || ABSENCE_ASSERTION.test(argument)) return false;
    text = `${text.slice(0, from)}${" ".repeat(to - from)}${text.slice(to)}`;
    covered = true;
  }
  return covered && !/[^\s;,]/.test(text.replace(/\bawait\b/g, ""));
}

/** A frame strictly inside the candidate's expect argument belongs to whatever ran there, not to the candidate's matcher. */
function nestedAssertionFrame(source, path, expectedLine, expectedColumn, actualLine, actualColumn) {
  const start = sourceOffset(source, expectedLine, expectedColumn);
  const argument = expectArgumentSpan(path, source, start);
  if (!argument) return false;
  const actual = sourceOffset(source, actualLine, actualColumn);
  return actual >= argument.start && actual < argument.end;
}

function sourceOffset(source, line, column) {
  let start = 0;
  for (let current = 1; current < line; current += 1) start = source.indexOf("\n", start) + 1;
  return start + column - 1;
}

/** The count assertion's own text on its line: from the nearest expect before the count matcher to that matcher. */
function countAssertionText(text) {
  const count = COUNT_ONE.exec(text);
  if (!count) return text;
  const start = text.lastIndexOf("expect", count.index);
  return text.slice(Math.max(start, 0), count.index + count[0].length);
}
