import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { proseLines } from "../../../shared/markdown-lines.mjs";
import { isReviewCriteriaHeading, REVIEW_CRITERIA_START, ticketCriteria } from "../../../skills/handoff/scripts/criteria-list.mjs";
import { rulingNamesScope } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { readSessionRecord, sessionLiveTicket } from "../../vibe/scripts/session-record.mjs";
import { flagKeysBeforeReviewProblem } from "../../../skills/vibe/scripts/flag-keys.mjs";
import { deferredPolicyAdvisory } from "../../vibe/scripts/policy-advisory-deferred.mjs";

const fence = "```review-ticket";
const supply = "Read the full ticket from the tracker by slug, then append a review-ticket block using review-context.mjs --ticket SLUG --read FILE [--rulings FILE].";
// A fleet unit's review binds every ticket the session delivers: its live ticket and each recorded member ticket.
const missingMembers = (slugs) => `The session's unit also delivers ${slugs.join(", ")}; read each from the tracker by slug and append its review-ticket block (repeat --ticket and --read for every member ticket).`;
export const reviewDoctrine = "When a proposed finding contradicts a bound criterion or operator ruling, report a QUESTION. Cite the conflicting words in contradicts and ask the operator's intended behavior in question. Never prescribe a fix for that contradiction.";

/** Select human decisions that name this ticket from the program ruling index. */
function programRulings(text, read) {
  const scope = [read.slug, read.parentArtifact?.slug];
  return text.split(/\r?\n/).filter(line => /^\s*[-*]\s*Ruling\b/i.test(line)
    && !/\(orchestrator\)/i.test(line) && rulingNamesScope(line, scope));
}

/** The complete current tracker body carries criteria, their continuation paragraphs and ticket-local amendments. */
function checkBinding(binding, expectedTicket) {
  const { ticket, read, rulings, trackerRead, rulingRecord } = binding ?? {};
  const version = read?.version;
  if (typeof ticket !== "string" || !/^[\w.-]+$/.test(ticket) || read?.slug !== ticket || (expectedTicket && ticket !== expectedTicket)
      || !Number.isSafeInteger(read.latestVersion) || read.latestVersion < 1 || version?.version !== read.latestVersion
      || version.contentTruncated || typeof version.content !== "string" || !Array.isArray(rulings)
      || rulings.some(line => typeof line !== "string" || !line.trim() || /\(orchestrator\)/i.test(line))) throw new Error(supply);
  try {
    if (!path.isAbsolute(trackerRead) || !statSync(trackerRead).isFile()
        || !isDeepStrictEqual(JSON.parse(readFileSync(trackerRead, "utf8")), read)) throw new Error();
    if (rulingRecord !== null && (!path.isAbsolute(rulingRecord) || !statSync(rulingRecord).isFile())) throw new Error();
    const recorded = rulingRecord === null ? [] : programRulings(readFileSync(rulingRecord, "utf8"), read);
    if (!isDeepStrictEqual(recorded, rulings)) throw new Error();
  } catch { throw new Error(supply); }
  const visible = [...proseLines(version.content)];
  const start = visible.findIndex(([, line]) => isReviewCriteriaHeading(line) || REVIEW_CRITERIA_START.test(line));
  const end = visible.findIndex(([, line], index) => index > start && /^#{1,6}\s/.test(line));
  const sectionLines = start < 0 ? [] : visible.slice(start + 1, end < 0 ? undefined : end);
  const section = start < 0 ? null : version.content.split(/\r\n|\n|\r/).slice(visible[start][0] + 1, visible[end]?.[0]).join("\n");
  const checklist = ticketCriteria(version.content, { forReview: true });
  if (!checklist.length && !sectionLines.some(([, line]) =>
    /^\s*(?:[-*+]\s+|(?:AC[ -]?)?\d+[.):]\s+)\S/i.test(line))) {
    throw new Error(`Ticket ${ticket} was read, but it has no acceptance criteria to review. Bind the review to a ticket with an acceptance-criteria section or review checklist, or have the ticket owner add criteria. Agents must not invent criteria.`);
  }
  const criteria = [section?.trim(), ...checklist.map(item => item.text)].filter(Boolean);
  const amended = version.content.split(/\r?\n/).filter(line => /^\s*[-*]\s*Ruling\b/i.test(line) && !/\(orchestrator\)/i.test(line));
  return { ticket, version: read.latestVersion, sha256: createHash("sha256").update(JSON.stringify(binding)).digest("hex"),
    criteria, rulings: [...new Set([...amended, ...rulings])] };
}

