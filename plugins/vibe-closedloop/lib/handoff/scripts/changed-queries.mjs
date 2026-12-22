// Find the queries a comparison adds or edits, by their text, so moving or reformatting one is not a change.
import { codeOnly } from "../../../skills/handoff/scripts/storybook-taxonomy.mjs";
import { lineIndex } from "../../../skills/handoff/scripts/line-index.mjs";

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const SQL_FILE = /\.sql$/i;
const MIGRATION = /(?:^|\/)migrations?\//i;
// Method names only a query API uses, then common names that need a database receiver.
const QUERY_CALL = /(?:[\w$]+\s*[?!]?\.\s*)?(?:find(?:Unique|First)(?:OrThrow)?|findMany|findByPk|(?:create|update)Many(?:AndReturn)?|deleteMany|upsert|\$(?:query|execute)RawUnsafe)\s*(?:<[^()]*>)?\s*\(/g;
const DATABASE_CALL = /\b(?:prisma|orm|db|tx|trx)\s*((?:[?!]?\.\s*[\w$]+\s*){0,2}[?!]?\.\s*(?:count|aggregate|groupBy|create|update|delete|select(?:Distinct|From)?|insert(?:Into)?|updateTable|deleteFrom|query|execute)\s*(?:<[^()]*>)?\s*\()/gi;
const SQL_TAG = /(?:\bsql|\$queryRaw|\$executeRaw|(?<!\bString)\.raw)\s*(?:<[^`;]*>)?\s*$/i;
const SQL_ARGUMENT = /\.\s*(?:query|execute|raw)\w*\s*(?:<[^`;]*>)?\(\s*$/i;
const COMMENTS = String.raw`^\s*(?:--[^\n]*\n\s*)*`;
const SQL = String.raw`(?:SELECT\b[\s\S]*?\b(?:FROM|EXISTS)\b|SELECT\s+[\w.]+\s*\(|WITH\s+(?:RECURSIVE\s+)?[\w"]+[^;]*?\bAS\s|INSERT\s+INTO\s|UPDATE\s+\S+\s+(?:\w+\s+)?SET\s|DELETE\s+FROM\s|MERGE\s+INTO\s)`;
const SQL_TEXT = new RegExp(COMMENTS + SQL);
const ANY_CASE_SQL = new RegExp(COMMENTS + SQL, "i");
const NOT_A_QUERY = new RegExp(COMMENTS + String.raw`(?:SET\s+(?:LOCAL|SESSION)\b|SET\s+[\w.]+\s+TO\b|RESET\b|SHOW\b|ANALYZE\b|CREATE\b|ALTER\b|DROP\b|TRUNCATE\b|$)`, "i");
const SQL_LITERAL = /"""[\s\S]*?"""|'''[\s\S]*?'''|`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const RESULT_METHOD = /^\s*[?!]?\.\s*(?:then|catch|finally)\b/;
const BUILDER_METHOD = /^\s*[?!]?\.\s*[\w$]+\s*(?:<[^()]*>)?\s*\(/;

/** The offset after the bracket or template opened at `start`; `code` holds blanks for literal text and comments. */
function closing(code, start) {
  const open = [];
  for (let at = start; at < code.length; at += 1) {
    const char = code[at];
    if (char === "`") {
      if (open.at(-1) === "`") open.pop();
      else open.push("`");
    } else if (char === '"' || char === "'") {
      const end = code.indexOf(char, at + 1);
      if (end < 0) return code.length;
      at = end;
    } else if ("([{".includes(char)) open.push(char);
    else if (")]}".includes(char)) open.pop();
    if (!open.length) return at + 1;
  }
  return code.length;
}

