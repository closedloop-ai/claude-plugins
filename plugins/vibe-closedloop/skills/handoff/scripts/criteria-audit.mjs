#!/usr/bin/env node
// The pre-merge criteria audit and coverage matrix. A pull request merged with
// eight defects a fresh-context audit found in about twenty minutes: review
// and QA had been scoped by the writer's own plan, nothing compared the
// flag-off path with the base, and the audit against the criteria ran only
// after merge.
//
// Usage: criteria-audit.mjs --worktree <path> --ticket <ticket body .md> --audit <audit .md> --matrix <matrix .json> [--at head]
//          [--member <slug>=<that ticket's body .md> ...] [--prd <slug>=<PRD body .md> ...] [--plan <slug>=<plan body .md> ...] [--review <review.json>] [--slug <ticket slug>]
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
// "rows": [{"criterion", "surface", "input", "flag", "evidence"}]}. Every cell
// needs evidence except on accepted `No surface:` criteria. Use `"surface": "*"`
// with `not surface-specific:` and a named test, and `"input": "*"` with
// `not input-driven:`. When combined, put the surface prefix first.
// Flag-off evidence after any surface prefix starts `no behavior change:` (a story,
// accessibility or snapshot diff against the base) or `ruling:` (the human
// source), with the existing `not input-driven:` allowance. A criterion that needs the product running on a surface (it names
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
// open, and listed under `waiting` for the next owner. A pull request needs
// a sourced post-merge ruling, a current directed BLOCKS edge to an open ticket,
// and an explicit unmet disclosure in the body. A unit (member tickets, or a PRD with `--prd <slug>=<body>`) also
// needs `--review <review.json>`: unit-review.mjs checks that every member and
// PRD criterion passed both a code review and a visual QA capture on each page
// and surface it names, and its GAP lines join the problems.
// Prints {"ok","problems"} and records audit findings.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EVIDENCE_TYPES } from "../../vibe/scripts/spec-card.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { auditedCriteria, criteriaStates, memberCriteria, ticketCriteria, visibleMarkdownLines } from "./criteria-list.mjs";
import { auditRows, EvidenceAt, missingTestProblem, needsRunningSurface, noSurfaceLine, noSurfaceMarks, testFileExists, testRef } from "./criterion-surface.mjs";
import { citesHumanRuling, humanRulingWords, readOperatorRuling, readRecordedTicketRuling } from "./rulings-check.mjs";
import { sessionDecisionTable } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { worktreePrograms } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import path from "node:path";
import { trackerArtifacts } from "../../../lib/vibe/scripts/tracker-artifacts.mjs";
import { escapeRegExp } from "./source-imports.mjs";
import { workItemKey } from "../../vibe/scripts/tracker-key.mjs";
import { programRulings, reviewUnit } from "./unit-review.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

export { criteriaStates, memberCriteria, ticketCriteria };

const { boundEvidenceReader } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const FLAG_OFF_EVIDENCE = /^(?:no behavior change:|ruling:)\s*(\S[\s\S]*)/;
const ANY_INPUT_EVIDENCE = /^not input-driven:\s*(\S[\s\S]*)/;
const ANY_SURFACE_EVIDENCE = /^not surface-specific:\s*(\S[\s\S]*)/;
const waitsRef = (worktree = null) => new RegExp(String.raw`^not met yet: waits on(?:\s+(${workItemKey(worktree)})\b)?`);
const CLOSED_TICKET = new Set(["DONE", "CANCELED"]);
const RUNTIME_REF = /\be2e\b|\.spec\.[cm]?[jt]sx?\b|\bplaywright\b|\bcontrol\b/i;

