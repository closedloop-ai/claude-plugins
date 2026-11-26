// Readers for the proof gate (proof-receipts.mjs): the commands a PR body,
// ticket or runbook tells a person to run, and the test cases a diff adds or changes.
// Both compare text exactly and never map placeholders; proof-parsers.test.mjs
// covers each layout they accept.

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
// A case header starts a statement on its line, so case-like text inside a string or sample is never one.
const JS_CASE = /^[ \t]*(?:await[ \t]+)?(?:[\w$]+\.)?(?:it|test)(?:\.(?:only|skip|concurrent|todo|fails))*(?:\.each\s*\([\s\S]*?\)\s*)?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/gm;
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
        fence = { char: marker[1][0], info, promptedOnly: info === "console" || (info === "" && !INTRODUCES_COMMANDS.test(previous)) };
      }
      else { if (pending) commands.push(pending); pending = ""; fence = null; previous = ""; carry = false; intro = null; }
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
    if (!introduced && intro !== null && line.trim()) intro = null;
    const active = introduced || RUN_WORD.test(line) || (carry && line.trim() !== "" && !NEW_BLOCK.test(line));
    carry = active && line.trim() !== "" && !/`[^`\n]+`/.test(line);
    if (intro === null && active && /:\s*$/.test(line)) intro = { indent, item: LIST_ITEM.test(line), blanks: 0 };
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
  if (LIST_ITEM.test(line) ? intro.item && indent <= intro.indent : indent === 0 && intro.blanks > 0 && !line.trim().startsWith("`")) return false;
  intro.blanks = 0;
  return true;
}

// A `/` starts a regex literal after an operator, an opening bracket or a keyword, never after a value (division).
const REGEX_BEFORE = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))\s*$/;

/** The offset of a regex literal's closing `/` (escapes and character classes skipped, one line at most), or the line's end. */
function regexEnd(source, start) {
  let inClass = false;
  for (let index = start + 1; index < source.length && source[index] !== "\n"; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "[") inClass = true;
    else if (source[index] === "]") inClass = false;
    else if (source[index] === "/" && !inClass) return index;
  }
  return source.indexOf("\n", start) < 0 ? source.length : source.indexOf("\n", start) - 1;
}

/** The offset of a template literal's closing backtick, its `${...}` parts (nested templates included) skipped; the source's end when unclosed. */
function templateEnd(source, start) {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "`") return index;
    else if (source[index] === "$" && source[index + 1] === "{") {
      const close = closingBracket(source, index + 1);
      if (close < 0) return source.length;
      index = close;
    }
  }
  return source.length;
}

/** The offset of the bracket closing the one at `open`, skipping strings, template literals, comments and regex literals; -1 when unclosed. */
function closingBracket(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "`") index = templateEnd(source, index);
    else if (char === "'" || char === '"') {
      for (index += 1; index < source.length && source[index] !== char; index += 1) if (source[index] === "\\") index += 1;
    } else if (char === "/" && source[index + 1] === "/") index = source.indexOf("\n", index) < 0 ? source.length : source.indexOf("\n", index);
    else if (char === "/" && source[index + 1] === "*") index = source.indexOf("*/", index) < 0 ? source.length : source.indexOf("*/", index) + 1;
    else if (char === "/" && REGEX_BEFORE.test(source.slice(Math.max(0, index - 40), index))) index = regexEnd(source, index);
    else if (char === "(" || char === "{" || char === "[") depth += 1;
    else if ((char === ")" || char === "}" || char === "]") && (depth -= 1) === 0) return index;
  }
  return -1;
}

const lineAt = (source, offset) => source.slice(0, offset).split("\n").length;

/** Each case's name and its first and last line: a JS call's parentheses, or a pytest function's indented body. */
function caseSpans(filePath, source) {
  if (filePath.endsWith(".py")) {
    const lines = source.split("\n");
    return [...source.matchAll(new RegExp(PY_CASE.source, PY_CASE.flags))].map((match) => {
      const start = lineAt(source, match.index + match[0].search(/\S/));
      const indent = match[0].search(/\S/);
      let end = start;
      for (let line = start + 1; line <= lines.length; line += 1) {
        const text = lines[line - 1];
        if (text.trim() && text.search(/\S/) <= indent) break;
        if (text.trim()) end = line;
      }
      return { name: match[1], start, end };
    });
  }
  return [...source.matchAll(new RegExp(JS_CASE.source, JS_CASE.flags))].map((match) => {
    // The call's own parenthesis is the last one before the quoted name.
    const open = match.index + match[0].slice(0, match[0].length - match[2].length - 2).lastIndexOf("(");
    const close = closingBracket(source, open);
    return { name: match[2], start: lineAt(source, match.index + match[0].search(/\S/)), end: close < 0 ? source.split("\n").length : lineAt(source, close) };
  });
}

/**
 * The test cases holding the changed lines of one test file: { cases, fileLevel }. A non-blank changed line outside
 * every case (imports, helpers) makes the change file-level. `changedLines` are 1-based new-side line numbers;
 * `deletions` are the new-side lines a deletion-only hunk follows, which mark a case only when it holds both sides.
 */
export function changedTestCases(filePath, source, changedLines, deletions = []) {
  const text = String(source);
  const spans = caseSpans(filePath, text);
  const lines = text.split("\n");
  const owner = (line) => spans.filter((span) => span.start <= line && line <= span.end).at(-1);
  const cases = [];
  let fileLevel = false;
  const mark = (span) => { if (!cases.includes(span.name)) cases.push(span.name); };
  for (const line of changedLines) {
    if (!lines[line - 1]?.trim()) continue;
    const span = owner(line);
    if (span) mark(span); else fileLevel = true;
  }
  for (const line of deletions) {
    const span = owner(line);
    if (span && span === owner(line + 1)) mark(span);
  }
  return { cases, fileLevel };
}

/** The source text of the named case (its header through its last line), or null when the file has no such case. */
export function caseText(filePath, source, name) {
  const text = String(source);
  const span = caseSpans(filePath, text).find((candidate) => candidate.name === name);
  return span ? text.split("\n").slice(span.start - 1, span.end).join("\n") : null;
}

// The lines a runner prints for a failed case: node's spec (✖) and TAP (not ok), vitest and jest (× ✕), pytest (FAILED).
const FAILURE_LINES = [
  /^\s*✖ (.+?)(?: \(\d[\d.]*m?s\))?\s*$/gm,
  /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/gm,
  /^\s*[×✕✗] (?:.*? > )?(.+?)(?: \d+\s?ms)?\s*$/gm,
  /^FAILED \S*?::(?:[^\s:[]+::)*([^\s:[]+)/gm,
  /::([^\s:[]+)(?:\[[^\]\n]*\])? FAILED\b/gm,
];
const NAME_FILTER = /(?:^|\s)(?:--test-name-pattern|--testNamePattern|-t|-k)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/;

/** The names of the cases a test run's output reports as failed. */
function failedCases(output) {
  const names = FAILURE_LINES.flatMap((pattern) => [...String(output).matchAll(new RegExp(pattern.source, pattern.flags))].map((match) => match[1].trim()));
  return names.filter((name) => name !== "failing tests:");
}

/** Whether a failing run is the named case's own failure: its failure line, or a name filter that selects it when no other case reports failing. */
export function caseFailed(output, name, command) {
  const failed = failedCases(output);
  if (failed.includes(name)) return true;
  const filter = NAME_FILTER.exec(String(command));
  if (!filter || failed.length) return false;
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
