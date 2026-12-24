#!/usr/bin/env node
// Every ruling made during the work reaches the ticket, with the acceptance
// criteria it amends. Rulings once lived only in chat, QA records and review
// threads, so a later audit against the written criteria reported deliberate
// changes as misses.
//
// Usage: rulings-check.mjs --ticket <ticket body .md> --record <QA record or resume log> [--record <file>]... [--criteria-before <earlier body>]
//        rulings-check.mjs --program <rulings.md> --record <orchestrator transcript or QA record> [--record <file>]...
//        rulings-check.mjs --plan <the tracker's plan document JSON> [--plan-body <its latest version text>] [--plan ...]
//        rulings-check.mjs --ruling <file with the cited ruling's words> --scope <ticket slug>[,<PRD slug>]
//        rulings-check.mjs --sequencing <candidate rulings.md> [--pr-tickets <PR-number-to-ticket JSON>]
//        rulings-check.mjs --record-sequencing <candidate ruling> --program <rulings.md>
//          --links <confirmed BLOCKS links JSON> [--pr-tickets <PR-number-to-ticket JSON>]
//        rulings-check.mjs --record-answer --program <rulings.md> --date <YYYY-MM-DD> --source <channel: locator>
//          --question <recorded question> --answer <verbatim answer> [--operator <configured name>]
//        rulings-check.mjs --lookup --orch-dir <program> --action review|worker|retry|claim --target <ticket or writer> --query <words>
//        rulings-check.mjs --require --orch-dir <program> --action review|worker|retry --target <name>[,<name>] [--launch <what>] [--worktree <checkout>]
//
// `--lookup` prints every matching program, standing and repo-memory ruling with its source line and writes the
// dated lookup receipt. Shell launchers call `--require` to do a fresh lookup (exit 3 on refusal).
// lib/fleet-orchestrator/scripts/rulings-lookup.mjs holds both.
//
// A ruling in a record is a line `Ruling <anything>: <decision>` (the resume
// log's `- Ruling (operator): ...`, or the same line in a QA record). The
// ticket's Scope and acceptance criteria section carries each one as
// `- Ruling <date> (<who>): "<decision>"; amends: <criteria, or none>`. Prints
// {"ok","problems"} and records a warning when a record's ruling is missing from the
// ticket or a ticket ruling names no amended criteria. With
// `--criteria-before`, every acceptance criterion of the earlier ticket body
// that the ticket no longer carries word for word needs a ticket ruling that
// amends it by its earlier id: an agent once reworded a human's "reject moves
// beyond four levels" to "display-only" to match its code.
//
// A plan with no human approver (`approverId` null; vibe sets a plan document's status
// but never its approver) is not a ruling, so each exclusion in it must cite
// a human source: a ticket AC (`<slug> AC-<n>`), a PRD, an operator ruling, or
// a plan approved by a named human. An exclusion is an item on an
// Out-of-scope, Non-goals, Excluded, Deferred, Descoped, Obsolete or Not covered line, a
// GAP line, a bullet under such a heading, or a clause saying out of scope,
// outside this scope, not covered, deferred, descoped or obsolete. An APPROVED
// or EXECUTED plan with no approver must also carry the self-approved marker
// session-plan.mjs renders. A writer once skipped
// two tickets on an uncited Out-of-scope line of a plan vibe itself had set to
// APPROVED, against a direct instruction to build them.
//
// A ruling cited to close, narrow or skip a ticket covers it only when the
// ruling names that ticket or its PRD (`--ruling` with `--scope`): rollout
// tickets were once closed DONE on a ruling about a different surface.

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { issueKey, requirementsKey, trackerKey } from "../../vibe/scripts/tracker-key.mjs";
import { criteriaStates, visibleMarkdownLines } from "./criteria-list.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { lookupLines, lookupRulings, requireLaunchRulings } from "../../../lib/fleet-orchestrator/scripts/rulings-lookup.mjs";
import { parseRulingRecords, unreadRulings } from "../../../lib/fleet-orchestrator/scripts/ruling-records.mjs";
import { deferredPolicyAdvisory } from "../../../lib/vibe/scripts/policy-advisory-deferred.mjs";
import { recordedOperatorName } from "../../../lib/vibe/scripts/session-record.mjs";

const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const RECORD_RULING = /^\s*[-*]?\s*Ruling\b(?:[^:\n]*\([^\n)]*\)|[^:\n]*):\s*(.+?)\s*$/gm;
const TICKET_RULING = /^\s*[-*]\s*Ruling\b(?:[^:\n]*\([^\n)]*\)|[^:\n]*):\s*(.+?)\s*$/gm;
const AMENDS = /;\s*amends:\s*(\S.*)$/;
const PROGRAM_RULING = /^\s*[-*]\s*Ruling\s+(\d{4}-\d{2}-\d{2})\s+\((operator message|AskUserQuestion|ticket):\s*(\S.*?)\):\s*(\S.*)$/gm;
const SEQUENCING_RELATION = /^(.*?)\b(?:waits?\s+(?:until|on|for)|follows?|is\s+blocked\s+by)\b(.*)$/i;
// The bound tracker's issue key (tracker-key.mjs); these checks run only with a tracker bound.
const relationPartyReference = () => new RegExp(String.raw`^\s*(?:the\s+)?(?:\b${issueKey()}\b|#\d+\b)`, "i");
const objectContext = () => new RegExp(String.raw`(?:;|,\s*(?:per|see|for|because|since|as)\b|\s+(?:per|see|for|because|since|as)\s+(?=${issueKey()}\b|#\d+\b))`, "i");
const ticketReference = () => new RegExp(String.raw`\b${issueKey()}\b`, "gi");
const PULL_REQUEST_REFERENCE = /#(\d+)\b/g;

