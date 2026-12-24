// Readers for the proof gate (proof-receipts.mjs): the commands a PR body,
// ticket or runbook tells a person to run, and the test cases a diff adds or changes.
// Both compare text exactly and never map placeholders, except that a failure name may fill a case title's
// placeholders (caseFailed); proof-parsers.test.mjs covers each layout they accept.

import { lineIndex } from "../../../skills/handoff/scripts/line-index.mjs";
import { jsonValueAt } from "../../vibe/scripts/captured-json.mjs";
import { stripVTControlCharacters } from "node:util";
import { proofCaseSource, proofTestCaseSpans } from "../../../skills/vibe/scripts/dist/qa-impact-parser.mjs";

// Tagged shell fences always count. An untagged fence counts after a run, execute or "after deploy" line, and otherwise
// only for its `$ ` prompted lines, so pasted output never becomes a command (orchestrator ruling, 2026-11-25).
const SHELL_FENCE = new Set(["sh", "bash", "shell", "zsh", "console"]);
const RUN_WORD = /\b(?:run|execute|invoke)\b/i;
const INTRODUCES_COMMANDS = /\b(?:run|execute)\b|\bafter deploy\b/i;
// A line that starts a new list item or block, so it never continues the item or paragraph before it.
const NEW_BLOCK = /^\s*(?:[-*+]\s|\d+[.)]\s|#|>)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const HEADING_OR_QUOTE = /^\s*(?:#{1,6}(?:\s|$)|>)/;
// A program word or a path, then at least one argument: `pnpm exec tsx x`, `./scripts/rotate.sh`.
const COMMAND_SPAN = /^(?:\.{0,2}\/[\w./-]+|[a-z][\w.-]*)(?:\s+\S+)+$|^\.{0,2}\/[\w./-]+\.(?:sh|mjs|js|ts|py)$/;
const PY_CASE = /^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm;

/** Every command the Markdown text tells a person to run, in order, exactly as written. */
export function operatorCommands(markdown) {
  const commands = [];
  let fence = null;
  let pending = "";
  let previous = "";
  // A run, execute or invoke line with no code span of its own introduces the spans on its item's or paragraph's next lines.
  let carry = false;
  // One ending in a colon introduces what follows (orchestrator ruling, 2026-11-26, ADV-R3-2): its bullet or numbered
  // items, nested ones included, and lines past one blank line, until a heading, a quote, a new top-level paragraph, a
  // second blank line, or a list item no deeper than the colon line's own item.
  let intro = null;
  for (const line of String(markdown ?? "").split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (marker && (fence === null || marker[1][0] === fence.char)) {
      if (fence === null) {
        const info = marker[2].toLowerCase();
        const indent = line.search(/\S/);
        const nested = intro !== null && indent > intro.indent && introduces(intro, line, indent);
        fence = { char: marker[1][0], info, nested, promptedOnly: info === "console" || (info === "" && !INTRODUCES_COMMANDS.test(previous)) };
        if (info === "" && intro !== null && introduces(intro, line, line.search(/\S/))) fence.promptedOnly = false;
      } else {
        if (pending) commands.push(pending);
        pending = "";
        // Only another list item can resume the lead-in after a nested fence.
        if (fence.nested) intro.awaitingItem = true;
        else intro = null;
        fence = null;
        previous = "";
        carry = false;
      }
      continue;
    }
    if (fence !== null) {
      if (fence.info !== "" && !SHELL_FENCE.has(fence.info)) continue;
      let text = pending ? line.trim() : line.trim().replace(/^\$\s+/, "");
      if (!pending && (!text || text.startsWith("#"))) continue;
      if (!pending && fence.promptedOnly && !/^\s*\$\s+/.test(line)) continue;
      const continued = text.endsWith("\\");
      if (continued) text = text.slice(0, -1).trimEnd();
      pending = pending ? `${pending} ${text}` : text;
      if (!continued) { commands.push(pending); pending = ""; }
      continue;
    }
    if (line.trim()) previous = line;
    const indent = /^\s*/.exec(line)[0].length;
    const introduced = intro !== null && introduces(intro, line, indent);
    if (introduced) intro.awaitingItem = false;
    else if (intro !== null && line.trim()) intro = null;
    const active = introduced || RUN_WORD.test(line) || (carry && line.trim() !== "" && !NEW_BLOCK.test(line));
    carry = active && line.trim() !== "" && !/`[^`\n]+`/.test(line);
    if (intro === null && active && /:\s*(?:\*{1,3}|_{1,3})?\s*$/.test(line)) intro = { indent, item: LIST_ITEM.test(line), blanks: 0 };
    if (!active) continue;
    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      const text = span[1].trim();
      if (COMMAND_SPAN.test(text)) commands.push(text);
    }
  }
  if (pending) commands.push(pending);
  return commands;
}

/** Whether a colon run line's `intro` reaches this line; a blank line counts toward the one it may cross. */
function introduces(intro, line, indent) {
  if (!line.trim()) { intro.blanks += 1; return false; }
  if (intro.blanks > 1 || HEADING_OR_QUOTE.test(line)) return false;
  if (intro.awaitingItem && !LIST_ITEM.test(line)) return false;
  if (LIST_ITEM.test(line) ? intro.item && indent <= intro.indent : indent === 0 && intro.blanks > 0 && !line.trim().startsWith("`")) return false;
  intro.blanks = 0;
  return true;
}

