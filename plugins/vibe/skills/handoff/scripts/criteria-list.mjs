// A ticket's acceptance criteria, read from its body: the template's
// `- Acceptance criteria:` checklist, or the checkboxes under an `Acceptance
// criteria` heading. criteria-audit.mjs and unit-review.mjs both read them;
// criteria-audit.mjs re-exports these for its other importers. The heading
// reader also accepts numbered boxes with an explicit criterion ID. Criteria
// are returned in source order, so reading a previously skipped box can shift
// later generated IDs. Other criteria-looking boxes that the reader cannot
// interpret are reported, including unsupported list forms and positions.
// The criteria audit reads through auditedCriteria, which adds to
// these boxes their own ids (AC-6a, bold or not), the lines nested under them,
// and a ticket's numbered or plain bullet list when it has no boxes, and reports what it cannot
// read there (a line inside the list or a stray lettered box); the readers
// above keep their outputs.

import { proseLines } from "../../../shared/markdown-lines.mjs";
import { readFileSync } from "node:fs";
import { workItem } from "../../vibe/scripts/tracker-key.mjs";

const CRITERIA_START = /^\s*-\s*Acceptance criteria:\s*$/;
const CRITERIA_HEADING = /^(#{1,6})\s+Acceptance criteria\b/i;
const REVIEW_CRITERIA_ALIAS = /^#{1,6}\s+(?:Scope and Acceptance criteria|Done when)\b/i;
/** Review context also recognizes template markers that differ only in case. */
export const REVIEW_CRITERIA_START = new RegExp(CRITERIA_START, "i");
/** Review context accepts alternate headings without changing the criteria IDs used by the gates. */
export const isReviewCriteriaHeading = line => CRITERIA_HEADING.test(line) || REVIEW_CRITERIA_ALIAS.test(line);
const HEADING = /^(#{1,6})\s/;
const CHECKBOX = /^\s+-\s*\[([ xX])\]\s*(\S.*)$/;
// Ordered boxes are read at the heading level. Indented ordered examples still need an explicit criterion.
const TOP_CHECKBOX = /^\s*[-*]\s*\[([ xX])\]\s*(\S.*)$/;
const NUMBERED_CHECKBOX = /^ {0,3}\d+[.)]\s+\[([ xX])\]\s+(?=(?:\*\*)?(?:AC-\d+|[A-Z]+\d+)(?:[a-z])?(?:\*\*|:|\s))(\S.*)$/;
// Any list marker: -, *, + or an ordered 1. or 1). A box in a form the sections do not read is reported, never dropped.
const ANY_CHECKBOX = /^\s*(?:[-*+]|\d+[.)])\s*\[([ xX])\]\s*(\S.*)$/;
const LIST_LABEL = /^\s*[-*]\s+([^[\s].*?):\s*$/;
const NAMES_CRITERIA = /\bcriteri(?:a|on)\b/i;
const LEADS_WITH_ID = /^AC-\d+\b/;

// An unboxed numbered item at the start of a line: its number, an optional letter (6a) and its text.
const NUMBERED_ITEM = /^(\d+)([a-z]?)[.)]\s+(?!\[[ xX]\])(\S.*)/;
// A criterion's own id at the start of its text, as written and bold or not: AC-6a, AC-6A, AC-6, 6a. or 6).
const OWN_ID = /^(?:\*\*)?(?:AC-(\d+[a-zA-Z]?)(?![\w-])|(\d+[a-zA-Z]?)[.)](?=[\s*]))/;
// The audit's numbered item: up to three spaces in, a letter of either case kept as written (2A. is AC-2A).
const AUDIT_ITEM = /^ {0,3}(\d+)([a-zA-Z]?)[.)]\s+(?!\[[ xX]\])(\S.*)/;
// A bullet up to one space in that is not a box; a deeper one belongs to the bullet above it.
const PLAIN_BULLET = /^ ?[-*+]\s+(?!\[[ xX]\])(\S.*)/;
// A line that starts its own list item, so it never continues the item above it.
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)]|[a-zA-Z][.)])(?:\s|$)/;
// A box outside the sections whose text leads with a criterion id, lettered or bold included.
const LEADS_WITH_OWN_ID = /^(?:\*\*)?AC-\d+/;

