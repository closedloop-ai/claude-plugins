#!/usr/bin/env node
// The pre-merge criteria audit and coverage matrix. A pull request merged with
// eight defects a fresh-context audit found in about twenty minutes: review
// and QA had been scoped by the writer's own plan, nothing compared the
// flag-off path with the base, and the audit against the criteria ran only
// after merge.
//
// Usage: criteria-audit.mjs --worktree <path> --ticket <ticket body .md> --audit <audit .md> --matrix <matrix .json> [--at head]
//          [--member <slug>=<that ticket's body .md> ...] [--prd <slug>=<PRD body .md> ...] [--plan <slug>=<plan body .md> ...] [--review <review.json>] [--slug <ticket slug>]
//          [--pr-body <PR body .md> --program <rulings.md> --links <confirmed links JSON> --ticket-status <slug>=<STATUS> ...]
//
// The criteria are the ticket's `- Acceptance criteria:` checklist, numbered
// AC-1, AC-2, ... in order, or by their own ids when every box leads with one
// (AC-6a), or, with no boxes, the numbered list under its Acceptance criteria
// heading with each item's own number (criteria-list.mjs auditedCriteria). A fleet unit's session delivers other
// tickets in the same PR; it records them with `vibe-sessions.mjs touch
// --member-ticket`, and each needs `--member <slug>=<body>`, whose criteria are
// <slug>:AC-1, <slug>:AC-2, ... in the audit and the matrix. A recorded member
// with no `--member` body is a problem, so no member's criteria go unaudited.
// The audit is a fresh-context reviewer's table given only those criteria and
// the diff: one `| AC-n | MET|PARTIAL|MISSED | <type> | <ref> |` row per
// criterion, so the verdict, its evidence type and its ref live in one place
// (vibe/references/spec-card.md, "Audit rows"). Every criterion needs a MET row
// whose type is test, script, screenshot, api-read or source-trace and whose ref names the
// evidence; a criterion with no such row blocks "done", and so does any
// PARTIAL or MISSED row. Checkboxes that read as criteria outside that checklist are a problem, never
// skipped (criteria-list.mjs). A test ref must name a file that exists: in the worktree
// for a candidate audit (the writer's new tests are not committed yet), at HEAD with `--at head`, which handoff-gate.mjs passes. Later work is classified by qa-impact.mjs, which reruns this
// audit only when its affected scope changed.
// The matrix: {"surfaces": [...], "inputs": [...], "flags": ["on", "off"] or [],
// "rows": [{"criterion", "surface", "input", "flag", "evidence"}]}. Every
// criterion x surface x input x flag cell needs a row with evidence; `"input":
// "*"` covers every input only with evidence starting `not input-driven:`.
// A flag-off cell's evidence starts `no behavior change:` (a story,
// accessibility or snapshot diff against the base) or `ruling:` (the human
// source). A criterion that needs the product running on a surface (it names
// Web, Desktop, the browser or the running app, as in "verified on web and
// Desktop") is never MET by typecheck, unit-test or source evidence alone: it
// needs a MET screenshot row, or a test or script row whose ref is an e2e spec
// or a control run. A PR once claimed such a criterion met by tests and
// typecheck only. A reviewer may mark such a criterion as having no surface, with a reason and a named
// test (`No surface: <id>: <reason>`, criterion-surface.mjs); the audit then asks for that test instead
// of an app run and prints each accepted mark under `noSurface`. When the person chose passing the work on instead of a pull
// request (`--passing-on`), a criterion whose only gap is another ticket's
// work may carry a PARTIAL row whose ref is `not met yet: waits on <ticket>`;
// it is accepted when `--ticket-status <ticket>=<STATUS>` shows that ticket
// open, and listed under `waiting` for the next owner. Without `--passing-on`
// (handoff-gate never passes it), with no ticket named, with no status given,
// or naming a DONE or CANCELED ticket, the row is refused. On a pull request (`--pr-body`) such a row is
// accepted only when the operator ruled the criterion post-merge (a dated operator ruling line in `--program` or the
// ticket that names the criterion and says `post-merge`, read by rulings-check.mjs), the waited ticket is given open
// and the pull request's ticket (`--slug`, else the session's live ticket) links to it by BLOCKS (`--links`, the
// confirmed links JSON rulings-check.mjs reads), and a line of the pull request body names the criterion and says
// `not met yet`. A unit (member tickets, or a PRD with `--prd <slug>=<body>`) also
// needs `--review <review.json>`: unit-review.mjs checks that every member and
// PRD criterion passed both a code review and a visual QA capture on each page
// and surface it names, and its GAP lines join the problems.
// Prints {"ok","problems"}; exits 1 on any problem.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EVIDENCE_TYPES } from "../../vibe/scripts/spec-card.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { auditedCriteria, criteriaStates, memberCriteria, ticketCriteria } from "./criteria-list.mjs";
import { auditRows, EvidenceAt, missingTestProblem, needsRunningSurface, noSurfaceLine, noSurfaceMarks, testFileExists, testRef } from "./criterion-surface.mjs";
import { workItemKey } from "../../vibe/scripts/tracker-key.mjs";
import { reviewUnit } from "./unit-review.mjs";
import { readOperatorRuling, rulingNamesScope } from "./rulings-check.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