/**
 * Format a portable brief directly from the slug-keyed tracker responses and the program's recorded rulings: the
 * doctrine, then one review-ticket block per ticket. `ticket` and `readPath` may be lists; each read is paired with the
 * ticket its response names, and a ticket with no read, a read for no listed ticket or two reads for one ticket refuse.
 */
export function formatReviewContext(ticket, readPath, rulingPath) {
  const tickets = [ticket].flat();
  const reads = [readPath].flat().map(file => {
    const trackerRead = realpathSync(file);
    return { trackerRead, read: JSON.parse(readFileSync(trackerRead, "utf8")) };
  });
  const rulingRecord = rulingPath ? realpathSync(rulingPath) : null;
  const program = rulingRecord ? readFileSync(rulingRecord, "utf8") : null;
  if (new Set(tickets).size !== tickets.length || reads.length !== tickets.length) throw new Error(supply);
  const blocks = tickets.map(slug => {
    const paired = reads.filter(entry => entry.read?.slug === slug);
    if (paired.length !== 1) throw new Error(supply);
    const { trackerRead, read } = paired[0];
    const binding = { ticket: slug, trackerRead, read, rulingRecord, rulings: program === null ? [] : programRulings(program, read) };
    checkBinding(binding, slug);
    return [fence, JSON.stringify(binding), "```"].join("\n");
  });
  return [reviewDoctrine, ...blocks].join("\n");
}

/** The tickets a session's review binds: its live ticket, then each member ticket it recorded. */
function unitTickets(record) {
  return [...new Set([sessionLiveTicket(record), ...(Array.isArray(record.memberTickets) ? record.memberTickets : [])].filter(Boolean))];
}

/**
 * Refuse an absent, ambiguous, incomplete or mismatched read before starting the helper. One block per ticket of the
 * session's unit: the anchor (`ticket`, else the live ticket) and every recorded member ticket, none outside it. One
 * block returns that ticket's binding; several return the anchor's identity with every ticket's criteria and rulings.
 * For a visual critic (`ticketless`), a brief with no block binds nothing (null) when the session has no live ticket
 * and no ticket is named, so a ticketless session can still start one; reviewers and verifiers always need a block.
 */
export function boundReviewContext(brief, worktree, orchDir, ticket, { ticketless = false } = {}) {
  const blocks = [...brief.matchAll(/^```review-ticket[^\S\n]*\n([^\n]+)\r?\n```[^\S\n]*$/gm)];
  const bindings = blocks.map(block => {
    try { return JSON.parse(block[1]); } catch { return null; /* Use the same actionable refusal for damaged JSON. */ }
  });
  const session = readSessionRecord(worktree);
  const record = session ?? {};
  const present = sessionLiveTicket(record);
  const unbound = ticketless && bindings.length === 0 && worktree && !ticket && !present;
  if (!unbound && (bindings.length === 0 || bindings.some(binding => !binding))) throw new Error(supply);
  const flagKeysProblem = flagKeysBeforeReviewProblem(session);
  if (flagKeysProblem) throw new Error(flagKeysProblem);
  if (unbound) return null;
  const anchor = ticket ?? present;
  if (present && anchor !== present) throw new Error(supply);
  const unit = anchor ? unitTickets({ ...record, liveTicket: anchor }) : [];
  if (bindings.length > 1 && !anchor) throw new Error(supply);
  // A unit ticket binds as itself; any other ticket is checked against the anchor, which refuses it.
  const sources = bindings.map(binding => checkBinding(binding, unit.includes(binding?.ticket) ? binding.ticket : anchor));
  const bound = sources.map(source => source.ticket);
  if (new Set(bound).size !== bound.length) throw new Error(supply);
  const missing = unit.filter(slug => !bound.includes(slug));
  if (missing.length) throw new Error(missingMembers(missing));
  const index = orchDir && path.join(orchDir, "rulings.md");
  const program = index && existsSync(index) ? readFileSync(index, "utf8") : null;
  if (program !== null && bindings.some(binding => programRulings(program, binding.read)
      .some(line => !binding.rulings.includes(line) && !binding.read.version.content.includes(line)))) throw new Error(supply);
  if (sources.length === 1) return sources[0];
  const first = sources.find(source => source.ticket === anchor);
  return { ticket: anchor, version: first.version, sha256: first.sha256, criteria: sources.flatMap(source => source.criteria),
    rulings: [...new Set(sources.flatMap(source => source.rulings))], tickets: sources.map(({ ticket: slug, version, sha256 }) => ({ ticket: slug, version, sha256 })) };
}