/** The object and array constants a call names as whole arguments, declared before it in the same file. */
function namedArguments(code, start, end) {
  const spans = [];
  const names = new Set([...code.slice(start, end).matchAll(/(?<![\w$]|(?<!\.\.)\.)([A-Za-z_$][\w$]*)(?!\s*[.(:?]|[\w$])/g)].map(match => match[1]));
  for (const name of names) {
    const declared = [...code.slice(0, start).matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+${name.replaceAll("$", "\\$")}\b[^=;]*=\s*(?=[{[])`, "g"))].at(-1);
    if (declared) spans.push([declared.index + declared[0].length, closing(code, declared.index + declared[0].length)]);
  }
  return spans;
}

function scriptQueries(source) {
  const code = codeOnly(source);
  const found = [];
  const call = (textStart, open) => {
    let end = closing(code, open);
    for (;;) {
      const next = !RESULT_METHOD.test(code.slice(end, end + 200)) && BUILDER_METHOD.exec(code.slice(end, end + 200));
      if (!next) break;
      end = closing(code, end + next[0].length - 1);
    }
    found.push([[textStart, end], ...namedArguments(code, open, end)]);
  };
  for (const match of code.matchAll(QUERY_CALL)) call(match.index, match.index + match[0].length - 1);
  for (const match of code.matchAll(DATABASE_CALL)) {
    const open = match.index + match[0].length - 1;
    call(open + 1 - match[1].length, open);
  }
  const closers = new Set();
  for (let at = 0; at < code.length; at += 1) {
    if (!"\"'`".includes(code[at]) || closers.has(at)) continue;
    const end = closing(code, at);
    closers.add(end - 1);
    const text = source.slice(at + 1, end - 1);
    const before = code.slice(Math.max(0, at - 300), at);
    const tagged = code[at] === "`" && SQL_TAG.test(before);
    if (tagged ? !NOT_A_QUERY.test(text) : (SQL_ARGUMENT.test(before) ? ANY_CASE_SQL : SQL_TEXT).test(text)) found.push([[at, end]]);
    // A template's substitutions can hold queries of their own.
    if (code[at] !== "`") at = end - 1;
  }
  return found;
}

function textQueries(file, source) {
  if (SQL_FILE.test(file)) {
    let start = 0;
    return source.split(/(?<=;)/).map(statement => [[start, start += statement.length]])
      .filter(([[from, to]]) => ANY_CASE_SQL.test(source.slice(from, to)));
  }
  return [...source.matchAll(SQL_LITERAL)].filter(match => SQL_TEXT.test(match[0].replace(/^(?:"""|'''|["'`])/, "")))
    .map(match => [[match.index, match.index + match[0].length]]);
}

const normalized = text => text.replace(/^[ \t]*(?:--|\/\/).*$/gm, "").replace(/\s+/g, " ")
  .replace(/\s*([()[\]{},;])\s*/g, "$1").replace(/,([)\]}])/g, "$1").trim();

/** Each query in `source` with its comparable text and the line ranges it covers, outermost queries only. */
function queries(file, source) {
  if (!source || MIGRATION.test(file) && SQL_FILE.test(file)) return [];
  const lineOf = lineIndex(source);
  const found = SCRIPT.test(file) ? scriptQueries(source) : textQueries(file, source);
  return found.filter(([[start, end]]) => !found.some(([[from, to]]) => from <= start && end <= to && to - from > end - start))
    .map(spans => {
      const [[start, end]] = spans;
      const first = start + source.slice(start, end).search(/\S/);
      return { file, line: lineOf(first), text: spans.map(span => normalized(source.slice(...span))).join("\n"),
        lines: spans.map(([from, to], index) => [lineOf(index ? from : first), lineOf(to - 1)]) };
    });
}

/** The queries on head whose text the changed files did not hold on base. */
export function changedQueries(git, { base, head, changes }) {
  const read = (commit, file) => {
    try { return git("show", `${commit}:${file}`); }
    catch { return ""; } // The file is absent on this side.
  };
  const added = [];
  const moved = new Map();
  for (const { file } of changes) {
    const before = new Map();
    for (const { text } of queries(file, read(base, file))) before.set(text, (before.get(text) ?? 0) + 1);
    for (const query of queries(file, read(head, file))) {
      const copies = before.get(query.text) ?? 0;
      if (copies) before.set(query.text, copies - 1);
      else added.push({ ...query, source: () => read(head, file) });
    }
    for (const [text, copies] of before) moved.set(text, (moved.get(text) ?? 0) + copies);
  }
  return added.filter(({ text }) => {
    const copies = moved.get(text) ?? 0;
    if (copies) moved.set(text, copies - 1);
    return !copies;
  });
}

/** Whether a recorded one-line anchor falls on a line of this query. */
export function anchorsQuery(query, sql) {
  const source = query.source();
  const lineOf = lineIndex(source);
  for (let at = source.indexOf(sql); at >= 0; at = source.indexOf(sql, at + 1)) {
    const line = lineOf(at);
    if (query.lines.some(([first, last]) => first <= line && line <= last)) return true;
  }
  return false;
}