/**
 * The visible lines in each acceptance criteria section as `[line, boundary, index]`.
 * A boundary is "subheading" inside a section or "section" at its closing heading.
 */
function* criteriaSectionLines(lines) {
  let level = 0;
  for (const [index, line] of lines) {
    const heading = HEADING.exec(line);
    if (heading) {
      const depth = heading[1].length;
      if (level) yield [line, depth <= level ? "section" : "subheading", index];
      if (depth <= level) level = 0;
      if (!level && CRITERIA_HEADING.test(line)) level = depth;
    } else if (level) yield [line, null, index];
  }
}

/** Ordered, unboxed acceptance items in the ticket body's dedicated Markdown section. */
export function numberedCriteriaIds(ticket, lines = proseLines(ticket)) {
  const ids = new Set();
  for (const [line, heading] of criteriaSectionLines(lines)) {
    const item = heading ? null : NUMBERED_ITEM.exec(line);
    if (item && !item[2]) ids.add("AC-" + (ids.size + 1));
  }
  return ids;
}

/**
 * The numbered items under the ticket's `Acceptance criteria` headings, each with its own id as written (AC-6a for
 * `6a.`, AC-2A for `2A.`) and its text, and the lines inside the list it does not read. An item may sit up to three
 * spaces in. Its text takes the indented lines below it and an unindented line right after it that starts no list item.
 * A numbered line indented to the item's content column or past it is nested in that item. Lines already consumed by
 * the checkbox reader are skipped. Any other line after an item and before the next one (a bullet, an `a.` line,
 * a paragraph between items) is unread, even across subheadings. At the end of the section or ticket, held list
 * markers before trailing prose are unread. A paragraph after the last item ends the list silently.
 */
function numberedCriteria(ticket, checkboxLines) {
  const items = [];
  const unread = [];
  let open = null;
  let pending = [];
  let previous = "";
  // At the end of a section, only held list markers before trailing prose are unread.
  const close = () => {
    const end = pending.findIndex((held) => !LIST_MARKER.test(held));
    if (items.length) unread.push(...(end < 0 ? pending : pending.slice(0, end)));
    [open, pending] = [null, []];
  };
  for (const [raw, boundary, index] of criteriaSectionLines(proseLines(ticket))) {
    if (boundary) {
      previous = "";
      if (boundary === "section") close();
      else open = null;
      continue;
    }
    if (checkboxLines.has(index)) continue;
    const line = raw.trimEnd();
    const indent = line.length - line.trimStart().length;
    const item = AUDIT_ITEM.exec(line);
    if (item && !(open && indent >= open.column)) {
      if (items.length) unread.push(...pending);
      pending = [];
      items.push(open = { id: `AC-${item[1]}${item[2]}`, parts: [item[3]], column: line.length - item[3].length });
    } else if (line !== "") {
      if (open && (/^\s/.test(line) || (previous !== "" && !LIST_MARKER.test(line)))) open.parts.push(line.trim());
      else if (items.length) [open, pending] = [null, [...pending, line.trim()]];
    }
    previous = line;
  }
  close();
  return { items: items.map(({ id, parts }) => ({ id, text: parts.join(" ") })), unread };
}

/**
 * The plain bullets under the ticket's `Acceptance criteria` headings, for a ticket with neither boxes nor numbered
 * items: each keeps its own id or takes its position, and its text takes the lines indented under it.
 */