/**
 * Move findings that contradict a bound criterion or ruling into the review's questions. A question whose quote matches
 * no bound text is still returned, marked `unmatched`, and a finding that carries one stays a finding.
 * unmatchedQuestionProblems can report the mark in review diagnostics. A question missing its quote or its question
 * is treated the same way and recorded as an advisory (operator ruling 2026-12-11: vibe never blocks work).
 */
export function reviewQuestions(result, binding, { advise = deferredPolicyAdvisory } = {}) {
  if (!Array.isArray(result?.findings)) return result;
  const conflicts = result.findings.filter(finding => finding && Object.hasOwn(finding, "contradicts"));
  if (!conflicts.length && result.questions === undefined) return result;
  if (result.questions !== undefined && !Array.isArray(result.questions)) throw new Error("Review questions must be a list.");
  const questions = [...(result.questions ?? []), ...conflicts];
  const text = value => typeof value === "string" ? value : "";
  const complete = item => text(item?.contradicts).trim() !== "" && text(item?.question).trim() !== "";
  const incomplete = questions.filter(item => !complete(item) && !(item?.kind === "QUESTION" && item.unmatched === true));
  if (incomplete.length) {
    advise({ code: "REVIEW_QUESTION_INCOMPLETE", found: `${incomplete.length} review QUESTION(s) lack a quoted criterion or ruling or the question itself; kept as unmatched questions and any finding stays a finding`,
      suggest: "answer or complete the question, then rerun the review with the answer bound" });
  }
  const authority = [...(binding?.criteria ?? []), ...(binding?.rulings ?? [])];
  const matched = item => complete(item) && authority.some(bound => bound.includes(item.contradicts));
  return { ...result,
    findings: result.findings.flatMap(finding => {
      if (!conflicts.includes(finding)) return [finding];
      const { contradicts: _quote, question: _question, ...defect } = finding;
      return matched(finding) ? [] : [defect];
    }),
    questions: questions.map(item => ({ kind: "QUESTION", contradicts: text(item?.contradicts), question: text(item?.question),
      ...(matched(item) ? {} : { unmatched: true }) })) };
}

/** What still refuses a review whose question quotes nothing bound: answer it, then review again with the answer bound. */
export function unmatchedQuestionProblems(questions, { advisory = false } = {}) {
  return (Array.isArray(questions) ? questions : []).filter(item => item?.unmatched).map(item =>
    `a QUESTION quotes no bound criterion or ruling ("${item.contradicts}"): ${item.question}`
    + (advisory ? "" : " Answer it and rerun this review with the answer on the ticket or in the rulings."));
}

/** Normalize critic questions while retaining malformed or ungrounded questions as evidence and warnings. */
export function advisoryCriticQuestions(result, binding) {
  let reviewed;
  try { reviewed = reviewQuestions(result, binding); }
  catch (error) { return { ...result, reviewWarnings: [error.message] }; }
  const reviewWarnings = unmatchedQuestionProblems(reviewed?.questions, { advisory: true });
  return reviewWarnings.length ? { ...reviewed, reviewWarnings } : reviewed;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { ticket: { type: "string", multiple: true }, read: { type: "string", multiple: true },
      rulings: { type: "string" }, worktree: { type: "string" } } });
    // Without --ticket, --worktree binds the session's unit: its live ticket and every recorded member ticket.
    const tickets = values.ticket ?? (values.worktree ? unitTickets(readSessionRecord(path.resolve(values.worktree)) ?? {}) : []);
    if (!tickets.length || !values.read?.length) throw new Error(supply);
    console.log(formatReviewContext(tickets, values.read, values.rulings));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