export { criteriaStates, memberCriteria, ticketCriteria };

const { boundEvidenceReader } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const FLAG_OFF_EVIDENCE = /^(?:no behavior change:|ruling:)\s*\S/;
const ANY_INPUT_EVIDENCE = /^not input-driven:\s*\S/;
const waitsRef = () => new RegExp(String.raw`^not met yet: waits on(?:\s+(${workItemKey()})\b)?`);
const CLOSED_TICKET = new Set(["DONE", "CANCELED"]);
const RUNTIME_REF = /\be2e\b|\.spec\.[cm]?[jt]sx?\b|\bplaywright\b|\bcontrol\b/i;

/** Criteria with no valid MET row, rows that are not MET or are unproven, and rows for criteria the ticket does not list. */
export function auditProblems(audit, criteria, worktree = null, at = EvidenceAt.Worktree, { passingOn = false, statuses = {}, waiting = [], marks = new Map(), postMerge = null } = {}) {
  const rows = auditRows(audit);
  const problems = [];
  for (const { id, text } of criteria) {
    const entries = rows.filter((row) => row.criterion === id);
    if (entries.length === 0) {
      problems.push(`${id}: not audited`);
      continue;
    }
    const waits = entries.filter((row) => row.verdict === "PARTIAL" && waitsRef().test(row.ref));
    const waitProblems = waits.flatMap((row) => waitingRowProblems(id, row, { passingOn, statuses, postMerge }));
    const rowProblems = [...waitProblems, ...entries.filter((row) => !waits.includes(row)).flatMap((row) => auditRowProblems(id, row, worktree, at))];
    problems.push(...rowProblems);
    if (rowProblems.length === 0 && waits.length > 0) {
      waiting.push(...waits.map((row) => `${id} waits on ${waitsRef().exec(row.ref)[1]}`));
      continue;
    }
    if (rowProblems.length === 0 && !entries.some((row) => row.verdict === "MET")) problems.push(`${id}: no MET audit row`);
    else if (rowProblems.length === 0 && needsRunningSurface({ id, text }, marks) && !entries.some((row) => row.verdict === "MET" && isRuntimeRow(row))) {
      problems.push(`${id}: it needs the product running on a surface, so typecheck, unit-test or source evidence alone does not meet it; add a screenshot, e2e or control row`);
    }
  }
  const known = new Set(criteria.map(({ id }) => id));
  for (const row of rows) {
    if (!known.has(row.criterion)) problems.push(`${row.criterion}: audit row for a criterion the ticket does not list`);
  }
  return problems;
}