const EXCLUSION_LABEL = /^\s*(?:[-*]\s+)?(?:\[[ xX]\]\s*)?\**\s*(out[- ]of[- ]scope|non-?goals?|excluded|exclusions?|deferred|descoped|obsolete|not covered|GAP(?:-\d+)?)\s*\**\s*:\s*\**\s*(.*)$/i;
const EXCLUSION_HEADING = /^#{2,6}\s+(?:out[- ]of[- ]scope|non-?goals?|excluded|exclusions|deferred|descoped|obsolete|not covered|gaps?)\b/i;
const EXCLUSION_PHRASE = /\b(?:out[- ]of[- ]scope|outside (?:of )?(?:this|the) (?:\w+ )?scope|not covered|deferred|descoped|obsolete)\b/i;
const humanSource = () => new RegExp(String.raw`\b${requirementsKey()}\b|\b${trackerKey()}\s+AC-?\d+\b|\bacceptance criteri(?:on|a)\b|\boperator\b|\brulings?\b|\bruled\b|\bapproved by\b`, "i");
const SELF_APPROVED = /^>\s*Self-approved:/m;
const ENTRY_START = /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s/;
const DECISION_ENTRY = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?\**Decision\b[^:\n]*:/;
const RULING_ENTRY = /^\s*(?:[-*+]\s+)?Ruling\b/;
const CRITERION_ID = /\bAC-\d+\b/;
const TRADE_LABEL = /(?:^|[\s(;,])(?:accepted\s+(?:costs?|trade-?offs?|gaps?|risks?)|deliberately\s+not\s+(?:fixed|built))(?=\s*[:)])/i;
const KNOWN_GAP_ON_CRITERION = /\bAC-\d+\b[^\n]*\bknown\s+gaps?\b|\bknown\s+gaps?\b[^\n]*\bAC-\d+\b/i;
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”/g;
const INLINE_CODE_SPAN = /`[^`\n]*`/g;
const SOURCED_RULING = /^\s*[-*]?\s*Ruling\s+(?:(\d{4}-\d{2}-\d{2})\s+)?\(([^)\n]+)\):\s*(\S.*?)\s*$/gm;
const DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const MIN_PARTIAL_QUOTE_WORDS = 3;
const NOTHING = /^(?:none|nothing|n\/a|-)\.?$/i;

/** The exclusions in a plan body that cite no human source. */
export function uncitedExclusions(body) {
  const uncited = [];
  let underHeading = false;
  for (const line of body.split("\n")) {
    if (/^#{1,6}\s/.test(line)) {
      underHeading = EXCLUSION_HEADING.test(line);
      continue;
    }
    const label = EXCLUSION_LABEL.exec(line);
    let items = [];
    if (label) {
      items = /^GAP/i.test(label[1]) ? [label[2]] : splitItems(label[2]);
    } else if (underHeading && /^\s*[-*]\s+/.test(line)) {
      items = splitItems(line.replace(/^\s*[-*]\s+(?:\[[ xX]\]\s*)?/, ""));
    } else {
      const prose = withoutQuotedCitations(line);
      if (EXCLUSION_PHRASE.test(prose)) {
        items = prose.split(/[|;]/).filter((clause) => EXCLUSION_PHRASE.test(clause));
      }
    }
    for (const item of items.map((text) => text.trim().replace(/^\*+|\*+$/g, "").trim()).filter(Boolean)) {
      if (!NOTHING.test(item) && !humanSource().test(item)) uncited.push(item);
    }
  }
  return uncited;
}

/** Remove quoted references such as test titles, while retaining operative quoted scope prose. */
function withoutQuotedCitations(line) {
  return line.replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, (quoted, offset, input) => {
    if (quoted.startsWith("`")) return "";
    const before = input.slice(0, offset);
    const after = input.slice(offset + quoted.length);
    const citationNoun = /^(?:\s|[,;:()])*(?:test|case|criterion|citation|title|heading|label|message|error|command|line|comment|phrase|string|copy)\b/i;
    const citationCue = /\b(?:called|named|titled|quoted?|citation|test)\s*$/i;
    return citationNoun.test(after) || citationCue.test(before) ? "" : quoted;
  });
}