/** A reported limitation cannot coexist with a MET verdict for that bound criterion without a human ruling. */
export function criterionLimitProblems(audit, criteria, records = [], sources = []) {
  const met = new Set(auditRows(audit).filter(({ verdict }) => verdict === "MET").map(({ criterion }) => criterion));
  const bound = new Map(criteria.filter(({ id }) => met.has(id)).map(({ id }) => [id.toLowerCase(), id]));
  const rulings = humanRulingWords(sources);
  const problems = new Set();
  for (const record of [audit, ...records]) {
    for (const line of visibleMarkdownLines(record)) {
      if (!/\b(?:(?:known|accepted|remaining) (?:gaps?|limits?|limitations?)|fails? safely)\b/i.test(line)) continue;
      if (citesHumanRuling(line, rulings)) continue;
      for (const [criterion] of line.matchAll(/(?<![\w:-])(?:[A-Z][A-Z0-9]*-\d+:)?AC-\d+[a-z]?(?![\w-])/gi)) {
        const id = bound.get(criterion.toLowerCase());
        if (id) problems.add(`${id}: recorded a known limitation while reporting MET; mark it not met or cite the human ruling`);
      }
    }
  }
  return [...problems];
}

/** Criteria with no valid MET row, rows that are not MET or are unproven, and rows for criteria the ticket does not list. */
export function auditProblems(audit, criteria, worktree = null, at = EvidenceAt.Worktree, { passingOn = false, statuses = {}, waiting = [], marks = new Map(), postMerge = new Map() } = {}) {
  const rows = auditRows(audit);
  const problems = [];
  for (const { id, text } of criteria) {
    const entries = rows.filter((row) => row.criterion === id);
    if (entries.length === 0) {
      problems.push(`${id}: not audited`);
      continue;
    }
    const waits = entries.filter((row) => row.verdict === "PARTIAL" && waitsRef(worktree).test(row.ref));
    const waitProblems = waits.flatMap((row) => waitingRowProblems(id, row, { passingOn, statuses, postMerge, worktree }));
    const rowProblems = [...waitProblems, ...entries.filter((row) => !waits.includes(row)).flatMap((row) => auditRowProblems(id, row, worktree, at))];
    problems.push(...rowProblems);
    if (rowProblems.length === 0 && waits.length > 0) {
      waiting.push(...waits.map((row) => `${id} waits on ${waitsRef(worktree).exec(row.ref)[1]}`));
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

/** Missing or unproven matrix cells, excluding criteria with an accepted no-surface mark. */
export function matrixProblems(matrix, criteria, marks = new Map()) {
  const surfaces = Array.isArray(matrix?.surfaces) ? matrix.surfaces : [];
  const inputs = Array.isArray(matrix?.inputs) ? matrix.inputs : [];
  const flags = Array.isArray(matrix?.flags) && matrix.flags.length > 0 ? matrix.flags : [null];
  const rows = (Array.isArray(matrix?.rows) ? matrix.rows : []).flatMap((row) => {
    if (row?.surface !== "*") return [row];
    const shared = ANY_SURFACE_EVIDENCE.exec(String(row.evidence ?? ""))?.[1];
    if (!shared) return [];
    // Scope comes first, followed by the existing input or flag evidence and the named test.
    const proof = testRef(ANY_INPUT_EVIDENCE.exec(shared)?.[1] ?? FLAG_OFF_EVIDENCE.exec(shared)?.[1] ?? shared);
    return proof.file && proof.name ? [{ ...row, evidence: shared }] : [];
  });
  if (surfaces.length === 0 || inputs.length === 0) {
    return ["the matrix names no surfaces or no input modes; list every host or adapter and every input mode (pointer, keyboard, touch)"];
  }
  if (flags[0] !== null && !flags.includes("off")) {
    return ['the matrix has flag states but no "off"; the flag-off path needs its own cells'];
  }
  const problems = [];
  for (const { id } of criteria) {
    if (marks.has(id)) continue;
    let missing = 0;
    const examples = [];
    for (const surface of surfaces) {
      for (const flag of flags) {
        for (const input of inputs) {
          const cell = `${surface} x ${input}${flag === null ? "" : ` x flag ${flag}`}`;
          const row = rows.find((entry) => entry?.criterion === id && (entry.surface === surface || entry.surface === "*") && (flag === null || entry.flag === flag)
            && (entry.input === input || (entry.input === "*" && ANY_INPUT_EVIDENCE.test(String(entry.evidence ?? "")))));
          const evidence = String(row?.evidence ?? "").trim();
          if (!evidence) {
            missing += 1;
            if (examples.length < 3) examples.push(cell);
          } else if (flag === "off" && !FLAG_OFF_EVIDENCE.test(evidence) && !ANY_INPUT_EVIDENCE.test(evidence)) {
            problems.push(`${id} x ${cell}: flag-off evidence must start "no behavior change:" (a diff against the base) or "ruling:"`);
          }
        }
      }
    }
    if (missing) problems.push(`${id}: ${missing} missing matrix cell${missing === 1 ? "" : "s"}: ${examples.join(", ")}`);
  }
  return problems;
}

/**
 * A PARTIAL `not met yet: waits on <ticket>` row: accepted only when the person chose passing the work on
 * (a pull request needs every criterion met) and the caller's `--ticket-status` shows that ticket still open.
 */
function waitingRowProblems(id, row, { passingOn, statuses, postMerge, worktree }) {
  const slug = waitsRef(worktree).exec(row.ref)[1];
  if (!slug) return [`${id}: a waiting row names the ticket it waits on: not met yet: waits on <ticket>`];
  if (!passingOn) return postMerge.get(id) === slug ? [] : [`${id}: waits on ${slug}; a pull request needs a sourced post-merge operator ruling, a live open BLOCKS target, and an explicit unmet disclosure in the ticket`];
  const status = statuses[slug];
  if (!status) return [`${id}: waits on ${slug}, whose status was not given; pass --ticket-status ${slug}=<its status>`];
  if (CLOSED_TICKET.has(status)) return [`${id}: waits on ${slug}, which is ${status}; check the criterion against the shipped work instead`];
  return [];
}

const OPEN_TICKET = new Set(["TRIAGE", "BACKLOG", "TODO", "IN_PROGRESS", "IN_REVIEW", "BLOCKED"]);

/** Verify each waiting criterion against the operator's words, the ticket and a live directed ticket edge. */
export async function verifyPostMergeWaiting({ audit, body, ticketBodies, lead, operator, worktree, tracker }) {
  let program = "";
  if (worktree) {
    const programs = worktreePrograms(worktree);
    if (programs.length === 1) {
      try { program = readFileSync(path.join(programs[0], "rulings.md"), "utf8"); }
      catch { /* A missing program record carries no ruling. */ }
    }
  }
  const approved = new Map();
  if (!lead || (!ticketBodies && !body)) return approved;
  const memo = new Map();
  const ticket = slug => {
    if (!memo.has(slug)) memo.set(slug, tracker.ticket(slug));
    return memo.get(slug);
  };
  for (const row of auditRows(audit)) {
    const slug = row.verdict === "PARTIAL" ? waitsRef(worktree).exec(row.ref)?.[1] : null;
    if (!slug) continue;
    const [owner, criterion] = row.criterion.includes(":") ? row.criterion.split(":", 2) : [lead, row.criterion];
    const disclosureId = ticketBodies ? criterion : row.criterion;
    const disclosure = new RegExp(`(?:^|[^\\w-])${escapeRegExp(disclosureId)}(?:\\s*[:(]\\s*|\\s+(?:is\\s+)?)(?:unmet|not met|partial)\\b`, "i");
    if (!visibleMarkdownLines(ticketBodies?.get(owner) ?? body ?? "").some(line => disclosure.test(line))) continue;
    const source = await ticket(owner);
    if (source?.slug !== owner || !source.id) continue;
    const callsPostMerge = text => new RegExp(`\\b${escapeRegExp(criterion)}(?![\\w-])`).test(text) && /\bpost[ -]merge\b/i.test(text);
    const ruled = (text, requireOwner) => visibleMarkdownLines(text ?? "").some(line => {
      const { ruling } = requireOwner ? readOperatorRuling(line, { operator })
        : readRecordedTicketRuling(line, { operator });
      return ruling?.source && callsPostMerge(ruling.quote) && (!requireOwner
        || new RegExp(`(?:^|[^\\w#-])${escapeRegExp(owner)}(?![\\w-])`).test(ruling.quote));
    });
    if (!ruled(program, true) && !ruled(source.version?.content ?? source.latestVersionContent, false)) continue;
    const waiting = await ticket(slug);
    if (waiting?.slug !== slug || !waiting.id || !OPEN_TICKET.has(waiting.status)) continue;
    const links = await tracker.blockers(owner);
    if (Array.isArray(links) && links.some(link => link.linkType === "BLOCKS" && link.sourceId === source.id && link.targetId === waiting.id)) {
      approved.set(row.criterion, slug);
    }
  }
  return approved;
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

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { "bound-inputs": { type: "boolean" }, worktree: { type: "string" }, ticket: { type: "string" }, audit: { type: "string" }, matrix: { type: "string" }, at: { type: "string" }, body: { type: "string" }, member: { type: "string", multiple: true }, prd: { type: "string", multiple: true }, plan: { type: "string", multiple: true }, review: { type: "string" }, slug: { type: "string" }, rulings: { type: "string" }, "passing-on": { type: "boolean" }, "ticket-status": { type: "string", multiple: true } } });
  if (!values.worktree || !values.ticket || !values.audit || !values.matrix) {
    throw new Error("Usage: criteria-audit.mjs --worktree <path> --ticket <ticket body .md> --audit <audit .md> --matrix <matrix .json> [--member <slug>=<body> ...] [--prd <slug>=<body> ...] [--plan <slug>=<body> ...] [--review <review.json>] [--slug <ticket slug>] [--passing-on --ticket-status <slug>=<STATUS> ...]");
  }
  const manifest = values["bound-inputs"] ? JSON.parse(readFileSync(0, "utf8")) : null;
  const read = manifest ? boundEvidenceReader(manifest) : file => readFileSync(file, "utf8");
  const audited = auditedCriteria(read(values.ticket));
  const own = audited.criteria;
  const recorded = recordedMembers(values.worktree);
  const members = memberCriteria(values.member ?? [], recorded, read);
  const criteria = [...own, ...members.criteria];
  const at = values.at === EvidenceAt.Head ? EvidenceAt.Head : EvidenceAt.Worktree;
  const waiting = [];
  const audit = read(values.audit);
  let session;
  try { session = readSessionRecord(values.worktree); } catch { /* Standalone audits can use a ticket slug. */ }
  const lead = session?.liveTicket ?? session?.ticket ?? values.slug;
  const postMerge = new Map();
  if (!values["passing-on"] && lead && auditRows(audit).some(row => row.verdict === "PARTIAL")) {
    // Each disclosure belongs to the ticket that owns the criterion.
    const ticketBodies = new Map([[lead, read(values.ticket)]]);
    for (const entry of values.member ?? []) {
      const separator = entry.indexOf("=");
      ticketBodies.set(entry.slice(0, separator), read(entry.slice(separator + 1)));
    }
    const approved = await verifyPostMergeWaiting({
      audit, ticketBodies, lead, operator: session?.operator?.name, worktree: values.worktree, tracker: trackerArtifacts(values.worktree),
    });
    for (const [criterion, followUp] of approved) postMerge.set(criterion, followUp);
  }
  const surface = noSurfaceMarks(audit, criteria, { worktree: values.worktree, at, rowsAudited: true });
  let table = "";
  if (session) {
    try {
      table = readFileSync(sessionDecisionTable(values.worktree), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const sources = [read(values.ticket), ...(values.member ?? []).map(entry => read(entry.slice(entry.indexOf("=") + 1)))];
  if (values.rulings) {
    try {
      sources.push(programRulings({ worktree: values.worktree, rulings: values.rulings, read })(values.rulings));
    } catch { /* An unverified or unbound rulings file cannot authorize a limitation. */ }
  }
  const knownGapProblems = criterionLimitProblems(audit, criteria, [table], sources);
  const problems = [
    ...(own.length === 0 ? ["the ticket has no acceptance criteria checklist"] : []),
    ...audited.problems,
    ...knownGapProblems,
    ...members.problems,
    ...auditProblems(audit, criteria, values.worktree, at, { passingOn: values["passing-on"] === true, statuses: ticketStatuses(values["ticket-status"] ?? [], values.worktree), waiting, marks: surface.marks, postMerge }),
    ...surface.problems,
    ...matrixProblems(JSON.parse(read(values.matrix)), criteria, surface.marks),
  ];
  const unit = unitReview(values, recorded, at, surface.marks, read);
  problems.push(...unit.problems);
  const noSurface = [...surface.marks].map(([id, mark]) => noSurfaceLine(id, mark.reason, values.slug));
  const exemptions = unit.notVisible.length ? { notVisible: unit.notVisible.map((entry) => `NOT-VISIBLE ${entry.ticket} ${entry.criterion}: ${entry.reason}`) } : {};
  for (const [key, prefix] of [["notApplicable", "N/A "], ["deliveredElsewhere", "DELIVERED-ELSEWHERE "], ["disposed", "DISPOSED "]]) {
    const lines = unit.lines.filter((line) => line.startsWith(prefix));
    if (lines.length) exemptions[key] = lines;
  }
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, criteria: criteria.map(({ id }) => id), problems, ...(knownGapProblems.length ? { knownGapProblems } : {}), ...exemptions, ...(noSurface.length ? { noSurface } : {}), ...(waiting.length ? { waiting } : {}) }, null, 2)}\n`);
  // The handoff gate records bound audits itself after reading the report.
  if (problems.length && !manifest) policyAdvisory({ code: "CRITERIA_UNVERIFIED", worktree: values.worktree, found: problems.join("; "),
    suggest: "update the criteria audit with the evidence or reason for each gap" });
  return 0;
}

/** `--ticket-status <slug>=<status>` entries as a map. */
function ticketStatuses(entries, worktree) {
  return Object.fromEntries(entries.map((entry) => {
    const match = new RegExp(String.raw`^(${workItemKey(worktree)})=([A-Z_]+)$`).exec(entry);
    if (!match) throw new Error(`--ticket-status needs <slug>=<STATUS>, got ${entry}`);
    return [match[1], match[2]];
  }));
}

/** Check a unit's applicable visual and measured evidence per criterion, page and surface. */
function unitReview(values, recorded, at, marks, read) {
  const isUnit = recorded.length > 0 || (values.member ?? []).length > 0 || (values.prd ?? []).length > 0;
  if (!values.review) {
    return { notVisible: [], lines: [], problems: isUnit ? ["this session delivers a unit (member tickets or a PRD); pass --review <review.json> and --prd <slug>=<body> for its PRD, so every member and PRD criterion is checked for applicable visual QA (unit-review.mjs)"] : [] };
  }
  const result = reviewUnit({ worktree: values.worktree, ticket: values.ticket, review: values.review, slug: values.slug, members: values.member ?? [], prds: values.prd ?? [], plans: values.plan ?? [], at, marks, read, advisoryCode: true, rulings: values["bound-inputs"] ? values.rulings : undefined });
  const problems = result.ok ? [] : result.lines.filter((line) => /^(?:GAP|PROBLEM) /.test(line)).map((line) => line.replace(/^PROBLEM /, "unit review: "));
  return { notVisible: result.notVisible, lines: result.lines, problems };
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
