import { lineIndex } from "./line-index.mjs";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isCollectedTestFile, isTestFile } from "../../vibe/scripts/test-files.mjs";
import { importSpans, keptAssertionSpans, literalTextSpans, topLevelTestCases } from "../../vibe/scripts/dist/qa-impact-parser.mjs";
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

/**
 * The assertion statements of `source` (`expect(...)...;` across lines), each with its starting line and whitespace-free
 * form. One that starts inside a `texts` span is fixture text.
 */
export function assertionStatements(source, { preserveSource = false, texts = [] } = {}) {
  const found = [];
  let resume = 0;
  const lineOf = lineIndex(source);
  for (const match of source.matchAll(ASSERTION_START)) {
    if (match.index < resume || texts.some(({ start, end }) => start <= match.index && match.index < end)) continue;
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

const IDENTIFIER = String.raw`[A-Za-z_$][\w$]*`;
const FIXTURE_DECLARATION = new RegExp(String.raw`^([ \t]*)const (${IDENTIFIER})[ \t]*=[ \t]*(.+?);[ \t]*$`, "gm");
const ACTUAL_ASSERTION = new RegExp(String.raw`^(\s*(?:assert(?:\.${IDENTIFIER})?|expect)\s*\(\s*)(${IDENTIFIER})(?=[.(?,)\s])`);
const HELPER_CALL = new RegExp(String.raw`^(${IDENTIFIER})\(([\w$, ]*)\)$`);

/** Find simple, direct const declarations without confusing nested scopes with the assertion's scope. */
function fixtureDeclarations(body, indent, throughLine = Infinity) {
  const lineOf = lineIndex(body);
  const found = new Map();
  for (const declaration of body.matchAll(FIXTURE_DECLARATION)) {
    const [, nesting, name, value] = declaration;
    if (nesting === indent && lineOf(declaration.index) < throughLine) {
      found.set(name, found.has(name) ? null : value);
    }
  }
  return found;
}

/** An extraction must call the exact old initializer, including any captured local values it used. */
function extractedFixture(value, oldName, before, after, head) {
  const call = HELPER_CALL.exec(after.get(oldName) ?? "");
  if (!call) return false;
  const [, helper, rawArgs] = call;
  const args = rawArgs.split(",").map(arg => arg.trim()).filter(Boolean);
  const starts = [...head.matchAll(/^function ([A-Za-z_$][\w$]*)\(([^\n]*)\) \{/gm)].filter(match => match[1] === helper);
  if (starts.length !== 1) return false;
  const [start] = starts;
  const parameters = start[2].split(",").map(parameter => parameter.trim());
  if (args.some((arg, index) => parameters[index] !== arg || !before.get(arg) || before.get(arg) !== after.get(arg))) return false;
  const body = head.slice(start.index, statementEnd(head, start.index, true));
  const returns = /^([ \t]+)return \(\) => (.+?);?\s*\n\}$/m.exec(body);
  if (!returns || returns[2] !== value) return false;
  const captures = fixtureDeclarations(body.slice(0, returns.index), returns[1]);
  const used = new Set(value.match(/[A-Za-z_$][\w$]*/g));
  // Keep checking captures until everything declared in the old scope is accounted for.
  for (const name of used) {
    if (!before.has(name) || args.includes(name)) continue;
    const previous = before.get(name);
    if (!previous || captures.get(name) !== previous) return false;
    for (const dependency of previous.match(/[A-Za-z_$][\w$]*/g) ?? []) used.add(dependency);
  }
  return true;
}

/** Compare complete assertions within the same uniquely named case, even across separate diff hunks. */
function renamedFixtureAssertions(file, before, after) {
  const found = new Map();
  if (typeof before !== "string" || typeof after !== "string" ||
      !file.hunks.some(hunk => hunk.removed.some(line => ACTUAL_ASSERTION.test(line.text)))) return found;
  const options = { includeNodeOptions: true };
  const oldCases = topLevelTestCases(file.oldPath ?? file.path, before, false, options) ?? [];
  const nextCases = topLevelTestCases(file.path, after, false, options) ?? [];
  const oldLine = lineIndex(before);
  const nextLine = lineIndex(after);
  for (const oldCase of oldCases) {
    if (oldCases.filter(test => test.name === oldCase.name).length !== 1) continue;
    const candidates = nextCases.filter(test => test.name === oldCase.name);
    if (candidates.length !== 1 || candidates[0].runner !== oldCase.runner) continue;
    const [nextCase] = candidates;
    const oldBody = before.slice(oldCase.start, oldCase.end);
    const nextBody = after.slice(nextCase.start, nextCase.end);
    const oldLines = oldBody.split("\n");
    const nextLines = nextBody.split("\n");
    const previous = assertionStatements(oldBody, { preserveSource: true });
    const current = assertionStatements(nextBody, { preserveSource: true });
    if (previous.length !== current.length) continue;
    for (const [index, old] of previous.entries()) {
      const next = current[index];
      const oldActual = ACTUAL_ASSERTION.exec(old.text);
      const nextActual = ACTUAL_ASSERTION.exec(next.text);
      if (!oldActual || !nextActual || oldActual[2] === nextActual[2]) continue;
      const oldIndent = /^[ \t]*/.exec(oldLines[old.line - 1])[0];
      const nextIndent = /^[ \t]*/.exec(nextLines[next.line - 1])[0];
      const oldFixtures = fixtureDeclarations(oldBody, oldIndent, old.line);
      const nextFixtures = fixtureDeclarations(nextBody, nextIndent, next.line);
      const value = oldFixtures.get(oldActual[2]);
      const nextValue = nextFixtures.get(nextActual[2]);
      const sameFixture = value && nextValue && !oldFixtures.has(nextActual[2]) &&
        (nextValue === value && !nextFixtures.has(oldActual[2]) ||
         nextValue === `${oldActual[2]}()` && extractedFixture(value, oldActual[2], oldFixtures, nextFixtures, after));
      if (!sameFixture) continue;
      const renamedText = oldActual[1] + nextActual[2] + old.text.slice(oldActual[0].length);
      const unchanged = renamedText === next.text || sameExpectDiagnostic({ text: renamedText }, next);
      const oldStart = oldLine(oldCase.start) + old.line - 1;
      const matched = found.get(oldStart) ?? [];
      matched.push({ line: nextLine(nextCase.start) + next.line - 1, before: old.text, after: next.text, unchanged });
      found.set(oldStart, matched);
    }
  }
  return found;
}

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

/** A diagnostic or fixture edit can excuse only the complete assertion it left intact. */
function sameAssertionMetadata(before, after, fixtures) {
  return sameExpectDiagnostic(before, after) || fixtures.some(fixture =>
    fixture.unchanged && fixture.before === before?.text && fixture.after === after?.text);
}

/** When several assertions share a line, each assertion must keep its expectation. */
function onlyAssertionMetadataEdits(before, after, fixtures) {
  return before.length === after.length && before.some((assertion, index) => sameAssertionMetadata(assertion, after[index], fixtures))
    && before.every((assertion, index) => assertion.text === after[index].text || sameAssertionMetadata(assertion, after[index], fixtures));
}

/** An insertion within a multiline assertion pairs with the same assertion on the old hunk's starting line. */
function changedContinuations(hunk, previous, next, renamed) {
  const first = hunk.added[0]?.line;
  const shift = first - hunk.oldStart - 1;
  return next.filter(assertion => {
    if (!(assertion.line < first && assertion.endLine >= first)) return false;
    const index = next.filter(candidate => candidate.line === assertion.line).indexOf(assertion);
    const before = previous.filter(candidate => candidate.line === assertion.line - shift)[index];
    return before?.text !== assertion.text && !sameAssertionMetadata(before, assertion, renamed.get(before?.line) ?? []);
  });
}

/**
 * Lines of `before` whose edit leaves every expectation as it was: an assertion kept word for word in its test, or an
 * import. An import that gives an assertion still in use from another module is not one of them.
 */
function unchangedExpectationLines(file, before, after) {
  if (typeof before !== "string" || typeof after !== "string") return () => false;
  const lineOf = lineIndex(before);
  const lines = ({ start, end }) => ({ first: lineOf(start), last: lineOf(end) });
  const kept = keptAssertionSpans(file.oldPath ?? file.path, before, file.path, after).map(lines);
  const current = new Map(importSpans(file.path, after).flatMap(({ assertions }) => assertions).map(({ local, from }) => [local, from]));
  const words = new Set(after.split(/[^\w$]+/));
  const imports = importSpans(file.oldPath ?? file.path, before)
    .filter(({ assertions }) => assertions.every(({ local, from }) => current.get(local) === from || !words.has(local))).map(lines);
  const within = (ranges, first, last) => ranges.some(range => range.first <= first && last <= range.last);
  // Assertions that share a line are kept only when each of them is.
  const enough = (line, spans) => kept.filter(({ first, last }) => first <= line && line <= last).length >= spans.length;
  return (line, spans) => within(imports, line, line)
    || spans.length > 0 && enough(line, spans) && spans.every(span => within(kept, span.line, span.endLine));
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
    const statements = (name, source) => typeof source === "string"
      ? assertionStatements(source, { preserveSource: true, texts: literalTextSpans(name, source) ?? [] }) : [];
    const previous = statements(file.oldPath ?? file.path, before);
    const next = statements(file.path, after);
    const renamed = renamedFixtureAssertions(file, before, after);
    let unchanged;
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
        const fixtureReads = renamed.get(line.line) ?? [];
        const mapped = fixtureReads[0];
        const spans = previous.filter(assertion => line.line >= assertion.line && line.line <= assertion.endLine);
        if (spans.length || EXPECTATION.test(text) || DISABLED.test(text) || file.path.endsWith(".snap")) {
          unchanged ??= unchangedExpectationLines(file, before, after);
          if (!DISABLED.test(text) && unchanged(line.line, spans)) continue;
          const replacement = mapped && fixtureReads.every(fixture => fixture.line === mapped.line) ? mapped : hunk.added[index];
          const newLine = replacement?.line ?? hunk.newStart;
          const newSpans = next.filter(assertion => newLine >= assertion.line && newLine <= assertion.endLine);
          if (!DISABLED.test(text) && onlyAssertionMetadataEdits(spans, newSpans, fixtureReads)) continue;
          changes.push({ path: file.path, line: replacement?.line ?? (hunk.newStart || 1), oldLine: line.line,
            kind: replacement ? "changed-expectation" : "removed-expectation" });
        }
      }
      for (const line of hunk.added.filter(line => DISABLED.test(line.text))) {
        changes.push({ path: file.path, line: line.line, kind: "disabled-test" });
      }
      if (!hunk.removed.length) {
        for (const extended of changedContinuations(hunk, previous, next, renamed)) {
          changes.push({ path: file.path, line: extended.line, kind: "changed-expectation" });
        }
      }
    }
  }
  return changes;
}