function bulletCriteria(ticket) {
  const items = [];
  let open = null;
  for (const [line, boundary] of criteriaSectionLines(proseLines(ticket))) {
    const bullet = boundary ? null : PLAIN_BULLET.exec(line);
    if (bullet) items.push(open = [bullet[1].trim()]);
    else if (boundary || /^\S/.test(line)) open = null;
    else if (open && line.trim()) open.push(line.trim());
  }
  return items.map((parts, index) => {
    const own = OWN_ID.exec(parts[0]);
    return { id: `AC-${own ? own[1] ?? own[2] : index + 1}`, text: parts.join(" ") };
  });
}

/** The problem for checkboxes under `name` that read as criteria but that the reader does not read. */
const unreadBoxesProblem = (name) => `the ticket has checkboxes under "${name}" that read as acceptance criteria in a form or place this audit does not read; write each as a "- [ ]" box directly in the "Acceptance criteria" section or the "- Acceptance criteria:" list`;

/**
 * The criteria the criteria audit reads, and the problems with them. Each box keeps an explicit id (AC-6, 6a.) or
 * uses its position when unlabelled. Its text includes the lines it owns. With no box read, the numbered items under an `Acceptance criteria`
 * heading, each with its own id, and with neither, its plain bullets. Unread boxes, numbered items beside read boxes and an id given twice are problems, so
 * nothing is dropped silently.
 */
export function auditedCriteria(ticket) {
  const problems = unreadCriteriaProblems(ticket);
  const lines = ticket.split(/\r\n|\n|\r/);
  const all = checkboxes(ticket);
  // A stray box leading with a lettered or bold id is reported here; the other gates' reader is unchanged.
  for (const box of all) {
    if (!box.read && !NAMES_CRITERIA.test(box.under) && !LEADS_WITH_ID.test(box.text) && LEADS_WITH_OWN_ID.test(box.text)) problems.push(unreadBoxesProblem(box.under));
  }
  const boxes = all.filter((box) => box.read).map((box) => ({ ...box, nested: nestedLines(lines, box.line) }));
  const checkboxLines = new Set(boxes.flatMap((box) => [box.line, ...box.nested.map(([index]) => index)]));
  const { items: numbered, unread } = numberedCriteria(ticket, checkboxLines);
  let criteria = numbered.length || boxes.length ? numbered : bulletCriteria(ticket);
  if (boxes.length) {
    criteria = boxes.map((box, index) => {
      const own = OWN_ID.exec(box.text);
      const id = `AC-${own ? own[1] ?? own[2] : index + 1}`;
      return { id, text: [box.text, ...box.nested.map(([, line]) => line)].join(" ") };
    });
    if (numbered.length) problems.push("the ticket has numbered items beside the checkboxes of its acceptance criteria, and this audit reads only the checkboxes; write every criterion in one list form");
  } else {
    for (const line of unread) problems.push(`the ticket has a line in its acceptance criteria list that this audit does not read: "${line}"; indent it under its criterion or give it its own number`);
  }
  const seen = new Set();
  for (const { id } of criteria) {
    if (seen.has(id)) problems.push(`the ticket lists criterion ${id} more than once; give each criterion its own id`);
    seen.add(id);
  }
  return { criteria, problems: [...new Set(problems)] };
}

/**
 * Indexed lines nested under the box on line `at`, as `[index, text]`. A heading or a line at or left of the
 * marker ends the box. A nested box owns its own lines, so the parent resumes after the child.
 */
function nestedLines(lines, at) {
  const indent = (text) => text.length - text.trimStart().length;
  const marker = indent(lines[at]);
  const nested = [];
  let child = null;
  for (let index = at + 1; index < lines.length; index++) {
    const line = lines[index].trimEnd();
    if (line === "") continue;
    if (indent(line) <= marker || HEADING.test(line)) break;
    // The shallowest nested box owns the lines below it, so a grandchild's lines are never read into the parent.
    if (ANY_CHECKBOX.test(line)) child = child === null ? indent(line) : Math.min(child, indent(line));
    else if (child !== null && indent(line) > child) continue;
    else {
      child = null;
      nested.push([index, line.trim()]);
    }
  }
  return nested;
}