// Consume comments and single-line strings as well so a triple quote inside one never starts a multiline literal.
const PY_STRING_OR_COMMENT = /#[^\r\n]*|(['"])\1\1(?:\\[\s\S]|(?!\1\1\1)[^\\])*(?:\1\1\1|$)|(['"])(?:\\[\s\S]|(?!\2)[^\\\r\n])*\2/g;

/** The lines continuing a Python string cannot start or dedent a test function. */
function pythonStringLines(source, lineAt) {
  const lines = new Set();
  for (const match of source.matchAll(PY_STRING_OR_COMMENT)) {
    if (!match[0].includes("\n")) continue;
    const last = lineAt(match.index + match[0].length);
    for (let line = lineAt(match.index) + 1; line <= last; line += 1) lines.add(line);
  }
  return lines;
}

/** Each case's name and its first and last line: a JS call's parentheses, or a pytest function's indented body. */
export function caseSpans(filePath, source) {
  if (filePath.endsWith(".py")) {
    const lines = source.split("\n");
    const lineAt = lineIndex(source);
    const quoted = pythonStringLines(source, lineAt);
    return [...source.matchAll(new RegExp(PY_CASE.source, PY_CASE.flags))].flatMap((match) => {
      const start = lineAt(match.index + match[0].search(/\S/));
      if (quoted.has(start)) return [];
      const indent = match[0].search(/\S/);
      let end = start;
      for (let line = start + 1; line <= lines.length; line += 1) {
        const text = lines[line - 1];
        if (text.trim() && !quoted.has(line) && text.search(/\S/) <= indent) break;
        if (text.trim()) end = line;
      }
      return [{ name: match[1], start, end }];
    });
  }
  return proofTestCaseSpans(filePath, source);
}

/**
 * The test cases holding the changed lines of one test file: { cases, fileLevel }. A non-blank changed line outside
 * every case (imports, helpers) makes the change file-level. `changedLines` are 1-based new-side line numbers;
 * `deletions` are the new-side lines a deletion-only hunk follows, which mark a case only when it holds both sides.
 * Returns null when the test source cannot be parsed.
 */
export function changedTestCases(filePath, source, changedLines, deletions = []) {
  const text = String(source);
  const spans = caseSpans(filePath, text);
  if (!spans) return null;
  const lines = text.split("\n");
  const owners = (line) => {
    const containing = spans.filter((span) => span.start <= line && line <= span.end);
    // A nested header owns its own lines. A single Git line can still hold several independent headers.
    return containing.filter((span) => !containing.some((child) => span.start < child.start && child.end <= span.end
      && (span.endOffset === undefined || child.endOffset <= span.endOffset)));
  };
  const cases = [];
  let fileLevel = false;
  const mark = (span) => { if (!cases.includes(span.name)) cases.push(span.name); };
  for (const line of changedLines) {
    if (!lines[line - 1]?.trim()) continue;
    const onLine = owners(line);
    if (onLine.length) onLine.forEach(mark); else fileLevel = true;
  }
  for (const line of deletions) {
    const next = owners(line + 1);
    for (const span of owners(line)) {
      if (next.includes(span)) mark(span);
    }
  }
  return { cases, fileLevel };
}

