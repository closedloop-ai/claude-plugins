// Mechanical evidence gate for tests whose setup can make them pass without
// exercising the behavior they claim. The verifier records a failing mutation
// for each changed responsive, absence, card-layout, or null-value assertion. PR facts
// recomputes the candidates from the final diff, so prose cannot waive one.

import { isE2ePath, isTestFile } from "../../vibe/scripts/test-files.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { escapeRegExp, importSpecifiers, resolveImport } from "./source-imports.mjs";
import { repositoryLayout } from "../../vibe/scripts/area-paths.mjs";
import { expectArgumentSpan, literalTextSpans, moduleExportReturnsOnlyNull, moduleNamedImport, responsiveTestRanges, viewportWidthMutation } from "../../vibe/scripts/dist/qa-impact-parser.mjs";

const STORY_FILE = /\.stories\.[cm]?[jt]sx?$/;
const RESPONSIVE_NAME = /(?:narrow|mobile)/i;
const ABSENCE_ASSERTION = /toHaveCount\(\s*0\s*\)|\.not\s*\.\s*(?:toBeInTheDocument|toBeVisible|toBeAttached|toExist|toHaveProperty|toContain|toHaveBeenCalled)\s*\(|\.\s*(?:toBeNull|toBeHidden)\s*\(/;
const ABSENCE_MATCHER = /^\s*(\.not\s*)?\.\s*(toHaveCount|toBeInTheDocument|toBeVisible|toBeAttached|toExist|toBeNull|toBeHidden|toHaveProperty|toContain|toHaveBeenCalled)\s*\(/;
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

function lineNumberAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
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

function responsiveStoryCandidates(file, source, changedLines) {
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
    const start = lineNumberAt(source, match.index);
    const end = lineNumberAt(source, close);
    if (!changedLines.some((line) => line.line >= start && line.line <= end)) continue;
    candidates.push(candidate("responsive", file.path, start, name,
      `responsive story ${name} has a changed play`));
  }
  return candidates;
}

function responsiveTestCandidates(file, source, changedLines) {
  if (STORY_FILE.test(file.path) || !isTestFile(file.path)) return [];
  const ranges = responsiveTestRanges(file.path, source) ?? [];
  if (ranges.length === 0) return [];
  const assertions = ranges.flatMap((range) => {
    const line = lineNumberAt(source, range.start);
    const endLine = lineNumberAt(source, range.end);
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
function assertionCalls(source, changedLines) {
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
    const line = lineNumberAt(source, match.index);
    const endLine = lineNumberAt(source, end);
    if (!changedLines.some((entry) => entry.line >= line && entry.line <= endLine)) continue;
    calls.push({ line, endLine, column: match.index - source.lastIndexOf("\n", match.index), start: match.index, end: end + 1,
      text: source.slice(match.index, end + 1).replace(/\s+/g, " ") });
  }
  return calls;
}

/** Discover complete expect assertions, including positive ones that must not fall through as absence candidates. */
function parsedAssertions(source, changedLines) {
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
    const line = lineNumberAt(source, match.index);
    const endLine = lineNumberAt(source, matcherClose);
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

function nearestCase(sourceLines, line) {
  const before = sourceLines.slice(0, line).join("\n");
  const matches = [...before.matchAll(/\b(?:it|test)(?:\.each\([\s\S]*?\))?\s*\(\s*["'`]([^"'`]+)["'`]/g)];
  return matches.at(-1)?.[1] ?? `line ${line}`;
}

function candidate(kind, path, line, caseName, claim, assertionLine, suffix = "", assertionLocation) {
  return { id: `${kind}:${path}:${line}${suffix}`, kind, path, line, case: caseName, claim,
    ...(assertionLine === undefined ? {} : { assertionLine }),
    ...(assertionLocation === undefined ? {} : { assertionLocation }) };
}

const TEST_STAND_IN_PATH = /(?:^|\/)test\/e2e\/helpers\//;

/** Whether an absence assertion reads a helper whose test-only implementation is itself the null stand-in. */
function testStandInAssertion(filePath, source, assertion, read) {
  if (!/(?:^|\/)test\/e2e\//.test(filePath)) return false;
  const called = /^(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(assertion.expectArgument)?.[1];
  if (!called) return false;
  const binding = moduleNamedImport(filePath, source, called);
  const specifier = binding?.specifier;
  const imported = binding?.imported ?? called;
  if (!specifier?.startsWith(".")) return false;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), specifier));
  const helperPath = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]
    .find((candidatePath) => TEST_STAND_IN_PATH.test(candidatePath) && typeof read(candidatePath) === "string");
  if (!helperPath) return false;
  const helper = read(helperPath);
  return moduleExportReturnsOnlyNull(helperPath, helper, imported) === true;
}

// Any text a test file or its helper needs to reach something rendered.
const UI_REACH = /testing-library|playwright|storybook|cypress|enzyme|\b(?:get|query|find)(?:All)?By[A-Z]\w*|\bquerySelector|\bgetElement|\b(?:screen|locator|canvas|canvasElement|container|wrapper|document|window)\s*(?:[.)},;]|\?\.)|\bpage\s*[.,})]|\b(?:render\w*|(?:shallow)?[mM]ount\w*|within|createRoot|createElement)\s*[(<]|\btoMatch(?:Aria)?Screenshot/;

// The same for a module outside the tests, where `page` or `window` is an ordinary word.
const UI_MODULE_REACH = /testing-library|playwright|storybook|\b(?:get|query|find)(?:All)?By[A-Z]\w*\s*\(|\bquerySelector|\bgetElement\w*\(|\bcreate(?:Root|Element|Portal)\s*\(|\bfrom\s+["'](?:react-dom|react)\b|\bBrowserWindow\b/;
const PLAIN_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]s$/;
const PLAIN_READ_LIMIT = 200;

/**
 * Whether a test file can only be asserting plain values: it is not a component, story or E2E file, and
 * neither it nor anything it imports, transitively, can reach something rendered. A relative or workspace
 * import that cannot be read, or an import graph over the limit, proves nothing: the file keeps the UI classes.
 */
function plainValueTest(file, read) {
  if (!PLAIN_TEST_FILE.test(file) || isE2ePath(file)) return false;
  return plainImportGraph(file, read);
}

/**
 * Whether neither `file` nor anything it imports, transitively, can reach something rendered. A component file, a
 * relative or workspace import that cannot be read, or an import graph over the limit proves nothing.
 */
function plainImportGraph(file, read) {
  const files = { has: (target) => typeof read(target) === "string" };
  const seen = new Set([file]);
  for (const current of seen) {
    if (seen.size > PLAIN_READ_LIMIT || /\.[cm]?[jt]sx$/.test(current)) return false;
    const source = read(current) ?? "";
    if ((isTestFile(current) ? UI_REACH : UI_MODULE_REACH).test(source)) return false;
    for (const specifier of importSpecifiers(current, source)) {
      const target = resolveImport(current, specifier, files);
      if (target) seen.add(target);
      else if (/^[.@]/.test(specifier)) return false;
    }
  }
  return true;
}

// A value a DOM, screen, within() or locator query produced: the assertion is about something rendered.
const UI_QUERY = /\b(?:get|query|find)(?:All)?By[A-Z]\w*|\bquerySelector(?:All)?\b|\bgetElements?By\w*|\b(?:screen|page|canvas|canvasElement|container|document|window|wrapper|locator)\b|\bwithin\s*\(|\$\$?\s*\(/;
// A package whose exports query or render a screen; any other package import is a plain function.
const UI_PACKAGE = /^(?:@testing-library\/|@playwright\/|playwright|@storybook\/|storybook|cypress|enzyme|react-dom|react(?:\/|$)|electron(?:\/|$)|jsdom|happy-dom)/;
// Built-ins whose results are never rendered elements.
const PLAIN_GLOBALS = new Set(["Array", "BigInt", "Boolean", "Date", "JSON", "Map", "Math", "Number", "Object", "Promise", "Reflect",
  "RegExp", "Set", "String", "Symbol", "URL", "WeakMap", "WeakSet", "decodeURIComponent", "encodeURIComponent", "parseFloat",
  "parseInt", "structuredClone"]);
const CALL_ROOT = /(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*\s*\(/g;

/**
 * Whether the value a changed assertion checks is a plain function result rather than a UI query: the
 * expression, or the initializer of the variable it names, holds no DOM, screen, within() or locator query, and every
 * function it calls is a built-in, an import from a package that renders nothing or from a module whose import graph
 * reaches nothing rendered, or a helper this file defines whose body reaches nothing rendered. Anything else, a bare
 * variable with no initializer here or a call to a function the file neither defines nor imports, keeps the UI class,
 * and so does every assertion in an E2E spec.
 */
function plainAssertedValue(filePath, source, expression, read) {
  // An E2E spec drives the running app, so even a helper's plain-looking result is read from it.
  if (isE2ePath(filePath)) return false;
  const code = codeOnly(source);
  let value = codeOnly(expression ?? "").trim().replace(/^await\s+/, "");
  if (/^[A-Za-z_$][\w$]*$/.test(value)) {
    const held = new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(value)}\\s*=\\s*([^;\\n]+)`).exec(code);
    if (!held) return false;
    value = held[1].trim().replace(/^await\s+/, "");
  }
  if (!value || UI_QUERY.test(value)) return false;
  const roots = [...new Set([...value.matchAll(CALL_ROOT)].map((match) => match[1]))];
  if (roots.length === 0) return false;
  return roots.every((root) => plainCallee(filePath, source, code, root, read));
}

/** Whether calling `name` in the test file at `filePath` can only produce a plain value. */
function plainCallee(filePath, source, code, name, read) {
  const local = localHelperBody(code, name);
  if (local !== null) return !UI_REACH.test(local) && !UI_QUERY.test(local);
  const binding = moduleNamedImport(filePath, source, name);
  if (!binding) return PLAIN_GLOBALS.has(name);
  const specifier = binding.specifier;
  const files = { has: (target) => typeof read(target) === "string" };
  const target = resolveImport(filePath, specifier, files);
  if (target) return plainImportGraph(target, read);
  return !/^[.@]/.test(specifier) && !UI_PACKAGE.test(specifier);
}

/** The body of a helper `name` the file itself defines (a function declaration or an arrow), or null with none. */
function localHelperBody(code, name) {
  const escaped = escapeRegExp(name);
  const declaration = new RegExp(`\\b(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\s*\\(`).exec(code);
  if (declaration) {
    const open = code.indexOf("{", matchingParenthesis(code, declaration.index + declaration[0].length - 1));
    const close = open < 0 ? -1 : matchingBrace(code, open);
    return close < 0 ? null : code.slice(open, close + 1);
  }
  const arrow = new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>\\s*`).exec(code);
  if (!arrow) return null;
  const start = arrow.index + arrow[0].length;
  if (code[start] === "{") {
    const close = matchingBrace(code, start);
    return close < 0 ? null : code.slice(start, close + 1);
  }
  const end = code.slice(start).search(/;|\n/);
  return code.slice(start, end < 0 ? code.length : start + end);
}

/** The argument of the expect call in a single-line count assertion's own text, or null when it cannot be read. */
function countExpectArgument(text) {
  const call = /\bexpect(?:\s*\.\s*soft)?\s*\(/.exec(text);
  if (!call) return null;
  const open = call.index + call[0].length - 1;
  const close = matchingParenthesis(text, open);
  return close < 0 ? null : text.slice(open + 1, close);
}

/** Candidates in changed test/story code that need failing-mutation proof. */
export function testIntegrityCandidates(files, read) {
  const found = [];
  for (const file of files.filter((entry) => entry.status !== "D" && (isTestFile(entry.path) || STORY_FILE.test(entry.path)))) {
    const source = read(file.path) ?? "";
    const sourceLines = source.split("\n");
    const changedLines = addedLines(file);
    found.push(...responsiveStoryCandidates(file, source, changedLines));
    found.push(...responsiveTestCandidates(file, source, changedLines));
    const parsedMatches = parsedAssertions(source, changedLines);
    const allAbsenceMatches = parsedMatches.filter((match) => match.absence);
    const absenceMatches = allAbsenceMatches.filter((match) => !testStandInAssertion(file.path, source, match, read));
    let plain;
    const isPlain = () => plain ??= plainValueTest(file.path, read);
    let literals;
    const perLineCount = new Map();
    for (const match of absenceMatches) perLineCount.set(match.line, (perLineCount.get(match.line) ?? 0) + 1);
    const perLineOrdinal = new Map();
    for (const match of absenceMatches) {
      const ordinal = (perLineOrdinal.get(match.line) ?? 0) + 1;
      perLineOrdinal.set(match.line, ordinal);
      const value = match.method === "toBeNull"
        && (isPlain() || plainAssertedValue(file.path, source, match.expectArgument, read));
      found.push(candidate(value ? "value" : "absence", file.path, match.line, nearestCase(sourceLines, match.line),
        value ? "changed assertion claims a value is null" : "changed assertion claims an element is absent", match.text,
        perLineCount.get(match.line) > 1 ? `:${ordinal}` : "",
        `${file.path}:${match.line}:${match.column}`));
    }
    for (const entry of changedLines) {
      const context = nearby(sourceLines, entry.line, 4);
      const executableEntry = codeOnly(entry.text);
      const executableContext = codeOnly(context);
      const caseName = nearestCase(sourceLines, entry.line);
      const inParsedAssertion = allAbsenceMatches.some((match) => entry.line >= match.line && entry.line <= match.endLine)
        || onlyPositiveAssertionText(source, entry.line, parsedMatches);
      if (!inParsedAssertion && (ABSENCE_ASSERTION.test(executableEntry)
        || (QUERY_ASSERTION.test(executableEntry) && /(?:toBeNull|not\.toBe|toHaveCount\(\s*0)/.test(executableContext)))) {
        found.push(candidate("absence", file.path, entry.line, caseName,
          "changed assertion claims an element is absent", entry.text.trim(), "",
          `${file.path}:${entry.line}:${entry.text.search(/\S/) + 1}`));
      }
      const countText = COUNT_ONE.test(entry.text)
        ? withoutQuotedCounts(entry, sourceLines, literals ??= literalTextSpans(file.path, source) ?? []) : "";
      if (COUNT_ONE.test(countText) && !busyStateCount(countAssertionText(countText))
        && LAYOUT_SURFACE.test(`${file.path}\n${nearby(sourceLines, entry.line, 16)}`)) {
        const value = !/toHaveCount/.test(countText)
          && (isPlain() || plainAssertedValue(file.path, source, countExpectArgument(countAssertionText(countText)), read));
        found.push(candidate(value ? "value" : "layout", file.path, entry.line, caseName,
          value ? "changed assertion claims one value" : "card, metric, or summary coverage asserts only one element"));
      }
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

/**
 * Whether a runner's frame path names the proof's repo path: the same path, an absolute one ending in it, or
 * the path relative to the root the runner ran in. That root is a listed `diagnosticRoots` entry or the
 * test's package root (a `package.json` the proof reader finds exactly there). A frame relative to any other
 * root returns that root, so the refusal can name it.
 */
function diagnosticPathMatches(actual, expected, readSource) {
  const normalized = actual.replaceAll("\\", "/").replace(/^file:\/\//, "");
  if (normalized === expected || normalized.endsWith(`/${expected}`)) return { bound: true };
  for (const root of repositoryLayout().diagnosticRoots ?? []) {
    if (expected.startsWith(root) && normalized === expected.slice(root.length)) return { bound: true };
  }
  if (!normalized || !expected.endsWith(`/${normalized}`)) return { bound: false };
  const root = expected.slice(0, expected.length - normalized.length);
  if (typeof readSource === "function" && typeof readSource(`${root}package.json`) === "string") return { bound: true };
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
    const responsive = (responsiveTestRanges(expectedPath, source) ?? []).map((range) => ({
      line: lineNumberAt(source, range.start), endLine: lineNumberAt(source, range.end),
      column: range.start - source.lastIndexOf("\n", range.start), start: range.start, end: range.end,
      text: source.slice(range.start, range.end).replace(/\s+/g, " "),
    }));
    const candidate = [...assertionCalls(source, [{ line: expectedLine }]), ...responsive].find((match) =>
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
  for (const declaration of source.matchAll(NAMED_DECLARATION)) {
    if (lineNumberAt(source, declaration.index) > line) break;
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

/** `{ bound }` for the runner's failure frame on the proof's assertion, with `unlistedRoot` when only its root failed to resolve. */
function exactAssertionFailure(proof, source, receipt = {}, readSource) {
  const failure = typeof proof?.mutationRun?.assertionFailure === "string"
    ? stripAnsi(proof.mutationRun.assertionFailure) : null;
  if (!text(failure) || SETUP_FAILURE.test(failure) || !ASSERTION_FAILURE.test(failure)) return { bound: false };
  const firstError = /^[ \t]*(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error):/m.exec(failure);
  const firstErrorLine = firstError ? failure.slice(firstError.index).split("\n")[0].trim() : "";
  if (!/^AssertionError:|^Error:\s*expect\s*\(/.test(firstErrorLine)) return { bound: false };
  const runner = /\bFAIL\s+.+\.(?:test|spec|stories)\.[cm]?[jt]sx?/m.test(failure)
    || /^\s*\d+\)\s+\[[^\]]+\]\s+›\s+.+\.spec\.[cm]?[jt]sx?/m.test(failure);
  const firstLocation = DIAGNOSTIC_LOCATION.exec(failure.slice(firstError.index))?.[0]?.match(/^(.*?):(\d+)(?::(\d+))?$/);
  const expected = proof.assertionLocation?.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!firstLocation || !expected) return { bound: false };
  const [, actualPath, actualLine, actualColumn] = firstLocation;
  const [, expectedPath, expectedLine, expectedColumn] = expected;
  const pathMatch = diagnosticPathMatches(actualPath, expectedPath, readSource);
  if (!pathMatch.bound) return pathMatch;
  // Only the runner's own failure frame binds the assertion; authored text that
  // merely names the coordinate is not proof.
  return { bound: runner && (runnerAssertionAt(failure, Number(actualLine), Number(actualColumn), expectedPath, Number(expectedLine), Number(expectedColumn), proof.assertionLine, source)
    || instrumentedStoryAssertion(failure, proof, source, receipt)) };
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
      || !/\b(?:Test Files?\s+\d+\s+passed|\d+\s+passed)\b/i.test(stripAnsi(receipt.restoredOutput))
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
        const editLine = lineNumberAt(targetSource, targetSource.indexOf(edit.old));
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
export function testIntegrityProofShapeProblems(evidence, receiptDir, readSource) {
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
          const root = failure.unlistedRoot ? `; its failure frame is relative to ${failure.unlistedRoot}, which is neither a listed diagnosticRoots entry nor a package root with a package.json` : "";
          problems.push(`${label} assertion proof needs the exact assertion failure at the primary assertion location, not a setup or runtime error${root}`);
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
export function testIntegrityProblems(evidence, files, read, commit, receiptDir, readCandidates = read) {
  const candidates = testIntegrityCandidates(files, readCandidates);
  if (candidates.length === 0) return [];
  const problems = [...testIntegrityProofShapeProblems(evidence, receiptDir, read)];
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
    if (commit && proof.commit !== commit) problems.push(`${item.id}: proof covers ${proof.commit ?? "no commit"}, not ${commit}`);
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

/**
 * The line with each single-element count inside a string or template literal blanked: a test fixture's text asserts
 * nothing. Lexing the line alone would read an apostrophe in JSX text as a quote and lose a real assertion, so the
 * spans come from the parsed file; a file it cannot parse has none and keeps every count.
 */
function withoutQuotedCounts(entry, sourceLines, literals) {
  if (sourceLines[entry.line - 1] !== entry.text) return entry.text;
  const lineStart = sourceLines.slice(0, entry.line - 1).reduce((offset, line) => offset + line.length + 1, 0);
  return entry.text.replace(new RegExp(COUNT_ONE.source, "g"), (count, index) => {
    const start = lineStart + index;
    return literals.some((span) => span.start <= start && start + count.length <= span.end) ? " ".repeat(count.length) : count;
  });
}
