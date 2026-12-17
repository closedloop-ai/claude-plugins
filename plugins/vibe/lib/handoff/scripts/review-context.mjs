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
import { readBoard } from "../../../skills/fleet-orchestrator/scripts/ticket-units.mjs";
import { boundProgramDir } from "../../fleet-orchestrator/scripts/rulings-lookup.mjs";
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
  if (typeof ticket !== "string" || !/^[\w.-]+$/.test(ticket)) throw new Error(`A review-ticket block names no valid ticket. ${supply}`);
  if (expectedTicket && ticket !== expectedTicket) throw new Error(`Review-ticket block for ${ticket} does not match ${expectedTicket}. ${supply}`);
  if (read?.slug !== ticket || !Number.isSafeInteger(read.latestVersion) || read.latestVersion < 1 || version?.version !== read.latestVersion
      || version.contentTruncated || typeof version.content !== "string") {
    throw new Error(`Ticket ${ticket} has no complete current tracker read in its block. ${supply}`);
  }
  try {
    if (!path.isAbsolute(trackerRead) || !statSync(trackerRead).isFile()
        || !isDeepStrictEqual(JSON.parse(readFileSync(trackerRead, "utf8")), read)) throw new Error();
  } catch { throw new Error(`Ticket ${ticket} has no matching tracker read on disk. ${supply}`); }
  try {
    if (!Array.isArray(rulings) || rulings.some(line => typeof line !== "string" || !line.trim() || /\(orchestrator\)/i.test(line))) throw new Error();
    if (rulingRecord !== null && (!path.isAbsolute(rulingRecord) || !statSync(rulingRecord).isFile())) throw new Error();
    const recorded = rulingRecord === null ? [] : programRulings(readFileSync(rulingRecord, "utf8"), read);
    if (!isDeepStrictEqual(recorded, rulings)) throw new Error();
  } catch { throw new TypeError(`Ticket ${ticket} has missing or mismatched operator decision evidence. ${supply}`); }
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
  const reads = [readPath].flat().map((file, index) => {
    try {
      const trackerRead = realpathSync(file);
      return { trackerRead, read: JSON.parse(readFileSync(trackerRead, "utf8")) };
    } catch { throw new Error(`Tracker read ${index + 1} could not be read or parsed. ${supply}`); }
  });
  const rulingRecord = rulingPath ? realpathSync(rulingPath) : null;
  const program = rulingRecord ? readFileSync(rulingRecord, "utf8") : null;
  const duplicate = tickets.find((slug, index) => tickets.indexOf(slug) !== index);
  if (duplicate) throw new Error(`Ticket ${duplicate} was requested twice. ${supply}`);
  const extra = reads.find(({ read }) => !tickets.includes(read?.slug));
  if (extra) throw new Error(`Tracker read for ${extra.read?.slug ?? "an unnamed ticket"} is outside the unit. ${supply}`);
  const blocks = tickets.map(slug => {
    const paired = reads.filter(entry => entry.read?.slug === slug);
    if (paired.length !== 1) throw new Error(`Ticket ${slug} has ${paired.length ? "more than one" : "no"} tracker read. ${supply}`);
    const { trackerRead, read } = paired[0];
    const binding = { ticket: slug, trackerRead, read, rulingRecord, rulings: program === null ? [] : programRulings(program, read) };
    checkBinding(binding, slug);
    return [fence, JSON.stringify(binding), "```"].join("\n");
  });
  return [reviewDoctrine, ...blocks].join("\n");
}

/** Resolve the review anchor and members from the session and its open unit on the fleet board. */
function reviewUnit(record, worktree, orchDir, ticket) {
  const present = sessionLiveTicket(record) ?? record.ticket ?? null;
  const named = present ?? ticket;
  let units = [];
  if (orchDir && worktree) {
    try {
      const { units: open, writers } = readBoard(orchDir);
      const root = realpathSync(worktree);
      units = Object.values(open).filter(unit => {
        if (!unit.tickets?.length || (named && !unit.tickets.includes(named))) return false;
        try { return realpathSync(writers[unit.writer]?.worktree) === root; }
        catch { return false; }
      });
    } catch { /* A review can still use the session record when fleet state is unavailable. */ }
  }
  const anchor = named ?? (units.length === 1 ? units[0].tickets[0] : null);
  const members = Array.isArray(record.memberTickets) ? record.memberTickets : [];
  return { anchor, tickets: [...new Set([anchor, ...members, ...units.flatMap(unit => unit.tickets)].filter(Boolean))] };
}