/** Empty or unproven cells of the criteria x surface x input x flag matrix. */
export function matrixProblems(matrix, criteria) {
  const surfaces = Array.isArray(matrix?.surfaces) ? matrix.surfaces : [];
  const inputs = Array.isArray(matrix?.inputs) ? matrix.inputs : [];
  const flags = Array.isArray(matrix?.flags) && matrix.flags.length > 0 ? matrix.flags : [null];
  const rows = Array.isArray(matrix?.rows) ? matrix.rows : [];
  if (surfaces.length === 0 || inputs.length === 0) {
    return ["the matrix names no surfaces or no input modes; list every host or adapter and every input mode (pointer, keyboard, touch)"];
  }
  if (flags[0] !== null && !flags.includes("off")) {
    return ['the matrix has flag states but no "off"; the flag-off path needs its own cells'];
  }
  const problems = [];
  for (const { id } of criteria) {
    for (const surface of surfaces) {
      for (const flag of flags) {
        for (const input of inputs) {
          const cell = `${id} x ${surface} x ${input}${flag === null ? "" : ` x flag ${flag}`}`;
          const row = rows.find((entry) => entry?.criterion === id && entry.surface === surface && (flag === null || entry.flag === flag)
            && (entry.input === input || (entry.input === "*" && ANY_INPUT_EVIDENCE.test(String(entry.evidence ?? "")))));
          const evidence = String(row?.evidence ?? "").trim();
          if (!evidence) problems.push(`${cell}: no test or QA evidence`);
          else if (flag === "off" && !FLAG_OFF_EVIDENCE.test(evidence) && !ANY_INPUT_EVIDENCE.test(evidence)) {
            problems.push(`${cell}: flag-off evidence must start "no behavior change:" (a diff against the base) or "ruling:"`);
          }
        }
      }
    }
  }
  return problems;
}

/**
 * A PARTIAL `not met yet: waits on <ticket>` row: accepted only when the person chose passing the work on
 * (a pull request needs every criterion met) and the caller's `--ticket-status` shows that ticket still open.
 */
function waitingRowProblems(id, row, { passingOn, statuses, postMerge }) {
  const slug = waitsRef().exec(row.ref)[1];
  if (!slug) return [`${id}: a waiting row names the ticket it waits on: not met yet: waits on <ticket>`];
  if (!passingOn && postMerge) return postMergeWaitProblems(id, slug, { statuses, ...postMerge });
  if (!passingOn) return [`${id}: waits on ${slug}, but handoff-gate does not pass --passing-on for a requested pull request; complete the criterion before PR creation, or pass the session to its next owner and rerun criteria-audit with --passing-on`];
  const status = statuses[slug];
  if (!status) return [`${id}: waits on ${slug}, whose status was not given; pass --ticket-status ${slug}=<its status>`];
  if (CLOSED_TICKET.has(status)) return [`${id}: waits on ${slug}, which is ${status}; check the criterion against the shipped work instead`];
  return [];
}

// The fixed phrases a post-merge ruling and the pull request body carry: the ruling says `post-merge`, and the body
// says the criterion is `not met yet`, the words of the waiting row itself.
const POST_MERGE = "post-merge";
const UNMET_STATEMENT = "not met yet";

/**
 * A waiting row on a pull request, accepted only when all three hold: an operator ruling in the program
 * rulings or the ticket body (rulings-check.mjs readOperatorRuling) names this criterion as post-merge; the ticket it
 * waits on is given as open and the pull request's ticket links to it by BLOCKS; and the pull request body states
 * this criterion is unmet. Each missing condition is its own problem.
 */
function postMergeWaitProblems(id, slug, { statuses, ticket, rulingTexts = [], operator = null, links = new Set(), prBody = null }) {
  const problems = [];
  if (!postMergeRuling(id, ticket, rulingTexts, operator)) {
    problems.push(`${id}: waits on ${slug}, but no operator ruling in the program rulings or the ticket names ${id} as post-merge; a pull request needs every criterion met unless the operator ruled it post-merge`);
  }
  const status = statuses[slug];
  if (!status) problems.push(`${id}: waits on ${slug}, whose status was not given; pass --ticket-status ${slug}=<its status>`);
  else if (CLOSED_TICKET.has(status)) problems.push(`${id}: waits on ${slug}, which is ${status}; check the criterion against the shipped work instead`);
  if (!ticket || !links.has(`${ticket}>${slug}`)) {
    problems.push(`${id}: waits on ${slug}, but ${ticket ?? "the pull request's ticket"} has no confirmed BLOCKS link to ${slug}; link them, then pass --links <confirmed links JSON>`);
  }
  if (!prBodyStatesUnmet(prBody, id)) {
    problems.push(`${id}: waits on ${slug}, but the pull request body does not state that ${id} is not met yet`);
  }
  return problems;
}

