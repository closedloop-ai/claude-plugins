import { lineIndex } from "./line-index.mjs";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isCollectedTestFile, isTestFile } from "../../vibe/scripts/test-files.mjs";
import { topLevelTestCases } from "../../vibe/scripts/dist/qa-impact-parser.mjs";
import { regexEnd } from "./source-imports.mjs";

const ASSERTION = /\b(?:expect|assert)\s*[.(]|\.(?:toBe|toEqual|toStrictEqual|toMatch|toThrow|toContain|toHave\w*)\b/;
const SKIP = /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Zero-context Git or PR diff, retaining both sides of a test rename. */
export function parseDiff(text) {
  const files = [];
  let file;
  let hunk;
  let oldLine;
  let newLine;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = { path: line.replace(/^diff --git a\/.+ b\//, ""), status: "M", hunks: [] };
      files.push(file);
      hunk = undefined;
    } else if (file && !hunk && line.startsWith("deleted file mode")) file.status = "D";
    else if (file && !hunk && line.startsWith("new file mode")) file.status = "A";
    else if (file && !hunk && line.startsWith("+++ b/")) file.path = line.slice(6).replace(/\t$/, "");
    else if (file && !hunk && line.startsWith("rename from ")) file.oldPath = line.slice(12);
    else if (file && !hunk && line.startsWith("rename to ")) { file.path = line.slice(10); file.status = "R"; }
    else if (file && HUNK.test(line)) {
      const [, oldStart, , newStart, newCount] = HUNK.exec(line);
      hunk = { oldStart: Number(oldStart), newStart: Number(newStart), newCount: newCount === undefined ? 1 : Number(newCount), removed: [], added: [] };
      file.hunks.push(hunk);
      oldLine = Number(oldStart);
      newLine = hunk.newStart;
    } else if (hunk && line.startsWith("-")) hunk.removed.push({ line: oldLine++, text: line.slice(1) });
    else if (hunk && line.startsWith("+")) hunk.added.push({ line: newLine++, text: line.slice(1) });
    else if (hunk && line.startsWith(" ")) { oldLine += 1; newLine += 1; }
  }
  return files;
}

const squash = (text) => text.replace(/\s+/g, " ").replace(/,\s*([)\]}])/g, "$1").replace(/\s*([()[\]{},;])\s*/g, "$1").replace(/;$/, "").trim();
/** What may stand before a `/` that opens a regex literal; after anything else it divides or closes a JSX tag. */
const REGEX_PREFIX = /(?:^|[([{:;,=!?&|+\-*%^~]|=>|\b(?:return|typeof|void|await|yield))\s*$/;
const ASSERTION_START = /\b(?:expect|assert[\w.]*)\s*[.(]|^[ \t]*assert[ \t]+(?=\S)/gm;

/** Where the statement opening at `start` ends; `literals` skips what its comments and regex literals hold. */
function statementEnd(source, start, literals) {
  let depth = 0;
  let quote = null;
  for (let at = start; at < source.length; at += 1) {
    const char = source[at];
    if (quote) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = null;
    } else if (literals && (source.startsWith("//", at) || source.startsWith("/*", at))) {
      const close = source.indexOf(source[at + 1] === "/" ? "\n" : "*/", at + 2);
      at = close < 0 ? source.length : close - (source[at + 1] === "/" ? 1 : -1);
    } else if (literals && char === "/" && REGEX_PREFIX.test(source.slice(start, at))) {
      at = (regexEnd(source, at) ?? at + 1) - 1;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (depth === 0) {
      if (char === ";") return at;
      if (char === "\n" && !/^[ \t]*\./.test(source.slice(at + 1))
          && (/[)\]}]\s*$/.test(source.slice(start, at)) || /^\s*assert[ \t]+\S/.test(source.slice(start, at)))) return at;
    }
    if (depth < 0) return at;
  }
  return source.length;
}

/** The assertion statements of `source` (`expect(...)...;` across lines), each with its starting line and whitespace-free form. */
export function assertionStatements(source, { preserveSource = false } = {}) {
  const found = [];
  let resume = 0;
  const lineOf = lineIndex(source);
  for (const match of source.matchAll(ASSERTION_START)) {
    if (match.index < resume) continue;
    let end = statementEnd(source, match.index, true);
    // JSX text can look like a comment or a regex; read plainly, what follows it stays a statement of its own.
    const plain = statementEnd(source, match.index, false);
    if (plain < end && source.slice(plain, end).search(ASSERTION_START) >= 0) end = plain;
    const raw = source.slice(match.index, end);
    found.push({ line: lineOf(match.index), endLine: lineOf(end), raw: raw.replace(/\s+/g, " ").trim(), norm: squash(raw),
      ...(preserveSource ? { text: raw.trim() } : {}) });
    resume = end;
  }
  return found;
}

/** Runnable TS/JS tests and their individually addressable assertions from the existing case parser. */
export function testAssertionCases(file, source) {
  if (typeof source !== "string") return [];
  return (topLevelTestCases(file, source) ?? []).map((entry) => {
    const body = source.slice(entry.start, entry.end);
    return { name: entry.name, body, assertions: assertionStatements(body) };
  });
}

/** A responsibility split may add a same-directory sibling with the same test suffix. */
function splitTestSibling(source, destination) {
  const suffix = /\.(?:test|spec)\.[^.]+$/.exec(source)?.[0];
  if (!suffix || path.posix.dirname(source) !== path.posix.dirname(destination) || !destination.endsWith(suffix)) return false;
  const prefix = `${source.slice(0, -suffix.length)}-`;
  return destination.startsWith(prefix) && /^[a-z0-9][a-z0-9-]*$/i.test(destination.slice(prefix.length, -suffix.length));
}

/** Exact whole-line spans of uniquely moved, byte-identical runnable cases. */
export function movedTestCases(file, before, after, files, readHead) {
  if (file.status !== "M") return [];
  const modified = files.filter((candidate) => candidate.status === "M");
  const added = files.filter((candidate) => candidate.status === "A");
  const siblings = added.filter((candidate) => splitTestSibling(file.path, candidate.path)
    && modified.filter((entry) => splitTestSibling(entry.path, candidate.path)).length === 1);
  if (siblings.length === 0) return [];
  if (typeof before !== "string" || typeof after !== "string") return [];
  const beforeCases = topLevelTestCases(file.path, before);
  const afterCases = topLevelTestCases(file.path, after);
  if (!beforeCases || !afterCases) return [];
  const afterNames = new Set(afterCases.map((entry) => entry.name));
  const destinations = [];
  for (const entry of siblings) {
    const text = readHead(entry.path);
    const cases = typeof text === "string" ? topLevelTestCases(entry.path, text) : null;
    if (!cases) return [];
    destinations.push(...cases.map((item) => ({ ...item, text })));
  }
  const moves = [];
  const lineOf = lineIndex(before);
  for (const entry of beforeCases) {
    if (afterNames.has(entry.name) || beforeCases.filter((item) => item.name === entry.name).length !== 1) continue;
    const candidates = destinations.filter((item) => item.name === entry.name);
    if (candidates.length !== 1) continue;
    const [candidate] = candidates;
    const body = before.slice(entry.start, entry.end);
    if (entry.runner !== candidate.runner || body !== candidate.text.slice(candidate.start, candidate.end)) continue;
    const first = before.lastIndexOf("\n", entry.start - 1) + 1;
    const endLine = before.indexOf("\n", entry.end);
    const last = endLine < 0 ? before.length : endLine;
    if (before.slice(first, entry.start).trim() || before.slice(entry.end, last).trim()) continue;
    moves.push({ start: entry.start, end: entry.end, firstLine: lineOf(first),
      lastLine: lineOf(last) });
  }
  return moves;
}

/** Read an actual in-worktree test file; symlinks cannot serve as move evidence. */
export function regularTestText(worktree, file) {
  try {
    const root = realpathSync(worktree);
    const absolute = path.resolve(root, file);
    if (!absolute.startsWith(root + path.sep) || !lstatSync(absolute).isFile() || realpathSync(absolute) !== absolute) return undefined;
    return readFileSync(absolute, "utf8");
  } catch {
    return undefined;
  }
}

function movedDiffCases(file, tests, { readBase, readHead }) {
  if (file.status !== "M" || !tests.some((test) => test.status === "A" && splitTestSibling(file.path, test.path))) return [];
  try {
    return movedTestCases(file, readBase(file.path), readHead(file.path), tests, readHead);
  } catch {
    // Without the exact source on both sides, keep every removal finding.
    return [];
  }
}

/** Flipped and removed assertions, added skips and deleted test files. */
export function assertionChanges(files, readers = null) {
  const tests = files.filter((file) => isTestFile(file.path));
  return tests.flatMap((file) => {
    if (file.status === "D") {
      return [{ kind: "deleted-test-file", path: file.path }];
    }
    const moves = readers ? movedDiffCases(file, tests, readers) : [];
    return file.hunks.flatMap((hunk) => {
      const added = hunk.added.filter((line) => ASSERTION.test(line.text));
      return [
        ...hunk.removed.filter((line) => ASSERTION.test(line.text)
          && !moves.some(({ firstLine, lastLine }) => line.line >= firstLine && line.line <= lastLine)).map((line, i) => (added[i]
          ? { kind: "flipped", path: file.path, line: added[i].line, before: line.text.trim(), after: added[i].text.trim() }
          : { kind: "removed", path: file.path, line: hunk.newStart, before: line.text.trim() })),
        ...hunk.added.filter((line) => SKIP.test(line.text)).map((line) => ({ kind: "skip-added", path: file.path, line: line.line })),
      ];
    });
  });
}

const EXPECTATION = /\b(?:expect|assert)\b|\bassert(?:Equal|True|False|Raises|AlmostEqual)\s*\(|\bpytest\.(?:raises|approx|mark\.(?:skip|skipif|xfail))\b/;
const DISABLED = /\b(?:x(?:it|test|describe)|(?:it|test|describe)\.(?:skip(?:If)?|fixme|todo|only))\s*\(|\b(?:skip|todo|only)\s*:\s*true\b|\b(?:pytest\.mark\.(?:skip(?:if)?|xfail)|unittest\.skip\w*)\b/;

/** Vitest/Playwright expect(received, message) uses the second argument only for diagnostics. */
function expectWithoutMessage(raw) {
  const start = /^expect\s*\(/.exec(raw)?.[0].length;
  if (start === undefined) return raw;
  let quote;
  let depth = 1;
  const commas = [];
  for (let at = start; at < raw.length; at++) {
    const char = raw[at];
    if (quote) {
      if (char === "\\") at++;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) {
      if (--depth !== 0) continue;
      if (char !== ")" || !/^\s*\./.test(raw.slice(at + 1))) return raw;
      const [message, trailing] = commas;
      const hasExtraArgument = commas.length > 2 || trailing !== undefined && raw.slice(trailing + 1, at).trim();
      return message === undefined || hasExtraArgument ? raw : raw.slice(0, message) + raw.slice(at);
    } else if (depth === 1 && char === ",") commas.push(at);
    else if (char === "/" && REGEX_PREFIX.test(raw.slice(start, at))) at = (regexEnd(raw, at) ?? at + 1) - 1;
  }
  return raw;
}

/** Compare real expectations while allowing an edit to the optional diagnostic argument. */
function sameExpectDiagnostic(before, after) {
  return before?.text !== after?.text && Boolean(before && after) && /^expect\s*\(/.test(before.text)
    && expectWithoutMessage(before.text) === expectWithoutMessage(after.text);
}

/** A line can contain several assertions; removing a message excuses only its own assertion. */
function onlyDiagnosticEdits(before, after) {
  return before.length === after.length && before.some((assertion, index) => sameExpectDiagnostic(assertion, after[index]))
    && before.every((assertion, index) => assertion.text === after[index].text || sameExpectDiagnostic(assertion, after[index]));
}

/** An insertion within a multiline assertion pairs with the same assertion on the old hunk's starting line. */
function changedContinuations(hunk, previous, next) {
  const first = hunk.added[0]?.line;
  const shift = first - hunk.oldStart - 1;
  return next.filter(assertion => {
    if (!(assertion.line < first && assertion.endLine >= first)) return false;
    const index = next.filter(candidate => candidate.line === assertion.line).indexOf(assertion);
    const before = previous.filter(candidate => candidate.line === assertion.line - shift)[index];
    return before?.text !== assertion.text && !sameExpectDiagnostic(before, assertion);
  });
}

/** Existing assertion edits, including changes on continuation lines and whole test renames. */
export function expectationChanges(files, readers) {
  const changes = [];
  const addedFiles = new Map();
  for (const file of files.filter(file => file.status === "A" && file.hunks.length)) {
    const text = JSON.stringify(file.hunks.flatMap(hunk => hunk.added.map(line => line.text)));
    addedFiles.set(text, (addedFiles.get(text) ?? 0) + 1);
  }
  for (const file of files) {
    if (file.status === "A" || ![file.path, file.oldPath].some(name => name && (isTestFile(name) || isCollectedTestFile(name)))) continue;
    if (file.status === "D") {
      const removed = JSON.stringify(file.hunks.flatMap(hunk => hunk.removed.map(line => line.text)));
      const copies = addedFiles.get(removed) ?? 0;
      if (file.hunks.length && copies) { addedFiles.set(removed, copies - 1); continue; }
      changes.push({ path: file.path, line: 1, kind: "deleted-test-file" });
      continue;
    }
    const before = readers?.readBase(file.oldPath ?? file.path);
    const after = readers?.readHead(file.path);
    const moves = readers ? movedDiffCases(file, files, readers) : [];
    const previous = typeof before === "string" ? assertionStatements(before, { preserveSource: true }) : [];
    const next = typeof after === "string" ? assertionStatements(after, { preserveSource: true }) : [];
    for (const hunk of file.hunks) {
      const normalized = new Map();
      for (const line of hunk.added) {
        const text = line.text;
        normalized.set(text, (normalized.get(text) ?? 0) + 1);
      }
      for (const [index, line] of hunk.removed.entries()) {
        const text = line.text;
        const copies = normalized.get(text) ?? 0;
        if (copies) { normalized.set(text, copies - 1); continue; }
        if (moves.some(move => line.line >= move.firstLine && line.line <= move.lastLine)) continue;
        const spans = previous.filter(assertion => line.line >= assertion.line && line.line <= assertion.endLine);
        if (spans.length || EXPECTATION.test(line.text) || DISABLED.test(line.text) || file.path.endsWith('.snap')) {
          const replacement = hunk.added[index];
          const newLine = replacement?.line ?? hunk.newStart;
          const newSpans = next.filter(assertion => newLine >= assertion.line && newLine <= assertion.endLine);
          if (onlyDiagnosticEdits(spans, newSpans)) continue;
          changes.push({ path: file.path, line: replacement?.line ?? (hunk.newStart || 1), oldLine: line.line,
            kind: replacement ? "changed-expectation" : "removed-expectation" });
        }
      }
      for (const line of hunk.added.filter(line => DISABLED.test(line.text))) {
        changes.push({ path: file.path, line: line.line, kind: "disabled-test" });
      }
      if (!hunk.removed.length) {
        for (const extended of changedContinuations(hunk, previous, next)) {
          changes.push({ path: file.path, line: extended.line, kind: "changed-expectation" });
        }
      }
    }
  }
  return changes;
}