function caseByTitle(spans, title) {
  const exact = spans.find(span => span.name === title);
  if (exact) return exact;
  const aliases = spans.filter(span => span.sourceName === title);
  return aliases.length === 1 ? aliases[0] : undefined;
}

/** Resolve a runtime title or an unambiguous source-spelling title in a pre-upgrade receipt. */
export function canonicalCaseTitle(file, source, title) {
  return caseByTitle(caseSpans(file, String(source)) ?? [], title)?.name ?? null;
}

/** The titles of a test file's cases, each once; empty when the source cannot be parsed. */
export function caseTitles(filePath, source) {
  return [...new Set((caseSpans(filePath, String(source)) ?? []).map((span) => span.name))];
}

/** The named case’s full lines, null when absent, or an error when the test source cannot be parsed. */
export function caseText(filePath, source, name) {
  const text = String(source);
  const spans = caseSpans(filePath, text);
  if (!spans) throw new Error(unreadableTest(filePath));
  const span = caseByTitle(spans, name);
  return span ? text.split("\n").slice(span.start - 1, span.end).join("\n") : null;
}

/**
 * What a case's mutation proof depends on in its test file: the case and the code outside every case. A Python file is
 * taken whole, because its cases are found by indentation and a shared fixture may be named like one. Null when the
 * file holds no such case or cannot be parsed.
 */
export function caseDependencies(filePath, source, name) {
  const text = String(source);
  const canonical = canonicalCaseTitle(filePath, text, name);
  if (canonical === null) return null;
  return filePath.endsWith(".py") ? text : proofCaseSource(filePath, text, canonical);
}

/** Explain why a JS/TS file cannot supply case-level proof. */
export function unreadableTest(filePath) {
  return `test ${filePath} is unreadable: JavaScript or TypeScript syntax could not be parsed`;
}

