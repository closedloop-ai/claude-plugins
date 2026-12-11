// Comment and leftover checks for what the PR #9732 takeover review found
// after vibe's own review passed.
//
// Blocking rules, which diff-rules.mjs runs (checkCommentRules):
// - excuse-comment: an added comment excusing a deviation ("a pre-existing
//   defect on main") cites no ticket; the repository's workaround gate misses
//   it because it matches other words.
// - guarded-constant: a value used only where `C` holds reads `!C`, which is
//   then always false (`readOnly={!editMode.isEditing}` once the only
//   unguarded use, the historical edit row, was removed).
//
// Candidates for the guardrails reviewer to judge (commentCandidates, and the
// CLI below), because on 40 recent main commits of one repository these fired
// on 13 with mostly legitimate comments:
// - stale-citation: the diff replaced a citation in one comment and other
//   comments in the same file still cite it (DI-13 left at :51 and :93).
// - removed-name-comment: a comment still names an identifier the diff
//   removed from the file's code.
//
// Usage: comment-rules.mjs --worktree <path> --base <sha>
//   Prints {"blocking":[...],"candidates":[...]} for the tracked diff of the
//   worktree against <sha>.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isTestFile } from "../../vibe/scripts/test-files.mjs";
import { localPlanPrefix } from "../../vibe/scripts/local-plans.mjs";
import { parseUnifiedDiff } from "./diff-rules.mjs";
import { changedLineRange, lineIndex } from "./line-index.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { providerDataOr, sessionBinding, ticketReference } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { exitOnProviderBroken } = await vibeCore("lib/vibe/scripts/provider.mjs");