/** Items of a list line; a trailing citation clause ("..., per operator ruling") stays with its item. */
function splitItems(text) {
  const items = [];
  for (const part of text.split(new RegExp(String.raw`;\s*|,\s*(?:and\s+)?|\s+and\s+(?=${trackerKey()})`))) {
    if (items.length > 0 && /^\s*(?:\(|per\b|source\b|see\b|as ruled\b|ruled\b|approved by\b)/i.test(part)) items[items.length - 1] += `, ${part}`;
    else items.push(part);
  }
  return items;
}

/** Problems with a plan read from the tracker: uncited exclusions in a plan no human approved. */
export function planProblems(doc, body = doc?.version?.content) {
  const name = doc?.slug ?? "plan";
  if (doc?.approverId) return [];
  if (typeof body !== "string" || (body === doc?.version?.content && doc?.version?.contentTruncated)) {
    return [`${name}: pass its full latest version text with --plan-body`];
  }
  const unmarked = ["APPROVED", "EXECUTED"].includes(doc?.status) && !SELF_APPROVED.test(body)
    ? [`${name} is ${doc.status} with no human approver and is not marked self-approved; publish it from session-plan.mjs, which renders the marker, or have a human approve it`]
    : [];
  return [...unmarked, ...uncitedExclusions(body).map((item) =>
    `${name} is ${doc?.status ?? "unapproved"} with no human approver, so its exclusion "${item.slice(0, 160)}" is not a ruling; cite a ticket AC, PRD or operator ruling for it, or build it or escalate it`)];
}

function normalize(text) {
  return text.replace(/["“”']/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

// Match the terms that identify the decision, ignoring ordinary question framing.
const QUESTION_FRAMING = new Set(("a an and are as at be been being by can could did do does for from had has have how i if in into is it its may me my of on or our should that the their them then there these they this those to us was we were what when whether which who why will with would you your new fact rule satisfy satisfies count required use using change tell know please need want show happen happens").split(" "));

function decisionTerms(text) {
  return new Set((normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1 && !QUESTION_FRAMING.has(word))
    .map(word => word.replace(/(?:ing|s)$/u, "")));
}

/** Match a decision's literal wording or related terms within a single clause. */
export function rulingDecisionMatcher(subject) {
  const words = [...decisionTerms(subject)];
  const literal = normalize(subject).replace(/^[\s.,:;!?]+|[\s.,:;!?]+$/g, "");
  return (decision) => {
    const body = decision.replace(AMENDS, "");
    return (literal && normalize(body).includes(literal)) || body.split(/;|[.!?]\s/u).some(clause => {
      const terms = decisionTerms(clause);
      return terms.has(words[0]) && words.filter(word => terms.has(word)).length >= Math.max(2, Math.ceil(words.length / 2));
    });
  };
}

/** Find prior decisions in ticket records and in the program's parsed rulings. */
export function questionRulings(question, records, newFact = "", programRulings = []) {
  const namedFact = newFact.trim().replace(/[.!?]$/, "");
  const offset = namedFact ? question.toLowerCase().indexOf(namedFact.toLowerCase()) : -1;
  const subject = offset < 0 ? question : question.slice(0, offset) + question.slice(offset + namedFact.length);
  const matchesDecision = rulingDecisionMatcher(subject);
  const matches = new Set(programRulings.filter(({ decision }) => matchesDecision(decision)).map(({ text }) => text));
  for (const record of records) {
    for (const match of record.matchAll(RECORD_RULING)) {
      const line = match[0].trim();
      if (/\(orchestrator\b/i.test(line)) continue;
      if (matchesDecision(match[1])) matches.add(line);
    }
  }
  const rulings = [...matches];
  if (offset >= 0 && decisionTerms(subject).size === 0) return { allowed: false, rulings };
  if (!rulings.length) return { allowed: true, rulings };
  const factWords = decisionTerms(newFact);
  const known = decisionTerms(rulings.join("\n"));
  const uncovered = offset >= 0 && factWords.size >= 3 && [...factWords].filter(word => !known.has(word)).length >= 2;
  return { allowed: uncovered, rulings };
}

/** The decisions recorded in a QA record or resume log. */
export function recordRulings(text) {
  return [...text.matchAll(RECORD_RULING)].map((match) => match[1]);
}

/** Problems between the rulings in `records` and the ticket body. */
export function rulingProblems(ticket, records) {
  const entries = [...ticket.matchAll(TICKET_RULING)].map((match) => match[1]);
  const problems = entries.filter((entry) => !AMENDS.test(entry))
    .map((entry) => `ticket ruling "${entry}" names no amended criteria; end it with "; amends: <criteria, or none>"`);
  const decisions = entries.map((entry) => normalize(entry.replace(AMENDS, "")));
  for (const ruling of records.flatMap(recordRulings)) {
    if (!decisions.some((decision) => decision.includes(normalize(ruling)))) {
      problems.push(`ruling "${ruling}" is not on the ticket; add it under Scope and acceptance criteria as - Ruling <date> (<who>): "<decision>"; amends: <criteria>`);
    }
  }
  return problems;
}

/** Criteria of `before` reworded or dropped in `ticket` that no ticket ruling amends by id. */
export function criteriaChangeProblems(before, ticket) {
  const now = new Set(criteriaStates(ticket).map((criterion) => normalize(criterion.text)));
  const amended = new Set([...ticket.matchAll(TICKET_RULING)]
    .flatMap((match) => AMENDS.exec(match[1])?.[1].match(/\bAC-\d+\b/g) ?? []));
  return criteriaStates(before)
    .filter((criterion) => !now.has(normalize(criterion.text)) && !amended.has(criterion.id))
    .map((criterion) => `${criterion.id} "${criterion.text.slice(0, 120)}" was reworded or dropped with no ticket ruling amending ${criterion.id}; restore it, or add - Ruling <date> (<who>): "<decision>"; amends: ${criterion.id} from a human source`);
}

/**
 * Whether a ruling's words name one of the slugs it is applied to. With `exact`, only the whole id counts: a following
 * hyphen or dot segment (`BR-8-01`, `BR-8.1` for `BR-8`) is another id, while a sentence-ending period still matches.
 */
export function rulingNamesScope(text, slugs, { exact = false } = {}) {
  const after = exact ? String.raw`(?![0-9]|[-.][A-Za-z0-9])` : "(?![0-9])";
  return slugs.filter(Boolean).some((slug) => new RegExp(`(?:^|[^A-Za-z0-9-])${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${after}`, "i").test(text));
}

/** Verify an exact quoted operator decision whose scoped subject is this work item. */
export function exactOperatorRuling(program, { quote, source, ticket }) {
  if (typeof quote !== "string" || typeof source !== "string" || !quote.trim() || !source.trim() || !ticket) return false;
  return [...String(program ?? "").matchAll(PROGRAM_RULING)].some(([, date, kind, reference, decision]) => {
    const citation = `${date} (${kind}: ${reference})`;
    const words = [...decision.matchAll(/"([^"\n]+)"|“([^”\n]+)”/g)].map((match) => match[1] ?? match[2]);
    return kind !== "ticket" && citation === source && words.includes(quote)
      && rulingNamesScope(reference, [ticket]);
  });
}

const AFFIRMATIVE_ANSWER = /^(?:yes|approved)[.!]?$/i;
const SEPARATION = /\b(?:separat(?:e|ely|ing|ion)|split(?:ting)?)\b/i;

/** Return the question lead and selected option from an unambiguous, sequential numbered exchange. */
export function readNumberedRulingOption(question, answer) {
  if (!/^[1-9]\d*$/.test(answer)) return null;
  const sequential = (found) => found.length >= 2 && found.every((option, index) => Number(option[1]) === index + 1);
  let options = [...question.matchAll(/(?:^|\s)([1-9]\d*)\)\s+/g)];
  if (!sequential(options)) options = [...question.matchAll(/(?:^|[?:;.]\s+)([1-9]\d*)\s+(?=[A-Za-z])/g)];
  if (!sequential(options)) return null;
  const index = Number(answer) - 1;
  const option = options[index];
  if (!option) return null;
  return {
    prompt: question.slice(0, options[0].index),
    selected: question.slice(option.index + option[0].length, options[index + 1]?.index).trim(),
  };
}

/** Apply the board's separation policy to the selected option and question lead. */
function numberedSeparationScope(question, answer) {
  const choice = readNumberedRulingOption(question, answer);
  if (!choice) return null;
  const { prompt, selected } = choice;
  const describesSeparation = (text) => SEPARATION.test(text) || (/\bin parallel\b/i.test(text) && /\b(?:own|different) branch\b/i.test(text));
  const ownDelivery = /\b(?:own|separate|small)\s+(?:(?:small|own)\s+)?(?:PR|pull request|branch)\b/i.test(selected);
  if (/^(?:no|never|reject|decline)\b/i.test(selected) ||
      /\b(?:serial|sequential(?:ly)?|together|(?:one|single|same) writer|same branch|not|never|don['’]t)\b/i.test(selected)) return null;
  const agrees = /^(?:yes|approved)\b/i.test(selected);
  const directs = /^(?:please\s+)?(?:separate|split|run in parallel|keep .+? in parallel)\b/i.test(selected);
  const approves = (agrees && describesSeparation(prompt) && !/\b(?:not|never|without)\b/i.test(prompt)) ||
    ((agrees || directs) && describesSeparation(selected)) || ownDelivery;
  return approves ? `${prompt}\n${selected}` : null;
}

/** Locate the program's exact quoted operator decision and its ticket scope. Operational notes cannot authorize a split. */
export function separationRuling(program, reason, tickets) {
  for (const match of visibleMarkdownLines(program).join("\n").matchAll(PROGRAM_RULING)) {
    const [, date, channel, source, decision] = match;
    if (channel === "ticket" || isAgentAttribution(source)) continue;
    const exchange = recordedExchange(decision);
    if (exchange) {
      const { quote, question } = exchange;
      if (quote !== reason) continue;
      const affirmative = AFFIRMATIVE_ANSWER.test(quote.trim()) || /^(?:yes[,.!]?\s+)?(?:please\s+)?(?:separate|split)\b/i.test(quote.trim());
      const numbered = numberedSeparationScope(question, quote.trim());
      const scope = numbered && readOperatorRuling(match[0].trimStart()).ruling ? numbered : affirmative && SEPARATION.test(question) ? question : null;
      if (scope && tickets.length && tickets.every(ticket => rulingNamesScope(scope, [ticket], { exact: true }))) {
        return { date, channel, source, decision };
      }
      continue;
    }
    const quoted = /^["“]([^"”]+)["”]/u.exec(decision)?.[1] ?? decision;
    if (quoted === reason && rulingNamesScope(decision, tickets)) return { date, channel, source, decision };
  }
  return null;
}

/** Match an operator answer to a fold naming all added tickets and the existing destination. */
export function foldRuling(program, reason, tickets, destinations) {
  const namesFold = (text, allowPronoun = false) => {
    const fold = /^([\s\S]*?\b(?:fold|folded|folding|add|added|adding|put|putting)\b[\s\S]*?)\b(?:into|to|on)\b\s*(?:(?:the|existing)\s+)*(?:(writer|unit)\s+)?([\w#.-]+)/i.exec(text);
    const matching = fold?.[2] ? [destinations[fold[2].toLowerCase()]] : Object.values(destinations);
    if (!fold || !tickets.length || !rulingNamesScope(fold[3], matching, { exact: true }) || /\b(?:not|never|or)\b/i.test(text)) return false;
    const pronoun = /^\s*(?:yes[,.!]\s+)?(?:please\s+)?(?:fold|add|put)\s+(?:it|them)\s*$/i;
    return (allowPronoun && pronoun.test(fold[1])) || tickets.every(ticket => rulingNamesScope(fold[1], [ticket], { exact: true }));
  };
  const shortAnswer = /^(?:yes[,.!]\s+)?(?:please\s+)?fold(?:\s+(?:it|them))?[.!]?$/i;
  const directive = /^(?:yes[,.!]\s+)?(?:please\s+)?(?:fold|add|put)\b/i;
  for (const line of visibleMarkdownLines(program)) {
    const { ruling } = readOperatorRuling(line);
    if (ruling?.question && ruling.quote === reason && namesFold(ruling.question)) {
      const answer = reason.trim();
      if (AFFIRMATIVE_ANSWER.test(answer) || shortAnswer.test(answer) || (directive.test(answer) && namesFold(answer, true))) return ruling;
    }
  }
  return null;
}

/**
 * The program's quoted operator ruling, with its source, whose decision names `ticket` by its whole id, or null. A ruling
 * copied from a ticket (`ticket:` channel) or one with no quoted words is never the operator's authority for a worker.
 */
export function operatorTicketRuling(program, ticket) {
  for (const match of visibleMarkdownLines(String(program ?? "")).join("\n").matchAll(PROGRAM_RULING)) {
    const [, date, channel, source, decision] = match;
    if (channel === "ticket" || isAgentAttribution(source) || /^["“]Authorize path:/u.test(decision)) continue;
    if (!recordedExchange(decision) && /"[^"\n]+"|“[^”\n]+”/u.test(decision) && rulingNamesScope(decision, [ticket], { exact: true })) {
      return { date, channel, source, decision };
    }
  }
  return null;
}

/** A dated operator ruling line: its channel, its optional source after a colon, and its decision. */
const OPERATOR_RULING = /^\s*[-*]\s*Ruling\s+(\d{4}-\d{2}-\d{2})\s+\((operator message|AskUserQuestion)(?::\s*([^)]*?))?\s*\):\s*(\S.*)$/;
const EXCHANGE = /^Answer: ("(?:[^"\\]|\\.)*"); Question: ("(?:[^"\\]|\\.)*")$/u;
const LOCATOR_CHANNELS = new Set(["chat", "slack", "dm", "email", "call", "meeting"]);
const ZONE = String.raw`(?:Z|[+-]\d{2}:?\d{2})?(?:AM|PM)?(?:CT|CST|CDT|UTC)?`;
const TIME = new RegExp(String.raw`^~?(?:T|\d{4}-\d{2}-\d{2}(?:T\d{1,2}:\d{2}(?::\d{2})?${ZONE})?|T?\d{1,2}:\d{2}(?::\d{2})?${ZONE})$`, "i");
const TIME_SUFFIX = /^(?:AM|PM|CT|CST|CDT|UTC)$/i;
const HOUR_WITH_MERIDIEM = /^~?(?:0?[1-9]|1[0-2])(?:AM|PM)(?:CT|CST|CDT|UTC)?$/i;
const OPERATOR_SOURCE_REFUSAL = "holds words other than the configured operator, a channel word (chat, Slack, DM, email, call, meeting) or a time or date";

/**
 * Whether a ruling's source is the operator's own: nothing, or the configured operator (the whole name or its first
 * word), then channel words and time or date tokens separated by commas or spaces. A zone or AM/PM token counts only
 * right after a time. Any other word (a role, a relay, another name, a ticket) refuses; with no operator configured, so
 * does any name.
 */
function operatorSource(source, operator) {
  const locator = String(source ?? "").replace(/(^|[\s,])(~?(?:0?[1-9]|1[0-2]))\s+([AP]M)(?=$|[\s,])/gi, "$1$2$3");
  const words = locator.split(/[\s,]+/).filter(Boolean);
  const name = String(operator ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const startsWith = (prefix) => prefix.length > 0 && prefix.every((word, index) => words[index]?.toLowerCase() === word);
  let named = 0;
  if (startsWith(name)) named = name.length;
  else if (startsWith(name.slice(0, 1))) named = 1;
  let afterTime = false;
  for (const word of words.slice(named)) {
    if (TIME_SUFFIX.test(word) && afterTime) continue;
    const dateOrTime = TIME.test(word);
    afterTime = (dateOrTime && word.includes(":")) || HOUR_WITH_MERIDIEM.test(word);
    if (!afterTime && !dateOrTime && !LOCATOR_CHANNELS.has(word.toLowerCase())) return false;
  }
  return true;
}

/**
 * One line of a program's rulings index read as an operator ruling: `{ ruling }` for a dated `- Ruling YYYY-MM-DD
 * (operator message|AskUserQuestion[: <source>]): <decision>` entry whose source passes operatorSource and whose
 * decision starts with a nonblank quote, otherwise `{ problem }` naming why it is not one. The first quote mark
 * after the opener must match its delimiter. A terminal carriage return belongs to the file's line ending.
 */
export function readOperatorRuling(line, { operator = null } = {}) {
  const match = OPERATOR_RULING.exec(String(line ?? "").replace(/\r$/, ""));
  const exchange = match ? recordedExchange(match[4]) : null;
  const quoted = match ? /^(?:"([^"“”\r\n]+)"|“([^"“”\r\n]+)”)/u.exec(match[4]) : null;
  const quote = exchange?.quote ?? quoted?.[1] ?? quoted?.[2];
  if (!quote?.trim()) {
    return { problem: "is not an operator ruling (a dated `- Ruling YYYY-MM-DD (operator message|AskUserQuestion[: <the operator>][ <channel and time>]): \"<the operator's words>\"` line)" };
  }
  const [, date, channel, source = "", decision] = match;
  if (!operatorSource(source, operator)) return { problem: `is not an operator ruling: its source "${source}" ${OPERATOR_SOURCE_REFUSAL}` };
  return { ruling: { date, channel, source, decision, quote, ...(exchange ? { question: exchange.question } : {}) } };
}

/** The program ruling that records the operator's exact-head visual QA exception for one of `tickets`, or null. */
export function visualQaException(rulings, tickets, head) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) return null;
  for (const line of String(rulings ?? "").split(/\r?\n/)) {
    const { ruling } = readOperatorRuling(line);
    if (ruling?.decision.endsWith(`visual QA override: ${head}`) &&
        tickets?.some(ticket => rulingNamesScope(ruling.decision.slice(ruling.quote.length + 2), [ticket], { exact: true }))) return line;
  }
  return null;
}

/** Read a ruling from a live ticket body, including dated legacy records with a named chat source. */
export function readRecordedTicketRuling(line, { operator } = {}) {
  const parsed = readOperatorRuling(line, { operator });
  if (parsed.ruling) return parsed;
  const legacy = /^\s*[-*]\s*Ruling\s+([A-Z0-9-]+)\s+(\d{4}-\d{2}-\d{2})\s+\(([^)]+)\):\s*(.+)$/.exec(line);
  if (!legacy || !operator) return parsed;
  const [, , date, source, decision] = legacy;
  const namedSource = source.toLowerCase().startsWith(`${operator.toLowerCase()},`);
  if (!namedSource || !operatorSource(source, operator) || !/\bchat\s+~?\d{1,2}:\d{2}/i.test(source)) return parsed;
  return { ruling: { date, source, quote: decision } };
}

/** Decode only the named answer/question fields of an exchange, keeping either string verbatim. */
function recordedExchange(decision) {
  const match = EXCHANGE.exec(decision);
  if (!match) return null;
  try {
    const quote = JSON.parse(match[1]);
    const question = JSON.parse(match[2]);
    return quote.trim() && question.trim() ? { quote, question } : null;
  } catch { return null; }
}

/** Whether a ruling's attribution names an agent rather than a person. */
export function isAgentAttribution(text) {
  return /\b(?:orchestrator|reviewer|agent|worker|model|system)\b/i.test(text);
}

/** The words of every dated `Ruling` line attributed to a person, across ticket bodies and ruling records. */
export function humanRulingWords(texts) {
  const rulings = [];
  for (const text of texts.filter((value) => typeof value === "string")) {
    for (const match of visibleMarkdownLines(text).join("\n").matchAll(SOURCED_RULING)) {
      if (!(match[1] || DATE.test(match[2])) || !match[2].trim() || isAgentAttribution(match[2])) continue;
      const decision = match[3].replace(AMENDS, "");
      rulings.push({ decision: normalize(decision), quotes: quotedWords(decision) });
    }
  }
  return rulings;
}

/**
 * Body entries that settle an acceptance-criterion reading or record a trade
 * with no quoted human ruling: `{ entry, kind }`, kind `decision`, `trade` or
 * `known-gap`. `sources` are the texts whose dated human `Ruling` lines count
 * (the independent tracker read and the bound program’s rulings).
 */
export function unratifiedSettlements(body, sources = []) {
  const rulings = humanRulingWords(sources);
  const cites = (text) => citesHumanRuling(text, rulings);
  const unratified = [];
  for (const entry of bodyEntries(body)) {
    if (RULING_ENTRY.test(entry)) continue;
    const prose = entry.replace(INLINE_CODE_SPAN, "");
    const trade = TRADE_LABEL.exec(prose);
    if (trade && !cites(prose.slice(trade.index))) unratified.push({ entry, kind: "trade" });
    else if (DECISION_ENTRY.test(prose) && CRITERION_ID.test(prose) && !cites(prose)) unratified.push({ entry, kind: "decision" });
    else if (KNOWN_GAP_ON_CRITERION.test(prose) && !cites(prose)) unratified.push({ entry, kind: "known-gap" });
  }
  return unratified;
}

/** Check a quoted citation against independently recorded, dated human words. */
export function citesHumanRuling(text, rulings) {
  return quotedWords(text).some((quote) => rulings.some((ruling) => ruling.quotes.includes(quote)
    || (quote.split(" ").length >= MIN_PARTIAL_QUOTE_WORDS && ruling.decision.includes(quote))));
}

/** One refusal per unratified settlement, phrased as the question only the person can answer. */
export function settlementProblems(body, sources = []) {
  const what = { decision: "reads an acceptance criterion", trade: "records an accepted cost or trade", "known-gap": "records a known gap against an acceptance criterion" };
  return unratifiedSettlements(body, sources).map(({ entry, kind }) =>
    `"${entry.trim().slice(0, 200)}" ${what[kind]} with no cited human ruling; an agent cannot settle it. Return NEEDS_PERSON (behavior) with this question, record the answer as - Ruling <date> (<who>): "<their words>"; amends: <criteria>, and quote those words in the entry, or remove the entry and leave the criterion open`);
}

function quotedWords(text) {
  return [...text.matchAll(QUOTED)].map((match) => normalize(match[1] ?? match[2])).filter(Boolean);
}

/** List items, headings and paragraph lines of a markdown body outside fenced code; continuation lines join their item. */
function bodyEntries(body) {
  const entries = [];
  let open = false;
  for (const line of visibleMarkdownLines(body)) {
    if (!line.trim()) {
      open = false;
      continue;
    }
    if (open && !ENTRY_START.test(line) && /^\s/.test(line)) entries[entries.length - 1] += ` ${line.trim()}`;
    else entries.push(line);
    open = true;
  }
  return entries;
}

/** Canonical format check used when recording a sequencing decision. */
function programRulingFormatProblems(program) {
  const canonicalEntries = [...program.matchAll(PROGRAM_RULING)];
  const rulingLines = program.split("\n").filter((line) => /^\s*[-*]\s*Ruling\b/.test(line));
  return rulingLines.length === canonicalEntries.length ? [] : [
    "each program ruling must be `- Ruling YYYY-MM-DD (operator message|AskUserQuestion|ticket: <source>): <decision>`",
  ];
}

/** Reconcile recorded decisions for the advisory program-index check. */
export function programRulingProblems(program, records, operator) {
  const problems = programRulingFormatProblems(program);
  const parsed = parseRulingRecords(program, { operator });
  if (parsed.unread.length) problems.push(unreadRulings("rulings.md", parsed.unread));
  const decisions = parsed.records.map(({ decision }) => normalize(decision));
  for (const ruling of records.flatMap(recordRulings)) {
    if (!decisions.some((decision) => decision.includes(normalize(ruling)))) {
      problems.push(`ruling "${ruling}" is not in the program rulings index`);
    }
  }
  return problems;
}

/** BLOCKS edges required by sourced human sequencing rulings in a program index. */
export function sequencingRequirements(program, pullRequestTickets = {}) {
  const edges = [];
  const unresolved = [];
  for (const match of program.matchAll(PROGRAM_RULING)) {
    const ruling = match[4];
    const relation = ruling.match(SEQUENCING_RELATION);
    if (!relation) continue;
    // A trailing attribution such as "the deploy for <ticket>" does not make the
    // ticket the subject or object of the sequencing relation.
    if (!relationPartyReference().test(relation[1]) && !relationPartyReference().test(relation[2])) continue;
    const left = resolvedTicketReferences(relation[1], pullRequestTickets);
    unresolved.push(...left.unresolved.map((reference) => ({ reference, ruling })));
    const targets = left.tickets;
    if (targets.length !== 1) {
      if (left.unresolved.length === 0) unresolved.push({ reference: relation[1].trim() || "blocked ticket", ruling });
      continue;
    }
    const blocked = targets[0];
    // Stop at a contextual citation rather than treating every ticket in
    // the sentence as another object of the sequencing verb.
    const dependencyClause = relation[2].split(objectContext(), 1)[0].trim();
    const right = resolvedTicketReferences(dependencyClause, pullRequestTickets);
    if (right.hasReferences) right.unresolved.push(...namedDependencyReferences(dependencyClause));
    unresolved.push(...right.unresolved.map((reference) => ({ reference, ruling })));
    const resolved = [...new Set(right.tickets)].filter((blocker) => blocker !== blocked);
    if (resolved.length === 0 && right.unresolved.length === 0) unresolved.push({ reference: dependencyClause || "blocking ticket", ruling });
    for (const blocker of resolved) edges.push({ blocker, blocked });
  }
  return {
    edges: uniqueObjects(edges, (edge) => `${edge.blocker}>${edge.blocked}`),
    unresolved: uniqueObjects(unresolved, (entry) => `${entry.reference}>${entry.ruling}`),
  };
}

function ticketReferences(text) {
  return [...text.matchAll(ticketReference())].map((match) => match[0].toUpperCase());
}

function resolvedTicketReferences(text, pullRequestTickets) {
  const tickets = ticketReferences(text);
  const unresolved = [];
  let hasReferences = tickets.length > 0;
  for (const pr of text.matchAll(PULL_REQUEST_REFERENCE)) {
    hasReferences = true;
    const resolved = pullRequestTickets[pr[1]] ?? pullRequestTickets[Number(pr[1])];
    if (typeof resolved === "string" && new RegExp(`^${issueKey()}$`, "i").test(resolved)) tickets.push(resolved.toUpperCase());
    else unresolved.push(`#${pr[1]}`);
  }
  return { tickets: [...new Set(tickets)], unresolved, hasReferences };
}

function namedDependencyReferences(text) {
  const remainder = text.replace(ticketReference(), " ").replace(PULL_REQUEST_REFERENCE, " ");
  return [...remainder.matchAll(/\b(?:the\s+)?(?:[a-z][a-z0-9-]*\s+){1,3}(?:ticket|issue|pull request)\b/gi)]
    .map((match) => match[0].replace(/^(?:and|or)\s+/i, "").trim());
}

function uniqueObjects(values, keyOf) {
  const seen = new Set();
  return values.filter((value) => {
    const key = keyOf(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function confirmedBlockLinks(file) {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("--links must contain a JSON array of confirmed artifact links");
  return new Set(parsed.filter((link) => link?.linkType === "BLOCKS").map((link) => {
    const source = link.sourceSlug ?? link.source;
    const target = link.targetSlug ?? link.target;
    return `${source}>${target}`;
  }));
}

function recordSequencing(candidateFile, programFile, prTicketsFile, linksFile) {
  const candidate = readFileSync(candidateFile, "utf8").trim();
  const prTickets = prTicketsFile ? JSON.parse(readFileSync(prTicketsFile, "utf8")) : {};
  const requirements = sequencingRequirements(candidate, prTickets);
  const syntax = programRulingFormatProblems(candidate);
  const links = confirmedBlockLinks(linksFile);
  const missing = requirements.edges.filter((edge) => !links.has(`${edge.blocker}>${edge.blocked}`));
  const problems = [
    ...syntax,
    ...requirements.unresolved.map((entry) => `unresolved sequencing reference ${entry.reference}`),
    ...(requirements.edges.length === 0 && requirements.unresolved.length === 0 ? ["candidate contains no sequencing dependency"] : []),
    ...missing.map((edge) => `missing confirmed BLOCKS link ${edge.blocker} -> ${edge.blocked}`),
  ];
  if (problems.length > 0) return { ok: false, ...requirements, missing, problems };
  const current = readFileSync(programFile, "utf8");
  if (!current.split("\n").includes(candidate)) {
    const next = `${current}${current && !current.endsWith("\n") ? "\n" : ""}${candidate}\n`;
    const temporary = `${programFile}.${process.pid}.tmp`;
    writeFileSync(temporary, next);
    renameSync(temporary, programFile);
  }
  return { ok: true, ...requirements, missing: [], problems: [] };
}

/** Append a dated, citable decision to the program index without rewriting existing entries. */
export function recordAnswer({ program, date, source, operator, question, answer, verifiedAuthorization = false }) {
  if (!program || path.basename(program) !== "rulings.md" || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")
      || !source || !/^(?:operator message|AskUserQuestion):\s*\S/.test(source) || /[()\r\n]/.test(source) || !question?.trim() || !answer?.trim()) {
    throw new Error("--record-answer needs --program <rulings.md>, --date YYYY-MM-DD, --source <channel: locator>, --question and --answer");
  }
  // Only the native question transcript reader requests the direct authorization form.
  const decision = verifiedAuthorization ? `"${answer}"` : `Answer: ${JSON.stringify(answer)}; Question: ${JSON.stringify(question)}`;
  const entry = `- Ruling ${date} (${source}): ${decision}`;
  const { problem } = readOperatorRuling(entry, { operator });
  if (problem) throw new Error(problem);
  const read = () => readFileSync(program, "utf8");
  const current = read();
  if (!current.split(/\r?\n/).includes(entry)) appendFileSync(program, `${current && !current.endsWith("\n") ? "\n" : ""}${entry}\n`);
  return { ok: true, line: read().split(/\r?\n/).indexOf(entry) + 1 };
}

/** Run a standalone lookup or the shell launcher admission check. */
function rulingsLookupMain(values) {
  const keys = ["lookup", "require", "orch-dir", "action", "target", "query", "launch", "worktree"];
  if (Object.keys(values).some(key => !keys.includes(key)) || (values.lookup && values.require) || !values["orch-dir"] || !values.action || !values.target) {
    throw new Error("Usage: rulings-check.mjs --lookup --orch-dir <program> --action review|worker|retry|claim --target <ticket or writer> --query <words> | --require --orch-dir <program> --action review|worker|retry --target <name>[,<name>]");
  }
  if (values.lookup) {
    const receipt = lookupRulings({ orchDir: values["orch-dir"], action: values.action, target: values.target, query: values.query, cwd: values.worktree });
    process.stdout.write(`${lookupLines(receipt).join("\n")}\n`);
  } else {
    if (values.query !== undefined) throw new Error("Launch admission derives its own query.");
    const names = values.target.split(",").map(word => word.trim()).filter(Boolean);
    requireLaunchRulings({ orchDir: values["orch-dir"], action: values.action, names, launch: values.launch, cwd: values.worktree });
  }
  return 0;
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    ticket: { type: "string" }, program: { type: "string" }, record: { type: "string", multiple: true },
    plan: { type: "string", multiple: true }, "plan-body": { type: "string", multiple: true }, "criteria-before": { type: "string" },
    ruling: { type: "string" }, scope: { type: "string" }, sequencing: { type: "string" },
    "record-sequencing": { type: "string" }, "pr-tickets": { type: "string" }, links: { type: "string" },
    "record-answer": { type: "boolean" }, date: { type: "string" }, source: { type: "string" }, operator: { type: "string" },
    question: { type: "string" }, answer: { type: "string" },
    lookup: { type: "boolean" }, require: { type: "boolean" }, "orch-dir": { type: "string" }, action: { type: "string" },
    target: { type: "string" }, query: { type: "string" }, launch: { type: "string" }, worktree: { type: "string" },
  } });
  if (values.lookup || values.require) return rulingsLookupMain(values);
  if (values["record-answer"]) {
    if (Object.keys(values).some(key => !["record-answer", "program", "date", "source", "operator", "question", "answer"].includes(key))) {
      throw new Error("--record-answer cannot be combined with other checks");
    }
    process.stdout.write(`${JSON.stringify(recordAnswer(values))}\n`);
    return 0;
  }
  if (values["record-sequencing"]) {
    if (!values.program || !values.links || values.ticket || values.record?.length || values.plan?.length || values.ruling || values.scope || values.sequencing) {
      throw new Error("--record-sequencing requires --program and --links and cannot be combined with other checks");
    }
    const result = recordSequencing(values["record-sequencing"], values.program, values["pr-tickets"], values.links);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (values.links) throw new Error("--links requires --record-sequencing");
  if (values.sequencing) {
    if (values.ticket || values.program || values.record?.length || values.plan?.length || values.ruling || values.scope) {
      throw new Error("--sequencing cannot be combined with ticket, program, plan or ruling checks");
    }
    const prTickets = values["pr-tickets"] ? JSON.parse(readFileSync(values["pr-tickets"], "utf8")) : {};
    const result = sequencingRequirements(readFileSync(values.sequencing, "utf8"), prTickets);
    const ok = result.unresolved.length === 0;
    process.stdout.write(`${JSON.stringify({ ok, ...result }, null, 2)}\n`);
    return ok ? 0 : 1;
  }
  if (values["pr-tickets"]) throw new Error("--pr-tickets requires --sequencing");
  if (values.ruling || values.scope) {
    if (!values.ruling || !values.scope) throw new Error("--ruling <file> and --scope <ticket slug>[,<PRD slug>] go together");
    const slugs = values.scope.split(",").map((slug) => slug.trim()).filter(Boolean);
    const problems = rulingNamesScope(readFileSync(values.ruling, "utf8"), slugs) ? [] : [`the ruling names neither ${slugs.join(" nor ")}; a ruling about another ticket or surface does not cover this one`];
    process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, problems }, null, 2)}\n`);
    return rulingsWarning(problems, values.worktree);
  }
  const plans = values.plan ?? [];
  const bodies = values["plan-body"] ?? [];
  const rulingMode = Boolean(values.ticket || values.program);
  const before = values["criteria-before"];
  if ((before && !values.ticket) || (rulingMode && ((!values.record?.length && !before) || (values.ticket && values.program))) || (!rulingMode && plans.length === 0) || bodies.length > plans.length) {
    throw new Error("Usage: rulings-check.mjs (--ticket <ticket body .md> [--criteria-before <earlier body>] | --program <rulings.md>) --record <file>... | --plan <plan document JSON> [--plan-body <text>]...");
  }
  const records = (values.record ?? []).map((file) => readFileSync(file, "utf8"));
  const problems = [];
  if (values.program) problems.push(...programRulingProblems(readFileSync(values.program, "utf8"), records, recordedOperatorName(values.worktree ?? process.cwd())));
  else if (values.ticket) problems.push(...rulingProblems(readFileSync(values.ticket, "utf8"), records));
  if (before) problems.push(...criteriaChangeProblems(readFileSync(before, "utf8"), readFileSync(values.ticket, "utf8")));
  plans.forEach((file, index) => {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    problems.push(...planProblems(doc, bodies[index] === undefined ? undefined : readFileSync(bodies[index], "utf8")));
  });
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, problems }, null, 2)}\n`);
  return rulingsWarning(problems, values.worktree);
}

/** Operator ruling (2026-12-11): vibe never blocks work; a rulings finding is printed, recorded and the command exits 0. */
function rulingsWarning(problems, worktree) {
  if (problems.length > 0) deferredPolicyAdvisory({ code: "RULINGS_CHECK_FINDINGS", worktree: worktree ?? process.cwd(),
    found: `rulings check found ${problems.length} problem(s): ${problems[0]}`, suggest: "fix the ticket, plan or ruling each printed problem names, then run the check again" });
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