// The lines a runner prints for a failed case: node's spec (✖) and TAP (not ok), vitest and jest (× ✕), pytest (FAILED).
const FAILURE_LINES = [
  /^\s*✖ (.+?)(?: \(\d[\d.]*m?s\))?\s*$/gm,
  /^[ \t]*✘ (?:\d+ )?(?:\[[^\n]+?\]\s+›\s+)?[^\n]*?\.(?:spec|test)\.[cm]?[jt]sx?:\d+:\d+\s+›\s+(.+?)(?:\s+@[\w-]+)*\s+\([\d.]+\s*(?:ms|s|m|h|d)\)[ \t]*$/gmu,
  /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/gm,
  /^[ \t]*[×✕✗] (.+?)(?: \d+\s?ms)?[ \t]*$/gm,
  /^[ \t]*FAIL[ \t]+[^\n]+? > (.+?)[ \t]*$/gm,
  /^[ \t]*● (.+?)[ \t]*$/gm,
  /^FAILED \S*?::(?:[^\s:[]+::)*([^\s:[]+)/gm,
  /::([^\s:[]+)(?:\[[^\]\n]*\])? FAILED\b/gm,
];
const NAME_FILTER = /(?:^|\s)(?:--test-name-pattern|--testNamePattern|--grep|-g|-t|-k)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/;

const VITEST_FAILURE = /^[ \t]*FAIL[ \t]+(?:\S+\s+\([^\n]*?\)[ \t]+)?([^\n]+?\.(?:test|spec|stories)\.[cm]?[jt]sx?)[ \t]+>[ \t]+([^\r\n]+?)[ \t]*$/gm;
const DAGGER_EXIT = /^[ \t]*Error:[ \t]+exit code:[ \t]*\d+\b/m;

/** Read Vitest case evidence from a reporter document or the FAIL sections of plain and Dagger output. */
export function vitestEvidence(output) {
  const text = stripVTControlCharacters(String(output)).replace(/\r\n/g, "\n")
    .replace(/^[ \t]*\d+[ \t]*:[ \t]*(?:\[[^\r\n]*?\][ \t]*)?(?:\|[ \t]?)?/gm, "");
  const wrapped = DAGGER_EXIT.test(text);
  for (const match of text.matchAll(/^[ \t]*\{/gm)) {
    const result = jsonValueAt(text, match.index + match[0].length - 1);
    if (!Array.isArray(result?.testResults)) continue;
    const cases = result.testResults.flatMap(file => typeof file?.name === "string" && Array.isArray(file.assertionResults)
      ? file.assertionResults.flatMap(row => typeof row?.fullName === "string"
        ? [{ file: file.name, name: row.fullName, ...(typeof row.title === "string" ? { title: row.title } : {}), status: row.status }] : []) : []);
    return { text, wrapped, json: true, cases };
  }
  const headers = [...text.matchAll(VITEST_FAILURE)];
  const cases = headers.map((match, index) => ({ file: match[1], name: match[2], status: "failed",
    detail: text.slice(match.index + match[0].length, headers[index + 1]?.index)
      .replace(DAGGER_EXIT, "") }));
  return { text, wrapped, json: false, cases };
}

/** The names of the cases a test run's output reports as failed. */
function failedCases({ text, cases, json }) {
  if (json) return cases.filter(row => row.status === "failed").map(row => row.title ?? row.name);
  const names = FAILURE_LINES.flatMap(pattern => [...text.matchAll(pattern)].map(match => match[1].trim()));
  return [...cases.filter(row => row.status === "failed").map(row => row.name), ...names]
    .filter(name => name !== "failing tests:");
}

// The runner fills these per row: Vitest and Jest printf placeholders and `$field` names in an each title, and a
// template literal's `${...}`. `%%` is a literal percent sign.
const PRINTF = /^%[sdifjoOp#$%]/;
const FIELD = /^\$[A-Za-z_]\w*(?:\.\w+)*/;

/** A case title's runtime form: { body, pattern, literal } when it has a placeholder, else null. */
function titleTemplate(name) {
  let pattern = "";
  let literal = false;
  let placeholder = false;
  for (let at = 0; at < name.length;) {
    const rest = name.slice(at);
    const printf = PRINTF.exec(rest)?.[0];
    const field = FIELD.exec(rest)?.[0];
    const close = rest.startsWith("${") ? closingBrace(rest) : -1;
    if (printf === "%%") { pattern += "%"; literal = true; at += 2; continue; }
    const filled = printf ?? field ?? (close > 0 ? rest.slice(0, close + 1) : null);
    if (filled) { pattern += "[^\\n]*?"; placeholder = true; at += filled.length; continue; }
    pattern += name[at].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (name[at].trim()) literal = true;
    at += 1;
  }
  return placeholder ? { body: pattern, pattern: new RegExp(`^(?:[^\\n]* [>›] )?${pattern}$`), literal } : null;
}

/** A name filter that selects the rows of a title with placeholders, or null when the title is the one the runner reports. */
export function caseFilter(name) {
  const template = titleTemplate(name);
  return template?.literal ? template.body : null;
}

/**
 * Whether a runner reported exactly this full name, with each placeholder filled in by its row. The case's own `title`,
 * the end of `name`, needs text of its own, and a name that one of its `siblings` reports is that sibling's row.
 */
export function reportedAs(name, reported, { title = name, siblings = [] } = {}) {
  if (reported === name) return true;
  const fills = (full) => new RegExp(`^${titleTemplate(full)?.body ?? "(?!)"}$`).test(reported);
  const bare = (text) => titleTemplate(text)?.literal === false;
  if (bare(title) || !fills(name)) return false;
  const suite = name.slice(0, name.length - title.length);
  return !siblings.some((other) => other !== title && !bare(other) && (reported === suite + other || fills(suite + other)));
}

/** The index of the `}` that closes the `${` the text starts with, or -1. */
function closingBrace(text) {
  let depth = 0;
  for (let at = 1; at < text.length; at += 1) {
    if (text[at] === "{") depth += 1;
    else if (text[at] === "}" && --depth === 0) return at;
  }
  return -1;
}

// An each factory or a loop runs the case once per row under one source title.
const ROWS = /\.each\b|\bfor\s*(?:await\s*)?\(|\bwhile\s*\(|\.(?:forEach|map|flatMap)\s*\(/;

/**
 * Whether the named JavaScript case runs once per row: its title has placeholders, several cases share it, or an each
 * factory or a loop (found by the enclosing lines' indentation) runs it. A failing run cannot say which row failed, so
 * a mutation proof of such a case covers the case as a whole.
 */
export function parameterizedCase(filePath, source, name) {
  if (filePath.endsWith(".py")) return false;
  const text = String(source);
  const spans = caseSpans(filePath, text)?.filter((span) => span.name === name) ?? [];
  if (spans.length > 1 || (spans.length === 1 && titleTemplate(name))) return true;
  const lines = text.split("\n");
  return spans.some((span) => {
    const header = lines.slice(span.start - 1, span.end).join("\n");
    if (ROWS.test(header.slice(0, Math.max(0, header.indexOf(name))))) return true;
    let indent = lines[span.start - 1].search(/\S/);
    for (let line = span.start - 1; line >= 1 && indent > 0; line -= 1) {
      const at = lines[line - 1].search(/\S/);
      if (at < 0 || at >= indent) continue;
      indent = at;
      if (ROWS.test(lines[line - 1])) return true;
    }
    return false;
  });
}

/**
 * Whether a failing run is the named case's own failure: its failure line, or a name filter that selects it when no
 * other case reports failing. A title with placeholders matches the names its rows fill in, when the title has text of
 * its own: a title made only of placeholders would match every failure. A name that another of the file's cases
 * (`siblings`) reports, by its own title or rows, is that case's failure, never a filled row of this one.
 */
export function caseFailed(output, name, command, siblings = []) {
  const evidence = vitestEvidence(output);
  const failed = failedCases(evidence);
  const exact = (title, reported) => reported === title || reported.endsWith(` > ${title}`) || reported.endsWith(` › ${title}`);
  if (failed.some((reported) => exact(name, reported))) return true;
  const template = titleTemplate(name);
  const sibling = (reported) => siblings.some((title) => title !== name
    && (exact(title, reported) || Boolean(titleTemplate(title)?.literal && titleTemplate(title).pattern.test(reported))));
  if (template?.literal && failed.some((reported) => template.pattern.test(reported) && !sibling(reported))) return true;
  const filter = NAME_FILTER.exec(String(command));
  if (!filter || failed.length || evidence.json || evidence.wrapped) return false;
  const pattern = filter[1] ?? filter[2] ?? filter[3];
  try { return new RegExp(pattern).test(name); } catch { return name.includes(pattern); }
}

/** Rows of a Markdown `## Mutant Inventory` table: { path, case, mutation, outcome }; null when the section is absent. */
export function mutantInventoryRows(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Mutant Inventory\s*$/i.test(line));
  if (start < 0) return null;
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const cells = line.trim().startsWith("|") ? line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/^`|`$/g, "").replace(/\\\|/g, "|")) : null;
    if (!cells || cells.length < 4 || /^:?-+:?$/.test(cells[0]) || /^test file$/i.test(cells[0])) continue;
    rows.push({ path: cells[0], case: cells[1], mutation: cells[2], outcome: cells[3].toLowerCase() });
  }
  return rows;
}

/** The Markdown text with its `## Mutant Inventory` section replaced by (or, when absent, appended as) the given rows. */
export function withMutantInventory(markdown, rows, note) {
  const cell = (value) => String(value).replace(/\|/g, "\\|");
  const section = ["## Mutant Inventory", "", note, "", "| Test file | Case | Mutation | Outcome |", "| --- | --- | --- | --- |",
    ...rows.map((row) => `| \`${cell(row.path)}\` | ${cell(row.case)} | ${cell(row.mutation)} | ${row.outcome} |`), "", ""].join("\n");
  const text = String(markdown ?? "");
  const existing = /^## Mutant Inventory[ \t]*\n[\s\S]*?(?=^## |(?![\s\S]))/m;
  return existing.test(text) ? text.replace(existing, () => section) : `${text.replace(/\n*$/, text ? "\n\n" : "")}${section}`;
}

/** The 1-based new-side lines each file's hunks add, and the lines a deletion-only hunk follows, from `git diff -U0`. */
export function addedLineNumbers(diff) {
  const byFile = new Map();
  let file = null;
  for (const line of String(diff).split("\n")) {
    const header = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(line);
    if (header) { file = header[1] ?? null; if (file && !byFile.has(file)) byFile.set(file, { added: [], deleted: [] }); continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) byFile.get(file).deleted.push(start);
      for (let offset = 0; offset < count; offset += 1) byFile.get(file).added.push(start + offset);
    }
  }
  return byFile;
}