/** Ignore examples and hidden comments in cited ticket or PR text. */
export function visibleMarkdownLines(body) {
  const lines = [];
  let fence = "";
  for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
    } else if (!fence) lines.push(line);
  }
  return lines;
}

/** The ticket's acceptance criteria as AC-n ids with their text. Review briefs can opt into alternate headings. */
export function ticketCriteria(ticket, options) {
  return readCriteria(ticket, options).map(({ id, text }) => ({ id, text }));
}

/**
 * The acceptance criteria with whether each box is checked: the template's
 * `- Acceptance criteria:` list, or the checkboxes under an `Acceptance
 * criteria` heading up to the next heading of the same or a higher level.
 */
export function criteriaStates(ticket) {
  return readCriteria(ticket);
}

/** Assign positional IDs to the boxes read under the selected ticket format. */
function readCriteria(ticket, options) {
  return checkboxes(ticket, options).filter((box) => box.read).map((box, index) => ({ id: `AC-${index + 1}`, text: box.text, checked: box.checked }));
}

/**
 * One problem per section, heading or list label holding checkboxes that read as acceptance criteria but that the
 * reader does not read: a box inside a criteria section in a form or position it does not read (filed under that
 * section), or a box elsewhere whose heading or label names criteria or whose text leads with a criterion id.
 */
export function unreadCriteriaProblems(ticket) {
  const under = checkboxStates(ticket).filter((box) => box.reportedUnder !== null).map((box) => box.reportedUnder);
  return [...new Set(under)].map(unreadBoxesProblem);
}

/**
 * Every checkbox-shaped line of the ticket, in order: its text, whether it is checked, whether the reader reads it,
 * and the name it is reported under when it is not read but reads as a criterion (null otherwise). Every line inside
 * a criteria section is either read or reported.
 */
export function checkboxStates(ticket) {
  return checkboxes(ticket).map(({ text, checked, read, under }) => ({
    text, checked, read, reportedUnder: !read && (NAMES_CRITERIA.test(under) || LEADS_WITH_ID.test(text)) ? under : null,
  }));
}

/**
 * Every checkbox of the ticket: whether the criteria sections hold it, and the name it is filed under. Reading
 * (`inList`, `headingLevel`) is unchanged from before the report rule, so ids do not move. Reporting uses one
 * criteria section rule for both forms, closing only where that is unambiguous: a criteria heading's section stays
 * open, at its outermost level, through deeper headings (a nested criteria heading included) and closes at a
 * same-or-shallower heading; the template list's section stays open while the list still reads, through every
 * line indented deeper than its `- Acceptance criteria:` line and through headings deeper than the one the list sits
 * under, and closes at a same-or-shallower heading, at another line at or left of that line, or at a checkbox left
 * of it (a checkbox at its column stays in, since list items may sit there). So a box under any label nested in the list is reported, never dropped; a sibling section indented
 * deeper than the list line is reported too (an accepted over-report: orchestrator decision, 2026-11-18). An unread
 * box inside either section is filed under it.
 */