/** Whether a dated operator ruling line in any of `texts` names criterion `id` (and, for a member criterion, its ticket) as post-merge. */
function postMergeRuling(id, ticket, texts, operator) {
  const [owner, criterion] = id.includes(":") ? id.split(":") : [ticket, id];
  return texts.some((text) => String(text ?? "").split("\n").some((line) => {
    const { ruling } = readOperatorRuling(line, { operator });
    if (!ruling) return false;
    const words = [ruling.quote, ruling.question, ruling.decision].filter(Boolean).join("\n");
    return words.includes(POST_MERGE) && rulingNamesScope(words, [criterion], { exact: true })
      && (!owner || owner === ticket || rulingNamesScope(words, [owner], { exact: true }));
  }));
}

/** Whether a line of the pull request body names criterion `id` and says it is not met. */
function prBodyStatesUnmet(body, id) {
  const criterion = id.includes(":") ? id.split(":")[1] : id;
  return String(body ?? "").split("\n").some((line) => line.includes(UNMET_STATEMENT)
    && (line.includes(id) || rulingNamesScope(line, [criterion], { exact: true })));
}

/** `ticket>target` keys of the confirmed BLOCKS links in a links JSON array (the shape rulings-check.mjs --links reads). */
export function blocksLinks(parsed) {
  if (!Array.isArray(parsed)) throw new Error("--links must contain a JSON array of confirmed artifact links");
  return new Set(parsed.filter((link) => link?.linkType === "BLOCKS")
    .map((link) => `${link.sourceSlug ?? link.source}>${link.targetSlug ?? link.target}`));
}

/** A row that saw the product run: a screenshot, or a test or script run through e2e or the repo's control skill. */
function isRuntimeRow(row) {
  return row.type === "screenshot" || ((row.type === "test" || row.type === "script") && RUNTIME_REF.test(row.ref));
}

function auditRowProblems(id, row, worktree, at) {
  if (row.verdict !== "MET") return [`${id}: ${row.verdict}${row.ref ? ` (${row.ref})` : ""}`];
  if (!EVIDENCE_TYPES.includes(row.type)) return [`${id}: evidence type must be one of ${EVIDENCE_TYPES.join(", ")}`];
  if (row.ref.trim() === "") return [`${id}: MET needs a ref naming the ${row.type}`];
  if (row.type === "test" && worktree !== null) {
    const { file } = testRef(row.ref);
    if (!testFileExists(worktree, file, at)) return [missingTestProblem(id, file, at)];
  }
  return [];
}