const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|\{\s*\/\*)/;
// "bug" and "regression" alone fired on ten legitimate comments in 40 main commits (feature names, story descriptions).
const EXCUSE = /(?<![\w-])pre-?existing\b|\b(?:defects?|on main|work(?:s|ing)?[ -]?around|known (?:issue|bug|failure|problem|defect)s?)\b/i;
const COMPOUND_NAME = /\b(?:[a-z][a-z0-9]*[A-Z]|[A-Z][a-z0-9]+[A-Z])[A-Za-z0-9]*\b/g;
const DEFINITION = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/g;
const NEGATED_CONDITION = /!\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\b(?!\s*\()/g;
const ONE_READER_CLAIM = /\b(?:read|used|imported|called)\s+at\s+(?:one|1)\s+site\b|\b(?:only|just)\s+(?:one|1)\s+(?:reader|site|caller|consumer)\b/i;
const EXPORTED_SYMBOL = /^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|class|function|type|interface)\s+([A-Za-z_$][\w$]*)\b/;
const SESSION_POINTER = /(?<![\w.-])rulings\.md(?:\s+\d+)?\b|\bDEC-\d+\b|\(fix-\d+\)|(?:^|[\s'"`])(?:decision-tables|vibe-plans)\//gi;
// The tracked criterion's trigger list for an agent decision cited as the source: `orchestrator`, `lane`, `ruled`, `decision <n>`,
// or a decision-table row id; a lane counts only beside a decision verb. A bare "session" or "agent" is not a trigger.
const AGENT_DECISION = /\borchestrator\b|\bruled\b(?!\s+out\b)|\blanes?(?:'s)?\s+(?:decided|decisions?|rul(?:ed|ings?)|chose|choices?|picked)\b|\bdecision\s+\d+\b/i;
// A decision-table row id is upper case and holds a digit (DT-7, ROW-P2-01), so "row-actions", "dt-label" and an
// all-letter id are not ids.
const TABLE_ROW_ID = /\b(?:DT|ROW|DEC)-(?=[A-Z0-9-]*\d)[A-Z0-9]+(?:-[A-Z0-9]+)*\b/;
const PRODUCT_DECISION = /\b(?:order|first|last|word(?:ing)?|glyph|copy|label|caption|show|hide|visible|visibility|rank)\w*\b/i;
const EXPLICIT_PRODUCT_SOURCE = /\bAC[-\s]\d+\b|\b[A-Z][a-z]+(?:[ -][A-Z][a-z]+){1,2},\s*20\d\d-\d\d-\d\d\b/;
const AGENT_ROLE_RULING = /\bfleet\s+lead(?:\x27s)?\s+rulings?\b/i;
const NAMED_PRODUCT_DECISION = /(?:^|\s)(?:V|UI)-\d+\s*[:(]/;
const HUMAN_COMMENT_URL = /https?:\/\/\S+\/(?:pull|issues)\/\d+(?:#\S+)?/i;
const OPEN = { "(": ")", "{": "}", "[": "]" };

function codeFiles(files) {
  return files.filter((file) => file.status !== "D" && CODE_FILE.test(file.path) && !isTestFile(file.path));
}

function commentFiles(files) {
  return files.filter((file) => file.status !== "D" && CODE_FILE.test(file.path));
}

/** Contiguous runs of added comment lines, as {line, text} blocks. */
function addedCommentBlocks(file) {
  const blocks = [];
  for (const entry of file.added.filter((item) => COMMENT_LINE.test(item.text))) {
    const last = blocks.at(-1);
    if (last && last.at(-1).line === entry.line - 1) last.push(entry);
    else blocks.push([entry]);
  }
  return blocks;
}

/** The head file's comment lines, with their line numbers. */
function headComments(text) {
  return text.split("\n").map((line, index) => ({ line: index + 1, text: line })).filter((entry) => COMMENT_LINE.test(entry.text));
}

/**
 * An added comment that excuses a deviation must name the ticket that retires it: `ticketed`, the session's
 * ticket reference (provider.mjs ticketReference).
 */
export function checkExcuseComments(files, add, ticketed = ticketReference(null)) {
  for (const file of codeFiles(files)) {
    for (const block of addedCommentBlocks(file)) {
      const text = block.map((entry) => entry.text).join(" ");
      const excuse = EXCUSE.exec(text);
      if (excuse && !ticketed.test(text)) {
        add("excuse-comment", file.path, block[0].line, `adds a comment excusing a deviation ("${excuse[0]}") that cites no ticket; "on main" and "pre-existing" go stale at merge`, "file the ticket for the defect and cite it (its tracker slug, issue number or the upstream issue URL) in the comment");
      }
    }
  }
}

/** A citation the diff replaced in one comment that the file's other comments still cite. */
export function checkStaleCitations(files, repo, add) {
  for (const file of codeFiles(files)) {
    const removed = new Set(file.removed.filter((entry) => COMMENT_LINE.test(entry.text)).flatMap((entry) => entry.text.match(citations(repo)) ?? []));
    if (!removed.size) continue;
    const kept = new Set(file.added.filter((entry) => COMMENT_LINE.test(entry.text)).flatMap((entry) => entry.text.match(citations(repo)) ?? []));
    const linesByCitation = new Map([...removed].filter(token => !kept.has(token)).map(token => [token, []]));
    if (!linesByCitation.size) continue;
    for (const entry of headComments(repo.head(file.path) ?? "")) {
      for (const token of new Set(entry.text.match(citations(repo)) ?? [])) {
        linesByCitation.get(token)?.push(entry.line);
      }
    }
    for (const [token, still] of linesByCitation) {
      if (still.length) {
        add("stale-citation", file.path, still[0], `the diff replaced the citation ${token} in one comment, but line${still.length === 1 ? "" : "s"} ${still.join(", ")} still cite${still.length === 1 ? "s" : ""} it`, "check each still names the right source; correct the ones the change made wrong");
      }
    }
  }
}

/** A comment must not name an identifier the diff removed from the file's code. */
export function checkRemovedNameComments(files, repo, add) {
  for (const file of codeFiles(files)) {
    const removed = new Set(file.removed.filter((entry) => !COMMENT_LINE.test(entry.text)).flatMap((entry) => entry.text.match(COMPOUND_NAME) ?? []));
    if (!removed.size) continue;
    const comments = new Map();
    // A word token has the same boundaries as the previous per-name \b search.
    const lines = (repo.head(file.path) ?? "").split("\n");
    for (const [index, text] of lines.entries()) {
      const comment = COMMENT_LINE.test(text);
      for (const match of text.matchAll(/\w+/g)) {
        const name = match[0];
        if (comment) {
          if (removed.has(name) && !comments.has(name)) comments.set(name, index + 1);
        } else {
          removed.delete(name);
        }
      }
    }
    for (const name of removed) {
      const line = comments.get(name);
      if (line !== undefined) {
        add("removed-name-comment", file.path, line, `the comment still names \`${name}\`, which the diff removed from this file's code`, "rewrite the comment for the code that replaced it, or delete it");
      }
    }
  }
}

/**
 * A value whose every use sits behind `C ? value` or `C && value` and that reads `!C` itself
 * carries a constant false. Reported only when the diff touches the value or one of its uses.
 */
export function checkGuardedConstants(files, repo, add) {
  for (const file of codeFiles(files)) {
    const head = repo.head(file.path) ?? "";
    const touched = new Set(file.added.map((entry) => entry.line));
    const rangeTouched = changedLineRange(touched);
    const lineOf = lineIndex(head);
    const readsOf = identifierReads(head);
    for (const definition of head.matchAll(DEFINITION)) {
      const name = definition[1];
      const start = definition.index + definition[0].length;
      const end = initializerEnd(head, start);
      const initializer = head.slice(start, end);
      const uses = readsOf(name)
        .filter((use) => (use.index < definition.index || use.index >= end) && !isObjectKey(head, use.index, name));
      if (!uses.length) continue;
      const reached = rangeTouched(lineOf(definition.index), lineOf(end)) || uses.some((use) => touched.has(lineOf(use.index)));
      if (!reached) continue;
      for (const negated of initializer.matchAll(NEGATED_CONDITION)) {
        const condition = negated[1];
        const guard = new RegExp(`(?<![\\w$.])${escape(condition)}\\s*(?:\\?|&&)\\s*\\(?\\s*$`);
        if (uses.every((use) => guard.test(head.slice(Math.max(0, use.index - 200), use.index)))) {
          add("guarded-constant", file.path, lineOf(start + negated.index), `\`${name}\` is used only where \`${condition}\` is true, so \`!${condition}\` inside it is always false`, "remove the dead expression (or the dead branch it guards), or restore the use that needed it");
        }
      }
    }
  }
}

/** A count claim above an export is checked against the repository's actual reader paths. */
export function checkCommentClaims(files, repo, add) {
  for (const file of codeFiles(files)) {
    const lines = (repo.head(file.path) ?? "").split("\n");
    for (const block of addedCommentBlocks(file)) {
      const claim = block.map((entry) => entry.text).join(" ");
      if (!ONE_READER_CLAIM.test(claim)) continue;
      const symbol = lines.slice(block.at(-1).line, block.at(-1).line + 8)
        .map((line) => EXPORTED_SYMBOL.exec(line)?.[1]).find(Boolean);
      if (!symbol) continue;
      const readers = (repo.wordFiles?.(symbol) ?? []).filter((candidate) => candidate !== file.path && CODE_FILE.test(candidate) && !isTestFile(candidate)).sort();
      if (readers.length > 1) add("claim-vs-readers", file.path, block[0].line,
        `comment says ${symbol} has one reader, but ${readers.length} reader files name it: ${readers.join(", ")}`,
        "state only the local contract, or verify and describe every current reader without a false count");
    }
  }
}

/** Session-only labels and private paths cannot become committed code comments. */
export function checkSessionPointers(files, repo, add) {
  const privateIds = [...new Set(repo.sessionIds ?? [])];
  for (const file of commentFiles(files)) {
    for (const block of addedCommentBlocks(file)) {
      const text = block.map((entry) => entry.text).join(" ");
      const pointers = [...text.matchAll(SESSION_POINTER)].map((match) => match[0].trim());
      for (const id of privateIds.filter((candidate) => new RegExp(`(?<![\\w.-])${escape(candidate)}(?![\\w.-])`).test(text))) pointers.push(id);
      for (const pointer of [...new Set(pointers)]) add("session-internal-pointer", file.path, block[0].line,
        `comment cites session-only pointer ${pointer}, which a repository reader cannot resolve`,
        "replace it with a durable work-item or human-comment URL, or remove the private pointer");
    }
  }
}

/** Only a human source decides user-visible ordering, wording or visibility; a comment naming an agent as the decider is flagged. */
export function checkAgentDecisionCitations(files, repo, add) {
  for (const file of commentFiles(files)) {
    for (const block of addedCommentBlocks(file)) {
      // Markers stripped, so a citation wrapped across comment lines reads as one sentence.
      const text = block.map((entry) => commentBody(entry.text)).join(" ");
      const ticketed = repo.rules?.ticketed;
      if (ticketed) ticketed.lastIndex = 0;
      const tableId = (repo.sessionIds ?? []).some((id) => text.includes(id));
      const product = PRODUCT_DECISION.test(text) || (/\.[jt]sx$/.test(file.path) && NAMED_PRODUCT_DECISION.test(text));
      const ticketSource = ticketed?.test(text);
      // A tracking issue mentioned next to a fleet role does not identify the issue's ruling.
      const roleRuling = AGENT_ROLE_RULING.test(text);
      const explicitSource = roleRuling
        ? EXPLICIT_PRODUCT_SOURCE.test(text) && Boolean(ticketSource) : ticketSource;
      if (!(roleRuling || AGENT_DECISION.test(text) || TABLE_ROW_ID.test(text) || tableId) || !product || HUMAN_COMMENT_URL.test(text) || explicitSource) continue;
      add("agent-decision-citation", file.path, block[0].line,
        "comment cites an agent or session decision as the source of user-visible ordering, wording or visibility",
        "cite the ticket, PRD or durable human comment that decides the behavior; an agent decision is not product authority");
    }
  }
}

/** The blocking comment rules, for diff-rules.mjs. */
export function checkCommentRules(files, repo, add) {
  checkExcuseComments(files, add, repo.rules?.ticketed);
  checkGuardedConstants(files, repo, add);
  checkCommentClaims(files, repo, add);
  checkSessionPointers(files, repo, add);
  checkAgentDecisionCitations(files, repo, add);
}

/** Findings that need the reviewer's judgment, as {rule, file, line, problem, fix}. */
export function commentCandidates(files, repo) {
  const found = [];
  const add = (rule, file, line, problem, fix) => found.push({ rule, file, line, problem, fix });
  checkStaleCitations(files, repo, add);
  checkRemovedNameComments(files, repo, add);
  return found;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const WORD = /\w/;
// What makes a matched name an assignment target or a call instead of a read.
const NOT_A_READ = /\s*(?:=(?![=>])|\()/y;

/**
 * The reads of each name in `text`, found in one pass: a function from a name to the `{index}` of every place
 * the pattern `(?<![\w$.])<name>\b(?!\s*(?:=(?![=>])|\())` matches, in order. Every such place starts an
 * identifier run (`[A-Za-z_$][\w$]*`) that no `\w`, `$` or `.` precedes, and the name is that whole run, or a
 * part of it that ends just before or just after a `$` where the `\b` still holds.
 */
function identifierReads(text) {
  const starts = new Map();
  const note = (name, index) => {
    const list = starts.get(name);
    if (list) list.push(index);
    else starts.set(name, [index]);
  };
  for (const match of text.matchAll(IDENTIFIER)) {
    const index = match.index;
    if (index > 0 && /[\w$.]/.test(text[index - 1])) continue;
    const run = match[0];
    for (let dollar = run.indexOf("$"); dollar !== -1; dollar = run.indexOf("$", dollar + 1)) {
      if (dollar > 0 && WORD.test(run[dollar - 1])) note(run.slice(0, dollar), index);
      if (dollar + 1 < run.length && WORD.test(run[dollar + 1])) note(run.slice(0, dollar + 1), index);
    }
    if (WORD.test(run.at(-1))) note(run, index);
  }
  return (name) => (starts.get(name) ?? []).filter((index) => {
    NOT_A_READ.lastIndex = index + name.length;
    return !NOT_A_READ.test(text);
  }).map((index) => ({ index }));
}

/** End offset of an initializer: its balanced bracket group, else the end of its statement line. */
function initializerEnd(text, start) {
  let index = start;
  while (/\s/.test(text[index] ?? "")) index += 1;
  if (!OPEN[text[index]]) {
    const newline = text.indexOf("\n", index);
    return newline === -1 ? text.length : newline;
  }
  const stack = [];
  for (; index < text.length; index += 1) {
    const char = text[index];
    if (OPEN[char]) stack.push(OPEN[char]);
    else if (char === stack.at(-1)) {
      stack.pop();
      if (!stack.length) return index + 1;
    }
  }
  return text.length;
}

const SPACE = /\s/;
const KEY_COLON = /\s*:/y;

/**
 * Whether `name` at `offset` is a key in an object literal (`{ name: value }`), not a read: within the 200
 * characters before it, the last one that is not white space is `{` or `,`, and a `:` follows the name.
 */
function isObjectKey(text, offset, name) {
  const floor = Math.max(0, offset - 200);
  let index = offset - 1;
  while (index >= floor && SPACE.test(text[index])) index -= 1;
  if (index < floor || (text[index] !== "{" && text[index] !== ",")) return false;
  KEY_COLON.lastIndex = offset + name.length;
  return KEY_COLON.test(text);
}

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

if (isEntryPoint(import.meta.url)) {
  exitOnProviderBroken();
  const { values } = parseArgs({ options: { worktree: { type: "string" }, base: { type: "string" } } });
  if (!values.worktree || !values.base) {
    process.stderr.write("Usage: comment-rules.mjs --worktree <path> --base <sha>\n");
    process.exit(2);
  }
  const files = parseUnifiedDiff(execFileSync("git", ["-C", values.worktree, "diff", "--no-color", "--unified=0", "-M", values.base], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }), localPlanPrefix(sessionBinding(values.worktree)));
  const binding = sessionBinding(values.worktree);
  const repo = { head: (file) => { try { return readFileSync(path.join(values.worktree, file), "utf8"); } catch { return null; } },
    rules: { ticketed: ticketReference(binding), citations: citationPattern(binding) } };
  const blocking = [];
  checkCommentRules(files, repo, (rule, file, line, problem, fix) => blocking.push({ rule, file, line, problem, fix }));
  process.stdout.write(`${JSON.stringify({ blocking, candidates: commentCandidates(files, repo) }, null, 2)}\n`);
}

/**
 * What a comment cites, as a global RegExp: the bound tracker's `citationPattern`, else the session's ticket
 * reference.
 */
export function citationPattern(binding) {
  return new RegExp(providerDataOr(binding, "tickets", "citationPattern", null) ?? ticketReference(binding).source, "g");
}

function citations(repo) {
  const pattern = repo.rules?.citations ?? citationPattern(null);
  pattern.lastIndex = 0;
  return pattern;
}

/** A comment line's text without its `//`, `/*`, `*` or closing marker. */
export function commentBody(text) {
  return text.replace(/^\s*(?:\/\/+|\/\*+|\*+)\s?/, "").replace(/\*\/\s*$/, "").trim();
}
