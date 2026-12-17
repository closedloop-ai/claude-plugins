import { proseLines } from "../../../shared/markdown-lines.mjs";
import { markdownTextBlocks } from "../../vibe/scripts/markdown-blocks.mjs";

const ITEM = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const RULING = /^Ruling\b/i;
const LEGACY = /^Ruling\b(?:[^(:]*\(([^)]+)\)|[^:]*):\s*(\S.*)$/i;
const LEGACY_HEADING = /^Ruling\b[^(:]*\(([^)]+)\)\s*:?\s*$/i;
const DATE = /\b(?:\d{4}-\d{2}-\d{2}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.? +\d{1,2}(?:,? +\d{4})?)\b/i;
const DATES = new RegExp(DATE.source, "gi");
const CLOCK = /~?\b\d{1,2}(?::\d{2}(?::\d{2})?(?: *[ap]m)?| *[ap]m)(?: *(?:Z|UTC|GMT|[ECMP][SD]?T|[+-]\d{2}:?\d{2})\b)?/gi;
const CHANNEL = /\b(?:chat|slack|dm|e-?mail|call|meeting|thread|message|transcript)\b/i;
const RELAY = /\s+(?:via|through|relayed by|quoted by|in)\s+/i;
const LOCATOR = new RegExp("^\\s*(?:" + CHANNEL.source + "|(?:via|through|relayed by|quoted by)\\b)", "i");
const CLOCK_LOCATOR = /^\s*(?:(?:local|machine|system|wall)[ -]+)?clock\s*$/i;
const NAME = /^(?:\p{Lu}[\p{L}\p{M}.'’-]*(?: +\p{Lu}[\p{L}\p{M}.'’-]*){0,3}|@[\w.-]+)$/u;
const HUMAN_ROLE = /^(?:operator|human|user|askuserquestion)(?:\b|$)/i;
const AGENT_ROLE = /\b(?:orchestrator|coordinator|reviewer|worker|writer|verifier|critic|agent|assistant|system|model|bot)\b/i;
const ATX = /^ {0,3}(#{1,6})(?:\s|$)/;
const QUOTE_PREFIX = /^(?:[ \t]{0,3}>[ \t]?)+/;
const QUOTED_WORDS = /^["“]\s*\S/;
const COMMENT = /^\s*<!--/;
const INLINE_CODE = /(`+).*?\1/g;

/** Marks an adjacent scope or retirement comment, including a malformed one. */
export const RULING_METADATA_MARKER = /^\s*<!--\s*(?:scope|retire)\s*:/;

function withoutTimestamp(value) {
  return value.replaceAll(CLOCK, " ").replace(DATES, " ");
}

function dateOnly(value) {
  return DATE.test(value) && /^[\s,;:–—-]*$/.test(withoutTimestamp(value));
}

/** Find the first decision separator outside a clock, a quoted locator, or an attribution group. */
function splitHeader(value) {
  const groups = [];
  let depth = 0, start = 0, offset = 0, outside = "", end = value.length, decision = "", quoted = false, datePrefix = false;
  const markup = value.replace(INLINE_CODE, (literal) => " ".repeat(literal.length));
  for (const token of markup.matchAll(/[()"“”]|:(?!\d)|\s+(?:[–—]|->|-)\s+/g)) {
    const mark = token[0], index = token.index;
    if (mark === '"' || mark === "“" || mark === "”") {
      quoted = mark === "“" || (mark === '"' && !quoted);
    } else if (!quoted && mark === "(" && depth++ === 0) {
      outside += value.slice(offset, index) + ", ";
      start = index + 1;
    } else if (!quoted && mark === ")" && depth > 0 && --depth === 0) {
      const group = value.slice(start, index);
      const preceding = value.slice(offset, start - 1);
      // Parentheses inside a topic or a description following the channel are part of the context.
      const inTopic = /,\s+on\b[^()]*$/i.test(preceding)
        || (LOCATOR.test(groups.at(-1) ?? "") && /,\s+\p{Ll}/u.test(preceding) && !DATE.test(group));
      if (!inTopic) groups.push(group);
      offset = index + 1;
    } else if (!quoted && depth === 0 && mark !== "(" && mark !== ")") {
      if (dateOnly(value.slice(0, index))) {
        datePrefix = true;
        continue;
      }
      end = index;
      decision = value.slice(index + mark.length).trim();
      break;
    }
  }
  return { header: value.slice(0, end), outside: outside + (depth ? "" : value.slice(offset, end)),
    groups, decision, complete: depth === 0, datePrefix };
}

/** Extract the first speaker-shaped field, excluding timestamps and channel or relay locators. */
function speakerField(value) {
  for (const field of withoutTimestamp(value.replace(INLINE_CODE, "")).split(/[,;:]/)) {
    const words = field.trim().split(RELAY, 1)[0].split(CHANNEL, 1)[0].trim().replace(/['’]s$/i, "");
    if (words) return words;
  }
  return "";
}

const speakerKey = (value) => value.trim().replace(/\s+/g, " ").toLowerCase();

/** Establish names from explicit ruling sources and, when supplied, the current session's recorded operator. */
export function rulingSpeakers(texts, operator) {
  const names = new Set();
  if (typeof operator === "string" && operator.trim()) {
    const name = speakerKey(operator);
    names.add(name);
    names.add(name.split(" ")[0]);
  }
  for (const text of texts) {
    if (!text) continue;
    for (const [, line] of visibleRulingLines(text)) {
      const quoted = quoteLine(line);
      if (quoted.depth && !LIST_ITEM.test(quoted.text)) continue;
      const item = quoted.text.replace(ITEM, "");
      const marker = /\bRuling\b/i.exec(item);
      if (!marker || !/^[\s,:–—-]*$/.test(withoutTimestamp(item.slice(0, marker.index)))) continue;
      const { groups, decision } = splitHeader(item);
      const source = speakerField(groups[0] ?? "");
      if (decision && NAME.test(source) && !AGENT_ROLE.test(source) && !HUMAN_ROLE.test(source)) {
        names.add(speakerKey(source));
      }
    }
  }
  return names;
}

/** Resolve the speaker and date before the decision, keeping the existing explicit Ruling format readable. */
function entryHeader(value, { heading = false, inheritedDate = false, speakers }) {
  const { header, outside, groups, decision, complete, datePrefix } = splitHeader(value);
  const legacy = LEGACY.exec(value) ?? (heading && LEGACY_HEADING.exec(value));
  const groupedSpeaker = groups
    .filter((group) => !CLOCK_LOCATOR.test(group) && !(LOCATOR.test(group) && !DATE.test(group)))
    .map(speakerField).find(Boolean);
  const bareSpeaker = datePrefix && !decision ? "" : speakerField(outside);
  // A named group owns attribution. A bare name can precede a date-only or channel-only group.
  const attribution = groupedSpeaker ?? bareSpeaker;
  const datedBareAgent = DATE.test(outside.replace(INLINE_CODE, "")) && AGENT_ROLE.test(bareSpeaker);
  if (AGENT_ROLE.test(attribution) || datedBareAgent || (legacy?.[1] && AGENT_ROLE.test(speakerField(legacy[1])))) {
    return { kind: "operational" };
  }
  const dated = DATE.test(header.replace(INLINE_CODE, "")) || inheritedDate;
  if (complete && dated && (HUMAN_ROLE.test(attribution) || speakers.has(speakerKey(attribution))) && (decision || heading)) {
    const subject = heading && groupedSpeaker && !speakers.has(speakerKey(bareSpeaker)) && !HUMAN_ROLE.test(bareSpeaker)
      ? withoutTimestamp(outside).replace(/[\s,:]+$/g, "").trim() : "";
    return { kind: "ruling", decision, subject };
  }
  if (legacy) return { kind: "ruling", decision: legacy[2] ?? "" };
  return { kind: "unread", attributed: Boolean((groupedSpeaker || (dated && bareSpeaker)) && (decision || heading)),
    quotedDecision: QUOTED_WORDS.test(decision) };
}

function quoteLine(line) {
  const prefix = QUOTE_PREFIX.exec(line)?.[0] ?? "";
  return { text: line.slice(prefix.length), depth: prefix.split(">").length - 1 };
}

/** Read original source positions outside fenced examples and HTML comments. */
function* visibleRulingLines(text) {
  let inComment = false;
  for (const [index, line] of proseLines(text)) {
    if (inComment || COMMENT.test(quoteLine(line).text)) inComment = !line.includes("-->");
    else yield [index, line];
  }
}

/** Locate section boundaries, including explicit headings inside quoted list excerpts. */
function sections(text, lines, visible) {
  const headings = new Map();
  for (const block of markdownTextBlocks(text, { includeListContext: true })) {
    if (!block.heading || block.lists.length || !visible.has(block.line)) continue;
    const { line: start, endLine: body } = block;
    const level = ATX.exec(lines[start])?.[1].length ?? (lines[body - 1].trimStart().startsWith("=") ? 1 : 2);
    headings.set(start, { body, level, depth: 0, title: block.text.replace(/\n/g, " ").trim() });
  }
  const open = [];
  for (const [index, line] of lines.entries()) {
    const quoted = quoteLine(line);
    const nested = quoted.depth && visible.has(index) && ATX.exec(quoted.text);
    if (nested) {
      const title = quoted.text.slice(nested[0].length).replace(/\s+#+\s*$/, "").trim();
      headings.set(index, { body: index + 1, level: nested[1].length, depth: quoted.depth, title });
    }
    const section = headings.get(index);
    while (open.length && (open.at(-1).depth > quoted.depth
      || (section && open.at(-1).depth === section.depth && open.at(-1).level >= section.level))) {
      open.pop().end = index;
    }
    if (section) {
      section.end = lines.length;
      open.push(section);
    }
  }
  return headings;
}

/** Read discoverable rulings and separate unclassified candidates, with 1-based opening lines and original text. */
export function parseRulingRecords(text, { operator, speakers = rulingSpeakers([text], operator), includeDate = false } = {}) {
  const lines = text.split(/\r\n|\n|\r/);
  const visible = new Set(Array.from(visibleRulingLines(text), ([index]) => index));
  const headings = sections(text, lines, visible);
  const entries = new Map(), dates = [], datesByLine = new Map();
  const recordDate = index => includeDate && datesByLine.has(index) ? { date: datesByLine.get(index) } : {};
  let headingEnd = 0;
  for (const [index, line] of lines.entries()) {
    while (dates.length && dates.at(-1).end <= index) dates.pop();
    const heading = headings.get(index);
    if (heading) {
      headingEnd = heading.body;
      heading.dateDivider = dateOnly(heading.title);
      heading.parsed = entryHeader(heading.title, { heading: true, inheritedDate: dates.length > 0, speakers });
      if (heading.dateDivider) dates.push(heading);
    }
    if (includeDate && visible.has(index)) {
      const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(splitHeader(line.replace(ITEM, "")).header)?.[0]
        ?? /\b\d{4}-\d{2}-\d{2}\b/.exec(dates.at(-1)?.title ?? "")?.[0];
      if (date) datesByLine.set(index, date);
    }
    if (!visible.has(index) || index < headingEnd) continue;
    const quoted = quoteLine(line);
    const item = quoted.text.replace(ITEM, "");
    const listed = LIST_ITEM.test(quoted.text);
    if (quoted.depth && !listed) continue;
    const dated = DATE.test(item.replace(INLINE_CODE, ""));
    if (listed || dated || RULING.test(item) || dates.length) {
      const parsed = entryHeader(item, { inheritedDate: dates.length > 0 && listed, speakers });
      if (parsed.kind !== "unread" || parsed.attributed || parsed.quotedDecision || RULING.test(item) || dated || QUOTED_WORDS.test(item)) {
        entries.set(index, parsed);
      }
    }
  }

  const records = [], unread = [], open = [], sectionsToFinish = [];
  let quoteCandidate;
  headingEnd = 0;
  for (const [index, line] of lines.entries()) {
    while (open.length && open.at(-1).end <= index) open.pop();
    const section = headings.get(index);
    const quoted = quoteLine(line);
    if (section) {
      quoteCandidate = undefined;
      headingEnd = section.body;
      const { kind, decision } = section.parsed;
      const bodyLines = lines.slice(section.body, section.end);
      const hasEntries = bodyLines.some((_, offset) => {
        const entry = entries.get(section.body + offset);
        return entry && entry.kind !== "unread";
      });
      const hasQuotedBody = bodyLines.some((bodyLine, offset) => visible.has(section.body + offset)
        && !entries.has(section.body + offset) && quoteLine(bodyLine).depth > section.depth);
      // An attributed date can label a whole group of standalone entries.
      const divider = !decision && hasEntries && (section.dateDivider || !hasQuotedBody);
      const candidate = section.parsed.attributed || section.parsed.quotedDecision
        || DATE.test(section.title) || RULING.test(section.title) || QUOTED_WORDS.test(section.title);
      if (kind === "operational") {
        open.push(section);
      } else if (!divider && (kind === "ruling" || candidate)) {
        const record = { line: index + 1, text: "", decision: "", metadataLine: lines[section.body], ...recordDate(index) };
        const owner = { ...section, kind, record, content: [], search: [], start: index };
        sectionsToFinish.push(owner);
        open.push(owner);
      }
    }
    const parent = open.at(-1);
    const entry = entries.get(index);
    const quote = visible.has(index) && Boolean(quoted.depth || QUOTED_WORDS.test(quoted.text));
    if (entry && (entry.kind !== "unread" || parent?.kind !== "ruling")) {
      quoteCandidate = undefined;
      const record = { line: index + 1, text: line.trim() };
      if (entry.kind === "ruling") records.push({ ...record, decision: entry.decision, metadataLine: lines[index + 1], ...recordDate(index) });
      else if (entry.kind === "unread") {
        unread.push(record);
        if (quoted.depth) quoteCandidate = record;
      }
    } else if (parent?.record && index >= parent.body
      && !(entries.has(index - 1) && RULING_METADATA_MARKER.test(line))) {
      parent.content.push(line);
      if (visible.has(index)) parent.search.push(quoted.text.replace(ITEM, ""));
    } else if (!parent && index >= headingEnd && quote && quoted.depth && quoteCandidate) {
      quoteCandidate.text += "\n" + line.trimEnd();
    } else if (!parent && index >= headingEnd && quote && quoted.text.trim()) {
      const record = { line: index + 1, text: line.trim() };
      unread.push(record);
      quoteCandidate = quoted.depth ? record : undefined;
    } else {
      quoteCandidate = undefined;
    }
  }
  for (const { start, body, record, parsed, kind, content, search } of sectionsToFinish) {
    record.text = [...lines.slice(start, body), ...content].join("\n").trim();
    record.decision = [parsed.decision, ...search].join("\n").trim();
    if (kind === "ruling" && record.decision) {
      if (parsed.subject) record.decision = parsed.subject + "\n" + record.decision;
      records.push(record);
    }
    else unread.push({ line: record.line, text: record.text });
  }
  const byLine = (a, b) => a.line - b.line;
  return { records: records.sort(byLine), unread: unread.sort(byLine) };
}

/** Summarize unread entries by opening line, compacting consecutive lines into ranges. */
export function unreadRulings(file, entries) {
  const ranges = [];
  for (const { line } of entries) {
    const tail = ranges.at(-1);
    if (tail && tail.end + 1 === line) tail.end = line;
    else ranges.push({ start: line, end: line });
  }
  const suffix = entries.length === 1 ? "" : "s";
  const locations = ranges.map(({ start, end }) => start === end ? start : start + "-" + end);
  return file + ": " + entries.length + " unread ruling candidate" + suffix + " at line" + suffix + " " + locations.join(", ");
}

/** Cite matching candidates separately and summarize only the remaining unread entries. */
export function selectUnreadRulings(file, entries, matchesText) {
  const matches = [], remaining = [];
  for (const entry of entries) {
    const words = entry.text.split("\n").map((line) => quoteLine(line).text).join("\n");
    if (matchesText(words)) matches.push({ source: file, ...entry });
    else remaining.push(entry);
  }
  return { matches, warning: remaining.length ? unreadRulings(file, remaining) : null };
}

/** Render an unclassified match with continuation lines below its source citation. */
export function unclassifiedRulingLine({ source, line, text }) {
  return "UNCLASSIFIED " + source + ":" + line + " " + text.replaceAll("\n", "\n  ");
}