const noAnchor = `The session has no anchor ticket. Run vibe-sessions.mjs touch --worktree PATH --ticket SLUG. ${supply}`;

/**
 * Refuse an absent, ambiguous, incomplete or mismatched read before starting the helper. One block per ticket of the
 * session's unit: the anchor (`ticket`, else the live ticket) and every recorded member ticket, none outside it. One
 * block returns that ticket's binding; several return the anchor's identity with every ticket's criteria and rulings.
 * For a visual critic (`ticketless`), a brief with no block binds nothing (null) when the session has no live ticket
 * and no ticket is named, so a ticketless session can still start one; reviewers and verifiers always need a block.
 */
export function boundReviewContext(brief, worktree, orchDir = boundProgramDir(), ticket, { ticketless = false } = {}) {
  const openings = [...brief.matchAll(/^```review-ticket[^\S\n]*$/gm)];
  const blocks = [...brief.matchAll(/^```review-ticket[^\S\n]*\n([^\n]+)\r?\n```[^\S\n]*$/gm)];
  if (openings.length !== blocks.length) throw new Error(`A review-ticket block does not parse: use one JSON line in a closed fence. ${supply}`);
  const bindings = blocks.map((block, index) => {
    try { return JSON.parse(block[1]); }
    catch { throw new Error(`Review-ticket block ${index + 1} does not parse as JSON. ${supply}`); }
  });
  const session = readSessionRecord(worktree);
  const { anchor, tickets: unit } = reviewUnit(session ?? {}, worktree, orchDir, ticket);
  const unbound = ticketless && !bindings.length && worktree && !anchor;
  if (!unbound && !bindings.length) throw new Error(anchor ? `Ticket ${anchor} has no review-ticket block. ${supply}` : noAnchor);
  const flagKeysProblem = flagKeysBeforeReviewProblem(session);
  if (flagKeysProblem) throw new Error(flagKeysProblem);
  if (unbound) return null;
  if (ticket && anchor !== ticket) throw new Error(`Requested ticket ${ticket} differs from the session anchor ${anchor}. ${supply}`);
  if (bindings.length > 1 && !anchor) throw new Error(noAnchor);
  const sources = bindings.map(binding => {
    if (anchor && binding?.ticket && !unit.includes(binding.ticket)) {
      throw new Error(`Review-ticket block for ${binding.ticket} is outside the unit anchored at ${anchor}. ${supply}`);
    }
    return checkBinding(binding, binding?.ticket ?? anchor);
  });
  const bound = sources.map(source => source.ticket);
  const duplicate = bound.find((slug, index) => bound.indexOf(slug) !== index);
  if (duplicate) throw new Error(`Ticket ${duplicate} has more than one review-ticket block. ${supply}`);
  const missing = unit.filter(slug => !bound.includes(slug));
  if (missing.length) throw new Error(missingMembers(missing));
  const index = orchDir && path.join(orchDir, "rulings.md");
  const program = index && existsSync(index) ? readFileSync(index, "utf8") : null;
  const missingRulings = program === null ? null : bindings.find(binding => programRulings(program, binding.read)
    .some(line => !binding.rulings.includes(line) && !binding.read.version.content.includes(line)));
  if (missingRulings) throw new Error(`Ticket ${missingRulings.ticket} is missing current fleet rulings. ${supply}`);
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
      rulings: { type: "string" }, worktree: { type: "string" }, "fleet-dir": { type: "string" } } });
    // Without --ticket, --worktree binds the session's unit: its live ticket and every recorded member ticket.
    const tickets = values.ticket ?? (values.worktree ? reviewUnit(readSessionRecord(path.resolve(values.worktree)) ?? {}, values.worktree, values["fleet-dir"]).tickets : []);
    if (!tickets.length) throw new Error(noAnchor);
    if (!values.read?.length) throw new Error(`No tracker reads for ${tickets.join(", ")}. ${supply}`);
    console.log(formatReviewContext(tickets, values.read, values.rulings));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