function checkboxes(ticket, { forReview = false } = {}) {
  const found = [];
  let inList = false;
  let headingLevel = 0;
  let headingName = "the top of the ticket";
  let label = null;
  // The open criteria section reports are filed under: a heading's outermost level and name, or the template list's indent.
  let sectionLevel = 0;
  let sectionName = null;
  let listIndent = null;
  // The level of the heading the template list sits under (0 for none): a deeper heading keeps the list's section open.
  let lastHeadingLevel = 0;
  let listHeadingLevel = 0;
  const indentOf = (text) => text.length - text.trimStart().length;
  const lines = forReview ? proseLines(ticket) : ticket.split("\n").entries();
  const listStart = forReview ? REVIEW_CRITERIA_START : CRITERIA_START;
  for (const [at, line] of lines) {
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      const name = line.slice(level).trim();
      inList = false;
      if (!(listIndent !== null && listHeadingLevel && level > listHeadingLevel)) listIndent = null;
      lastHeadingLevel = level;
      const criteriaHeading = forReview ? isReviewCriteriaHeading(line) : CRITERIA_HEADING.test(line);
      headingLevel = criteriaHeading ? level : headingLevel && level > headingLevel ? headingLevel : 0;
      if (!(sectionLevel && level > sectionLevel)) [sectionLevel, sectionName] = criteriaHeading ? [level, name] : [0, null];
      headingName = name;
      label = null;
      continue;
    }
    if (listStart.test(line)) {
      inList = true;
      // A list that starts inside an open list section (under a deeper heading or deeper indent) keeps that section's
      // outermost heading level and indent, so the outer section still closes only where it would have.
      const outer = listIndent !== null;
      listIndent = outer ? Math.min(listIndent, indentOf(line)) : indentOf(line);
      listHeadingLevel = outer && listHeadingLevel ? Math.min(listHeadingLevel, lastHeadingLevel) : lastHeadingLevel;
      continue;
    }
    const item = inList ? CHECKBOX.exec(line) : headingLevel ? TOP_CHECKBOX.exec(line) ?? NUMBERED_CHECKBOX.exec(line) : null;
    if (item) {
      found.push({ read: true, text: item[2], checked: item[1] !== " ", line: at });
      continue;
    }
    // Whether the list was still being read when this line began: a box on the line that ends the reading is in it.
    const reading = inList;
    // A line at or left of the `- Acceptance criteria:` line closes the list; a checkbox only when it is left of it,
    // since list items may sit at that line's column.
    if (listIndent !== null && line.trim() !== "" && indentOf(line) < listIndent + (ANY_CHECKBOX.test(line) ? 0 : 1)) listIndent = null;
    if (inList && line.trim() !== "" && !/^\s{4,}\S/.test(line)) inList = false;
    const stray = ANY_CHECKBOX.exec(line);
    const section = sectionLevel ? sectionName : listIndent !== null || reading ? "Acceptance criteria" : null;
    if (stray) found.push({ read: false, text: stray[2], checked: stray[1] !== " ", under: section ?? label ?? headingName });
    else if (LIST_LABEL.test(line)) label = LIST_LABEL.exec(line)[1];
    else if (/^\S/.test(line)) label = null;
  }
  return found;
}

/** The criterion ids of a ticket body and the `<slug>=<body>` files of the members the session recorded, as the criteria audit names them. */
export function bodyCriteriaIds(ticket, members, recorded, read) {
  const own = ticket ? auditedCriteria(read(ticket)).criteria : [];
  return new Set([...own, ...memberCriteria(members.filter((entry) => recorded.includes(entry.slice(0, entry.indexOf("=")))), [], read).criteria].map(({ id }) => id));
}

/** Each member ticket's criteria as <slug>:AC-n (auditedCriteria), and the recorded members that have no body. */
export function memberCriteria(members, recorded = [], read = file => readFileSync(file, "utf8")) {
  const problems = [];
  const criteria = [];
  const given = new Set();
  for (const entry of members) {
    const at = entry.indexOf("=");
    const slug = entry.slice(0, at);
    if (at <= 0 || !workItem().test(slug)) throw new Error(`--member needs <slug>=<ticket body file>, got ${entry}`);
    given.add(slug);
    const audited = auditedCriteria(read(entry.slice(at + 1)));
    const own = audited.criteria.map(({ id, text }) => ({ id: `${slug}:${id}`, text }));
    if (own.length === 0) problems.push(`member ${slug} has no acceptance criteria checklist`);
    problems.push(...audited.problems.map((problem) => `member ${slug}: ${problem}`));
    criteria.push(...own);
  }
  for (const slug of recorded) if (!given.has(slug)) problems.push(`member ${slug} is recorded on the session but has no --member body; its criteria are not audited`);
  return { criteria, problems };
}