/** The member tickets the session recorded; none when the worktree has no session record. */
function recordedMembers(worktree) {
  try { return readSessionRecord(worktree)?.memberTickets ?? []; }
  catch { return []; }
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { "bound-inputs": { type: "boolean" }, worktree: { type: "string" }, ticket: { type: "string" }, audit: { type: "string" }, matrix: { type: "string" }, at: { type: "string" }, member: { type: "string", multiple: true }, prd: { type: "string", multiple: true }, plan: { type: "string", multiple: true }, review: { type: "string" }, slug: { type: "string" }, rulings: { type: "string" }, "passing-on": { type: "boolean" }, "ticket-status": { type: "string", multiple: true }, program: { type: "string" }, links: { type: "string" }, "pr-body": { type: "string" } } });
  if (!values.worktree || !values.ticket || !values.audit || !values.matrix) {
    throw new Error("Usage: criteria-audit.mjs --worktree <path> --ticket <ticket body .md> --audit <audit .md> --matrix <matrix .json> [--member <slug>=<body> ...] [--prd <slug>=<body> ...] [--plan <slug>=<body> ...] [--review <review.json>] [--slug <ticket slug>] [--passing-on --ticket-status <slug>=<STATUS> ...] [--pr-body <body .md> --program <rulings.md> --links <links.json> --ticket-status <slug>=<STATUS> ...]");
  }
  const read = values["bound-inputs"] ? boundEvidenceReader(JSON.parse(readFileSync(0, "utf8"))) : file => readFileSync(file, "utf8");
  const audited = auditedCriteria(read(values.ticket));
  const own = audited.criteria;
  const recorded = recordedMembers(values.worktree);
  const members = memberCriteria(values.member ?? [], recorded, read);
  const criteria = [...own, ...members.criteria];
  const at = values.at === EvidenceAt.Head ? EvidenceAt.Head : EvidenceAt.Worktree;
  const waiting = [];
  const audit = read(values.audit);
  const surface = noSurfaceMarks(audit, criteria, { worktree: values.worktree, at, rowsAudited: true });
  const problems = [
    ...(own.length === 0 ? ["the ticket has no acceptance criteria checklist"] : []),
    ...audited.problems,
    ...members.problems,
    ...auditProblems(audit, criteria, values.worktree, at, { passingOn: values["passing-on"] === true, statuses: ticketStatuses(values["ticket-status"] ?? []), waiting, marks: surface.marks,
      postMerge: values["pr-body"] ? postMergeInputs(values, read) : null }),
    ...surface.problems,
    ...matrixProblems(JSON.parse(read(values.matrix)), criteria),
  ];
  const unit = unitReview(values, recorded, at, surface.marks, read);
  problems.push(...unit.problems);
  const noSurface = [...surface.marks].map(([id, mark]) => noSurfaceLine(id, mark.reason, values.slug));
  const exemptions = unit.notVisible.length ? { notVisible: unit.notVisible.map((entry) => `NOT-VISIBLE ${entry.ticket} ${entry.criterion}: ${entry.reason}`) } : {};
  for (const [key, prefix] of [["notApplicable", "N/A "], ["deliveredElsewhere", "DELIVERED-ELSEWHERE "], ["disposed", "DISPOSED "]]) {
    const lines = unit.lines.filter((line) => line.startsWith(prefix));
    if (lines.length) exemptions[key] = lines;
  }
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, criteria: criteria.map(({ id }) => id), problems, ...exemptions, ...(noSurface.length ? { noSurface } : {}), ...(waiting.length ? { waiting } : {}) }, null, 2)}\n`);
  return problems.length === 0 ? 0 : 1;
}

/** The inputs a pull request's waiting row is checked against: the ruling texts, the operator, the BLOCKS links and the PR body. */
function postMergeInputs(values, read) {
  let session = null;
  try { session = readSessionRecord(values.worktree); } catch { session = null; }
  return {
    ticket: values.slug ?? session?.liveTicket ?? session?.ticket ?? null,
    rulingTexts: [values.program ? read(values.program) : "", read(values.ticket)],
    operator: session?.operator?.name ?? null,
    links: values.links ? blocksLinks(JSON.parse(read(values.links))) : new Set(),
    prBody: read(values["pr-body"]),
  };
}

/** `--ticket-status <slug>=<status>` entries as a map. */
function ticketStatuses(entries) {
  return Object.fromEntries(entries.map((entry) => {
    const match = new RegExp(String.raw`^(${workItemKey()})=([A-Z_]+)$`).exec(entry);
    if (!match) throw new Error(`--ticket-status needs <slug>=<STATUS>, got ${entry}`);
    return [match[1], match[2]];
  }));
}

/** A unit (member tickets, recorded or given, or a PRD) needs its review of the completed work: code and visual QA per criterion, page and surface. */
function unitReview(values, recorded, at, marks, read) {
  const isUnit = recorded.length > 0 || (values.member ?? []).length > 0 || (values.prd ?? []).length > 0;
  if (!values.review) {
    return { notVisible: [], lines: [], problems: isUnit ? ["this session delivers a unit (member tickets or a PRD); pass --review <review.json> and --prd <slug>=<body> for its PRD, so every member and PRD criterion is reviewed in code and in visual QA (unit-review.mjs)"] : [] };
  }
  const result = reviewUnit({ worktree: values.worktree, ticket: values.ticket, review: values.review, slug: values.slug, members: values.member ?? [], prds: values.prd ?? [], plans: values.plan ?? [], at, marks, read, rulings: values["bound-inputs"] ? values.rulings : undefined });
  const problems = result.ok ? [] : result.lines.filter((line) => /^(?:GAP|PROBLEM) /.test(line)).map((line) => line.replace(/^PROBLEM /, "unit review: "));
  return { notVisible: result.notVisible, lines: result.lines, problems };
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    process.exit(failScript(error, 2));
  }
}
