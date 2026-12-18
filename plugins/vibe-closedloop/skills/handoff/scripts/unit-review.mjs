#!/usr/bin/env node
// The review of a grouped unit's completed work: every criterion of every
// ticket the unit delivers, plus its PRD's criteria for the pages it touches,
// passes BOTH a code review and a visual QA pass before the unit is ready
// (operator ruling, 2026-11-10: "ensuring all acceptance criteria is met ...
// includes both code and visual-qa"). Production acceptance testing of one
// PRD's list-page work found 33 misses that review let through, nearly all of
// one shape: a capability one list page or one surface had and a sibling page
// or the other surface did not (a column, a bulk action, a group-by option,
// a toast and Undo, a count). The audit took one row of any evidence type
// per criterion, so a source trace stood in for seeing the page, one page
// stood in for its siblings, Web stood in for Desktop, and the PRD's own
// cross-page rules were never read.
//
// Usage: unit-review.mjs --worktree <wt> --ticket <body .md> --review <review.json>
//          [--slug <ticket slug>] [--member <slug>=<body .md> ...] [--prd <slug>=<body .md> ...] [--plan <slug>=<body .md> ...]
//          [--at head] [--json] [--record <orchDir> --unit <name>] [--audit <audit .md>]
//
// Criteria: the ticket's checklist as <slug>:AC-n (`--slug`, else the
// session's ticket), each member's as <member>:AC-n, and each PRD's as
// <PRD>:<id>: an acceptance checklist item is AC-n, a line that leads with its
// own id (`**BR-8-01.** Group by ...`) keeps that id. A PRD criterion is in
// scope when it names a page the unit touches, names no page at all, or
// applies across pages; one naming only other pages is printed OUT-OF-SCOPE.
// A plan's criteria (`--plan`) are read the same way and scoped like a ticket's.
//
// review.json, written by the reviewer of the completed work:
//   {"pages": [<pages the unit touches>], "otherPages": [<the product's other page names>],
//    "surfaces": [<every surface the unit ships to, e.g. "Web", "Desktop">],
//    "listQueries": [<every grouped, sorted or paginated list query it touches, list-query-performance.mjs>],
//    "rows": [{"criterion", "part": "code", "verdict": "MET", "ref": "<file>:<line>"},
//             {"criterion", "part": "visual", "verdict": "MET", "page", "surface", "capture": "<image>"},
//             {"criterion", "part": "measured", "verdict": "MET", "command", "datasetRows", "timingMs"}]}
// Each criterion needs a MET code row whose file exists (at HEAD with
// `--at head`) and has that line, and a MET visual row for each page and each
// surface it requires: the pages and surfaces it names; every touched page
// (and, for a ticket criterion, every other page) when it says "every list
// page", "each page", "where available" and the like; every touched page when
// it names none; every declared surface when it names none or says "both
// surfaces". One capture is one page on one surface: the same image for two
// cells is refused. A unit with no user interface (a plugin or backend-only
// change) leaves pages and surfaces empty: its criteria need code rows alone,
// and one that still names a page, a surface or every page is a gap. A capture path is absolute or relative to review.json,
// and must be a PNG, JPEG, WebP or GIF. A criterion with no user-visible
// behaviour inside a UI unit ("the API rejects X") may instead have one
// visual row with verdict NOT-VISIBLE and its reason; it is refused for a
// criterion that names a page or surface or uses cross-page or cross-surface
// wording, and every accepted one prints `NOT-VISIBLE <ticket> <criterion>: <reason>`. A ticket or member
// criterion the audit marks `No surface:` with a reason and a named test (criterion-surface.mjs; `--audit`
// here, or the marks criteria-audit.mjs passes) needs no capture whatever its words name, and prints
// `NO-SURFACE <ticket> <criterion>: <reason>`; its code row is still required. A criterion that states a load time
// also needs a measured row within it, and every listed list query needs such
// a criterion naming its page and kind.
//
// A criterion that applies to fewer pages or surfaces than its words require
// ("Remove project is listed last in the bulk picker", on a unit touching
// Sessions and Documents) is declared in review.json's optional `applies`:
//   {"criterion", "pages": [...], "surfaces": [...], "reason": "<why the rest do not apply>"}
// Either list may be left out (the default then stands). Every default page or
// surface it leaves out is N/A with that reason and prints
// `N/A <ticket> <criterion>: pages <...>; surfaces <...>: <reason>`. A declaration
// is refused, and the criterion keeps every default page and surface, when it has
// no reason, lists no page, lists no surface while the review declares surfaces,
// names a page or surface the review does not know,
// drops one the criterion names, or narrows cross-page or cross-surface wording.
// Several entries for a criterion may give disjoint lists of pages. Each list
// scopes the surfaces of just those pages. Unlisted pages keep their default
// surfaces, and every named surface must still be covered on at least one page.
//
// A PRD criterion another change already delivered is listed in the optional
// `deliveredElsewhere`: {"criterion", "pr": "<owner>/<repo>#<number>"} or
// {"criterion", "ticket": "<ticket key>"}. The script looks the citation up itself
// (`gh pr view` for a pull request; the bound tracker's `tickets.statusLookup`
// provider data for a ticket) and closes the criterion only for a merged pull
// request or a ticket in the tracker's done states; it prints
// `DELIVERED-ELSEWHERE <ticket> <criterion>: <citation> <evidence>`. A row of
// this review that fails the criterion keeps it a gap, with the citation shown
// beside the failed rows. Any other answer, a failed or unavailable lookup, or a
// ticket or plan criterion leaves the criterion to its own evidence with the
// refusal as a gap. Only a closed criterion is left out of the criteria that can
// cover a list query the unit touches; a refused one is judged like any other.
//
// A gap an operator ruling leaves open (a post-merge check, a cell that cannot
// be captured, a row another change owns) is listed in the optional
// `dispositions`: {"criterion": "<ticket>:<criterion>", "rulings": "<the program's
// rulings file>", "line": <its line number>}. That file is the rulings.md of the one
// fleet program that registers this worktree, else `<orchDir>/rulings.md` with `--record`.
// `--record`, and `--rulings` at the handoff gate, must name that same file; a symlink, a
// copy or any other file is refused. The script reads that line itself
// and disposes the gap only when it is an operator ruling (rulings-check.mjs
// readOperatorRuling: the operator channel, then optionally the session record's
// operator and a channel-and-time locator, nothing else) whose verbatim answer
// or recorded question names the gap's ticket or its criterion id. Record a
// question and answer together using rulings-check.mjs --record-answer. It prints
// `DISPOSED <ticket> <criterion>: <file>:<line>: <the line>`, records it under
// `disposedGaps`, and leaves it out of `gaps` and `ok`, which the status hook
// reads. Any other line, or a file or line that cannot be read, keeps the gap.
// A disposition whose id matches no gap is a problem naming that id, except
// after a review.json shape problem (no gaps are judged then); a gap the gate
// override covers still counts as matched.
//
// Prints `GAP <ticket> <criterion>: <missing>` for every criterion without
// passing evidence, by ticket and criterion number, then a summary line (or
// JSON with --json); exits 1 on any gap or problem. With `--record`, writes the
// result to <orchDir>/evidence/unit-review-<unit>.json, which board.mjs unit
// --closed and status-audit.mjs --board read, and refuses a unit ticket on the
// board that has no criteria here.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, closeSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { auditedCriteria, criteriaStates, memberCriteria } from "./criteria-list.mjs";
import { ACROSS_PAGES, ACROSS_SURFACES, KNOWN_SURFACES, LOCAL_CRITERION_ID, namedSurfaces, namesIn, noSurfaceLine, noSurfaceMarks } from "./criterion-surface.mjs";
import { listQueryGaps, listQueryShapeProblems, measuredMissing } from "./list-query-performance.mjs";
import { readOperatorRuling, rulingNamesScope } from "./rulings-check.mjs";
import { capturedJson, firstLine } from "../../../lib/vibe/scripts/captured-json.mjs";
import { readBoard } from "../../fleet-orchestrator/scripts/ticket-units.mjs";
import { workItem } from "../../vibe/scripts/tracker-key.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { evidenceFingerprint } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { fleetProgramsFor } = await vibeCore("lib/vibe/scripts/capture-ledger.mjs");
const { resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { unitReviewFile } = await vibeCore("lib/handoff/scripts/unit-review-record.mjs");
const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { sessionGateOverride } = await vibeCore("lib/handoff/scripts/gate-override.mjs");

export const Part = Object.freeze({ Code: "code", Visual: "visual", Measured: "measured" });
export const Origin = Object.freeze({ Ticket: "ticket", Prd: "prd" });

// The bound tracker's ticket key and document slug prefixes (provider data); none match without a tracker.
const slugPattern = workItem;
const documentPrefix = () => new RegExp(providerDataOr(sessionBinding(null), "tickets", "documentPrefix", "(?!)"));
const ID_LINE = /^\s*(?:[-*]\s+(?:\[[ xX]\]\s*)?)?(?:\*\*)?([A-Z]{1,6}-\d+(?:[-.]\d+)*)\.?(?:\*\*)?[.:]?\s+(\S.*)$/;
export const NOT_VISIBLE = "NOT-VISIBLE";
const CODE_REF = /^(.+?):(\d+)(?:-(\d+))?$/;
const PR_CITATION = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const LOOKUP_TIMEOUT_MS = 30_000;
/** Refusing lookups: a caller that injects none closes no criterion as delivered elsewhere. */
const NO_LOOKUPS = Object.freeze({
  pullRequest: () => ({ problem: "no pull request lookup is available" }),
  ticketStatus: () => ({ problem: "no ticket status lookup is available" }),
});
const IMAGE_MAGIC = [[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x47, 0x49, 0x46, 0x38], [0x52, 0x49, 0x46, 0x46]];

/** The PRD's criteria: checklist items under an acceptance heading, and lines that lead with their own id. */
export function prdCriteria(slug, body) {
  const found = new Map();
  for (const { id, text } of criteriaStates(body)) {
    const own = ID_LINE.exec(`- ${text}`);
    const key = own && !documentPrefix().test(own[1]) ? own[1] : id;
    found.set(key, { id: `${slug}:${key}`, text: own && key === own[1] ? own[2] : text, origin: Origin.Prd });
  }
  for (const line of body.split("\n")) {
    const match = ID_LINE.exec(line);
    if (!match || documentPrefix().test(match[1]) || found.has(match[1])) continue;
    found.set(match[1], { id: `${slug}:${match[1]}`, text: match[2].trim(), origin: Origin.Prd });
  }
  return [...found.values()];
}

/** The pages and surfaces a criterion needs a capture for, or null when a PRD criterion is out of the unit's scope. */
export function requiredCells(criterion, review) {
  const pages = review.pages;
  const named = namesIn(criterion.text, [...pages, ...review.otherPages]);
  const across = ACROSS_PAGES.test(criterion.text);
  let required;
  if (criterion.origin === Origin.Prd) {
    const touched = named.filter((page) => includesName(pages, page));
    if (named.length > 0 && touched.length === 0 && !across) return null;
    required = across || named.length === 0 ? pages : touched;
  } else if (across) {
    required = [...pages, ...review.otherPages];
  } else {
    required = named.length > 0 ? named : pages;
  }
  const declared = review.surfaces;
  const surfaceNames = [...declared, ...KNOWN_SURFACES.filter((surface) => !includesName(declared, surface))];
  const surfacesNamed = namesIn(criterion.text, surfaceNames);
  const surfaces = ACROSS_SURFACES.test(criterion.text) || surfacesNamed.length === 0
    ? [...new Set([...declared, ...surfacesNamed])]
    : surfacesNamed;
  return { pages: [...new Set(required)], surfaces };
}

/**
 * The cells of a criterion with an `applies` declaration, and the default pages and surfaces it leaves N/A, or the
 * refusal that keeps the default cells: a declaration needs its reason and at least one page, names only pages and
 * surfaces the review knows, and never drops one the criterion names or narrows its cross-page or cross-surface wording.
 */
function declaredGroup(criterion, cells, entry, review) {
  if (typeof entry.reason !== "string" || !entry.reason.trim()) {
    return { refusal: "the pages and surfaces it applies to need the reason the others do not; until then every page and surface stays required" };
  }
  const knownPages = [...review.pages, ...review.otherPages];
  const knownSurfaces = [...review.surfaces, ...KNOWN_SURFACES.filter((surface) => !includesName(review.surfaces, surface))];
  const pages = entry.pages ?? cells.pages;
  const surfaces = entry.surfaces ?? cells.surfaces;
  if (pages.length === 0) return { refusal: "it lists no page; a criterion with nothing to see takes a NOT-VISIBLE row" };
  if (surfaces.length === 0 && review.surfaces.length > 0) return { refusal: "it lists no surface; a criterion with nothing to see takes a NOT-VISIBLE row" };
  const unknownPage = pages.find((page) => !includesName(knownPages, page));
  if (unknownPage) return { refusal: `${unknownPage} is not a page of this review` };
  const unknownSurface = surfaces.find((surface) => !includesName(knownSurfaces, surface));
  if (unknownSurface) return { refusal: `${unknownSurface} is not a surface of this review` };
  if (entry.pages && ACROSS_PAGES.test(criterion.text)) return { refusal: "the criterion applies across pages, so it cannot be narrowed" };
  if (entry.surfaces && ACROSS_SURFACES.test(criterion.text)) return { refusal: "the criterion applies across surfaces, so it cannot be narrowed" };
  return { pages, surfaces, reason: entry.reason.trim() };
}

/** Validate named coverage across the resulting page/surface groups and identify the omitted cells. */
function declaredCells(criterion, cells, entries, review) {
  const groups = entries.map(entry => declaredGroup(criterion, cells, entry, review));
  const invalid = groups.find(group => group.refusal);
  if (invalid) return invalid;
  const extraPages = cells.pages.filter(page => !groups.some(group => includesName(group.pages, page)));
  const byPage = groups.length > 1;
  const covered = byPage && extraPages.length ? [...groups, { pages: extraPages, surfaces: cells.surfaces }] : groups;
  // A PRD criterion's untouched page was never required, so leaving it out cannot drop it.
  const dropped = ["pages", "surfaces"].flatMap(key => namesIn(criterion.text, cells[key])
    .filter(name => !covered.some(group => group.pages.length && includesName(group[key], name))));
  if (dropped.length) return { refusal: `it drops ${dropped.join(", ")}, which the criterion names` };
  const notApplicable = groups.flatMap(group => {
    const surfaces = cells.surfaces.filter(surface => !includesName(group.surfaces, surface));
    const pages = byPage ? group.pages.filter(page => includesName(cells.pages, page)) : extraPages;
    return (byPage ? surfaces.length && pages.length : pages.length || surfaces.length)
      ? [{ pages, surfaces, reason: group.reason }] : [];
  });
  return { groups: covered, notApplicable };
}

/**
 * The verified evidence that a PRD criterion was delivered elsewhere, or the refusal that leaves it to its own
 * evidence. Only the lookup's answer counts: a merged pull request (state MERGED with its merge time), or a ticket the
 * tracker reports in a done state.
 */
function deliveredCitation(criterion, entry, lookups) {
  if (criterion.origin !== Origin.Prd) return { refusal: "only a PRD criterion can be delivered elsewhere; this unit's own criteria need their own evidence" };
  if (typeof entry.pr === "string") {
    const match = PR_CITATION.exec(entry.pr.trim());
    if (!match) return { refusal: `${JSON.stringify(entry.pr)} is not <owner>/<repo>#<number>; name the repository` };
    const citation = `${match[1]}#${match[2]}`;
    const answer = lookups.pullRequest(match[1], Number(match[2]));
    if (answer.problem) return { refusal: `${citation} could not be verified (${answer.problem})` };
    if (answer.state !== "MERGED" || !answer.mergedAt) return { refusal: `${citation} is ${answer.state ?? "in no known state"}, not merged` };
    return { citation, evidence: `merged ${answer.mergedAt}` };
  }
  const slug = entry.ticket.trim();
  if (!slugPattern().test(slug)) return { refusal: `${JSON.stringify(entry.ticket)} is not a ticket key` };
  const answer = lookups.ticketStatus(slug);
  if (answer.problem) return { refusal: `${slug} could not be verified (${answer.problem})` };
  if (answer.done !== true) return { refusal: `${slug} is ${answer.status}, not done` };
  return { citation: slug, evidence: answer.status };
}

/**
 * The gaps a cited operator ruling disposes, and the rest. A disposition names a gap by its `<ticket>:<criterion>` id
 * and cites one line of a program rulings file; `read(file)` returns the file's text. The line must be an operator
 * ruling (rulings-check.mjs readOperatorRuling, with `operator` as the configured operator's name) whose answer or recorded question names the gap's ticket, or its criterion id when that id is not a bare
 * `AC-n` (those repeat across tickets). Anything else, including a file or line that cannot be read, keeps the gap
 * counted with the refusal added to what it is missing; no other field of the disposition is read. A disposition whose
 * id matches none of `gapIds` (by default the gaps given; null skips the check) is a problem naming that id, never
 * silently ignored.
 */
export function disposeGaps(gaps, dispositions = [], { read, operator = null, gapIds = gaps.map((gap) => `${gap.ticket}:${gap.criterion}`) }) {
  const byId = new Map();
  const problems = [];
  for (const entry of dispositions) {
    if (byId.has(entry.criterion)) problems.push(`more than one disposition for ${entry.criterion}`);
    else byId.set(entry.criterion, entry);
  }
  const remaining = [];
  const disposed = [];
  for (const gap of gaps) {
    const entry = byId.get(`${gap.ticket}:${gap.criterion}`);
    if (!entry) {
      remaining.push(gap);
      continue;
    }
    const cited = citedRuling(gap, entry, read, operator);
    if (cited.refusal) remaining.push({ ...gap, missing: [...gap.missing, `disposition refused: ${cited.refusal}`] });
    else disposed.push({ ...gap, rulings: entry.rulings, line: entry.line, ruling: cited.text });
  }
  const known = gapIds === null ? null : new Set(gapIds);
  for (const id of known ? byId.keys() : []) {
    if (!known.has(id)) problems.push(`disposition for ${id} matches no gap in this review; check its <ticket>:<criterion> id`);
  }
  return { gaps: remaining, disposed, problems };
}

function citedRuling(gap, entry, read, operator) {
  let text;
  try { text = read(entry.rulings); }
  catch (error) { return { refusal: `${entry.rulings} cannot be read (${error instanceof Error ? error.message : String(error)})` }; }
  const lines = text.split("\n");
  const line = lines[entry.line - 1];
  if (line === undefined) return { refusal: `${entry.rulings} has no line ${entry.line} (${lines.length} lines)` };
  const { ruling, problem } = readOperatorRuling(line, { operator });
  if (!ruling) return { refusal: `${entry.rulings}:${entry.line} ${problem}` };
  const names = [gap.ticket, ...(LOCAL_CRITERION_ID.test(gap.criterion) ? [] : [gap.criterion])];
  if (![ruling.quote, ruling.question].some(words => rulingNamesScope(words, names, { exact: true }))) {
    return { refusal: `the operator ruling at ${entry.rulings}:${entry.line} names neither ${gap.ticket} nor ${gap.ticket} ${gap.criterion} in its quoted words${ruling.question ? " or recorded question" : ""}` };
  }
  return { text: line.trim() };
}

/** The entries of an optional review.json list keyed by criterion, and the problems of entries for unknown or repeated criteria. */
function entriesByCriterion(list, key, known, combine = null) {
  const byId = new Map();
  const problems = [];
  for (const entry of list ?? []) {
    if (!known.has(entry.criterion)) problems.push(`${key} entry for ${entry.criterion}, which the unit does not list`);
    else if (!byId.has(entry.criterion)) byId.set(entry.criterion, combine ? [entry] : entry);
    else if (!combine?.(byId.get(entry.criterion), entry)) problems.push(`more than one ${key} entry for ${entry.criterion}`);
  }
  return { byId, problems };
}

/**
 * Every criterion's gaps against the review rows; `capture` and `codeRef` check one row's evidence, and `lookups`
 * (`pullRequest(repo, number)`, `ticketStatus(slug)`) verify a delivered-elsewhere citation; without them none closes.
 */
export function reviewGaps(criteria, review, { codeRef = () => null, capture = () => ({ problem: null, sha256: null }), anchor = "unit", marks = new Map(), lookups = NO_LOOKUPS, advisoryCode = false } = {}) {
  const gaps = [];
  if (advisoryCode && Array.isArray(review?.rows)) {
    review = { ...review, rows: review.rows.filter(row => row?.part !== Part.Code) };
  }
  const problems = shapeProblems(review);
  if (problems.length > 0) return { gaps, problems, outOfScope: [], notVisible: [] };
  const known = new Set(criteria.map(({ id }) => id));
  const rows = review.rows;
  for (const row of rows) {
    if (!known.has(row?.criterion)) problems.push(`review row for ${row?.criterion ?? "(no criterion)"}, which the unit does not list`);
  }
  problems.push(...captureReuse(rows, capture));
  const declarations = entriesByCriterion(review.applies, "applies", known, (entries, entry) => {
    if (!entry.pages?.length || entries.some(previous => !previous.pages?.length || previous.pages.some(page => includesName(entry.pages, page)))) return false;
    entries.push(entry);
    return true;
  });
  const citations = entriesByCriterion(review.deliveredElsewhere, "deliveredElsewhere", known);
  problems.push(...declarations.problems, ...citations.problems);
  const outOfScope = [];
  const notVisible = [];
  const noSurface = [];
  const notApplicable = [];
  const deliveredElsewhere = [];
  for (const criterion of criteria) {
    const required = requiredCells(criterion, review);
    if (required === null) {
      outOfScope.push(criterion);
      continue;
    }
    const missing = [];
    const own = rows.filter((row) => row?.criterion === criterion.id);
    const failed = own.filter((row) => row.verdict !== "MET" && row.verdict !== NOT_VISIBLE).map(failedRow);
    const cited = citations.byId.get(criterion.id);
    const delivered = cited ? deliveredCitation(criterion, cited, lookups) : null;
    if (delivered?.citation && failed.length === 0) {
      deliveredElsewhere.push({ ...splitId(criterion.id), citation: delivered.citation, evidence: delivered.evidence });
      continue;
    }
    if (delivered?.citation) {
      gaps.push({ ...splitId(criterion.id), missing: [`delivered elsewhere by ${delivered.citation} (${delivered.evidence}), but this unit's own review fails it`, ...failed] });
      continue;
    }
    if (delivered) missing.push(`delivered elsewhere refused: ${delivered.refusal}`);
    const marked = marks.get(criterion.id);
    const visible = review.pages.length === 0 ? namedSurfaces(criterion, [...review.otherPages, ...KNOWN_SURFACES], marks) : [];
    if (visible.length > 0) missing.push(`names ${visible.join(", ")}, so it is user-visible and needs visual QA, but the review declares no pages or surfaces`);
    const exempt = marked ? null : notVisibleRow(criterion, own, review, missing);
    if (marked) noSurface.push({ ...splitId(criterion.id), reason: marked.reason });
    if (exempt) notVisible.push({ ...splitId(criterion.id), reason: exempt.reason.trim() });
    missing.push(...failed);
    if (!advisoryCode) {
      const code = own.filter((row) => row.part === Part.Code && row.verdict === "MET");
      const codeProblems = code.map((row) => codeRef(row.ref)).filter(Boolean);
      if (code.length === 0) missing.push("no code review row (file:line)");
      else if (codeProblems.length === code.length) missing.push(...codeProblems);
    }
    const declared = declarations.byId.get(criterion.id);
    const scoped = declared && !exempt && !marked ? declaredCells(criterion, required, declared, review) : null;
    if (scoped?.refusal) missing.push(`declaration refused: ${scoped.refusal}`);
    const groups = exempt || marked ? [] : scoped?.groups ?? [required];
    for (const na of scoped?.notApplicable ?? []) notApplicable.push({ ...splitId(criterion.id), ...na });
    const cells = groups.flatMap(({ pages, surfaces }) => pages.flatMap(page => surfaces.map(surface => ({ page, surface }))));
    for (const { page, surface } of cells) {
        const visual = own.filter((row) => row.part === Part.Visual && row.verdict === "MET" && sameName(row.page, page) && sameName(row.surface, surface));
        const checked = visual.map((row) => capture(row.capture).problem);
        if (visual.length === 0) missing.push(`no visual QA capture for ${page} on ${surface}`);
        else if (checked.every(Boolean)) missing.push(`${page} on ${surface}: ${checked[0]}`);
    }
    missing.push(...measuredMissing(criterion, own));
    if (missing.length > 0) gaps.push({ ...splitId(criterion.id), missing });
  }
  const closed = new Set(deliveredElsewhere.map((entry) => `${entry.ticket}:${entry.criterion}`));
  const inScope = criteria.filter((criterion) => !outOfScope.includes(criterion) && !closed.has(criterion.id));
  const namesPage = (text, page) => namesIn(text, [page]).length > 0 || ACROSS_PAGES.test(text);
  gaps.push(...listQueryGaps(review.listQueries, inScope, { anchor, namesPage, codeRef }));
  return { gaps, problems, outOfScope, notVisible, ...(noSurface.length > 0 ? { noSurface } : {}),
    ...(notApplicable.length > 0 ? { notApplicable } : {}), ...(deliveredElsewhere.length > 0 ? { deliveredElsewhere } : {}) };
}

/** What one review row the unit failed is missing, as its gap reads it. */
function failedRow(row) {
  return `${row.part} ${row.verdict ?? "with no verdict"}${row.note ? ` (${row.note})` : ""}`;
}

/** One line per gap, by ticket then criterion number, for the operator. */
export function gapLines({ gaps, problems, outOfScope, notVisible = [], noSurface = [], notApplicable = [], deliveredElsewhere = [], disposedGaps = [] }) {
  const order = (id) => id.split(/[^0-9]+/).filter(Boolean).map(Number);
  const sorted = [...gaps].sort((a, b) => a.ticket.localeCompare(b.ticket) || compareNumbers(order(a.criterion), order(b.criterion)) || a.criterion.localeCompare(b.criterion));
  return [
    ...problems.map((problem) => `PROBLEM ${problem}`),
    ...sorted.map((gap) => `GAP ${gap.ticket} ${gap.criterion}: ${gap.missing.join("; ")}`),
    ...notVisible.map((entry) => `NOT-VISIBLE ${entry.ticket} ${entry.criterion}: ${entry.reason}`),
    ...noSurface.map((entry) => noSurfaceLine(`${entry.ticket}:${entry.criterion}`, entry.reason)),
    ...notApplicable.map((entry) => `N/A ${entry.ticket} ${entry.criterion}: ${[["pages", entry.pages], ["surfaces", entry.surfaces]]
      .filter(([, names]) => names.length > 0).map(([kind, names]) => `${kind} ${names.join(", ")}`).join("; ")}: ${entry.reason}`),
    ...deliveredElsewhere.map((entry) => `DELIVERED-ELSEWHERE ${entry.ticket} ${entry.criterion}: ${entry.citation} ${entry.evidence}`),
    ...disposedGaps.map((entry) => `DISPOSED ${entry.ticket} ${entry.criterion}: ${entry.rulings}:${entry.line}: ${entry.ruling}`),
    ...outOfScope.map((criterion) => `OUT-OF-SCOPE ${criterion.id.replace(":", " ")}: names only pages the unit does not touch`),
  ];
}

/** The criteria the unit is reviewed against: the ticket's, every member's and every PRD's. */
export function unitCriteria({ slug, ticket, members = [], prds = [], plans = [], recorded = [], read = file => readFileSync(file, "utf8") }) {
  const audited = auditedCriteria(ticket);
  const own = audited.criteria.map(({ id, text }) => ({ id: `${slug}:${id}`, text, origin: Origin.Ticket }));
  const memberSet = memberCriteria(members, recorded, read);
  const problems = [...(own.length === 0 ? ["the ticket has no acceptance criteria checklist"] : []), ...audited.problems, ...memberSet.problems];
  const documentCriteria = (entries, flag, kind, origin) => entries.flatMap((entry) => {
    const at = entry.indexOf("=");
    const document = entry.slice(0, at);
    if (at <= 0 || !slugPattern().test(document)) throw new Error(`${flag} needs <slug>=<${kind} body file>, got ${entry}`);
    const criteria = prdCriteria(document, read(entry.slice(at + 1))).map((criterion) => ({ ...criterion, origin }));
    if (criteria.length === 0) problems.push(`${kind} ${document} has no criteria this review can read (an acceptance checklist or lines that lead with an id)`);
    return criteria;
  });
  const fromPrds = documentCriteria(prds, "--prd", "PRD", Origin.Prd);
  const fromPlans = documentCriteria(plans, "--plan", "plan", Origin.Ticket);
  return { criteria: [...own, ...memberSet.criteria.map((criterion) => ({ ...criterion, origin: Origin.Ticket })), ...fromPlans, ...fromPrds], problems };
}

function shapeProblems(review) {
  const problems = [];
  for (const key of ["pages", "surfaces"]) {
    if (!Array.isArray(review?.[key]) || review[key].some((entry) => typeof entry !== "string" || !entry.trim())) {
      problems.push(`review.json needs ${key} as a list of names (both empty only for a unit with no user interface)`);
    }
  }
  if (Array.isArray(review?.pages) && Array.isArray(review?.surfaces) && (review.pages.length === 0) !== (review.surfaces.length === 0)) {
    problems.push("review.json declares pages without surfaces, or surfaces without pages; a unit with a user interface names both, one with none leaves both empty");
  }
  if (review?.otherPages !== undefined && (!Array.isArray(review.otherPages) || review.otherPages.some((entry) => typeof entry !== "string"))) problems.push("review.json otherPages must be a list of page names");
  problems.push(...listQueryShapeProblems(review?.listQueries));
  const names = (list) => list === undefined || (Array.isArray(list) && list.every((entry) => typeof entry === "string" && entry.trim()));
  optionalEntries(review?.applies, "applies", problems, (entry) => (entry.pages !== undefined || entry.surfaces !== undefined) && names(entry.pages) && names(entry.surfaces),
    "needs criterion, and pages or surfaces as lists of names");
  optionalEntries(review?.deliveredElsewhere, "deliveredElsewhere", problems, (entry) => (typeof entry.pr === "string") !== (typeof entry.ticket === "string"),
    "needs criterion and one of pr (<owner>/<repo>#<number>) or ticket");
  optionalEntries(review?.dispositions, "dispositions", problems, (entry) => typeof entry.rulings === "string" && entry.rulings.trim() !== "" && Number.isInteger(entry.line) && entry.line > 0,
    "needs criterion (the gap's <ticket>:<criterion>), rulings (the rulings file) and line (its line number)");
  if (!Array.isArray(review?.rows)) problems.push("review.json needs rows");
  else {
    review.rows.forEach((row, index) => {
      if (!Object.values(Part).includes(row?.part)) problems.push(`review row ${index + 1} needs part "code", "visual" or "measured"`);
      else if (row.part === Part.Code && typeof row.ref !== "string") problems.push(`review row ${index + 1} (code) needs ref <file>:<line>`);
      else if (row.part === Part.Visual && row.verdict !== NOT_VISIBLE && ["page", "surface", "capture"].some((key) => typeof row[key] !== "string" || !row[key].trim())) problems.push(`review row ${index + 1} (visual) needs page, surface and capture`);
    });
  }
  review.otherPages ??= [];
  return problems;
}

/** Shape problems of an optional review.json list whose entries each name a criterion. */
function optionalEntries(list, key, problems, valid, need) {
  if (list === undefined) return;
  if (!Array.isArray(list)) {
    problems.push(`review.json ${key} must be a list`);
    return;
  }
  list.forEach((entry, index) => {
    if (typeof entry?.criterion !== "string" || !valid(entry)) problems.push(`review.json ${key} entry ${index + 1} ${need}`);
  });
}

function captureReuse(rows, capture) {
  const cells = new Map();
  for (const row of rows.filter((entry) => entry?.part === Part.Visual && entry.verdict === "MET")) {
    const { sha256 } = capture(row.capture);
    if (!sha256) continue;
    const cell = `${row.page.toLowerCase()} on ${row.surface.toLowerCase()}`;
    cells.set(sha256, new Set([...(cells.get(sha256) ?? []), cell]));
  }
  return [...cells.values()].filter((set) => set.size > 1).map((set) => `one capture stands in for ${[...set].join(" and ")}; each page on each surface needs its own capture`);
}

/**
 * An accepted NOT-VISIBLE visual row for a criterion, or null. Refusals go to `missing`: a row needs its
 * reason, and only a criterion naming no page or surface, with no cross-page or cross-surface wording, may have one.
 */
function notVisibleRow(criterion, own, review, missing) {
  const row = own.find((entry) => entry.part === Part.Visual && entry.verdict === NOT_VISIBLE);
  if (!row) return null;
  if (typeof row.reason !== "string" || !row.reason.trim()) {
    missing.push("a NOT-VISIBLE row needs its reason");
    return null;
  }
  const named = namedSurfaces(criterion, [...review.pages, ...review.otherPages, ...review.surfaces, ...KNOWN_SURFACES]);
  if (named.length > 0) {
    missing.push(`NOT-VISIBLE is refused: it names ${[...new Set(named)].join(", ")}, so it needs visual QA`);
    return null;
  }
  return row;
}

function splitId(id) {
  return { ticket: id.slice(0, id.indexOf(":")), criterion: id.slice(id.indexOf(":") + 1) };
}

function compareNumbers(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

function includesName(list, name) {
  return list.some((entry) => sameName(entry, name));
}

function sameName(a, b) {
  return typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Checks a `file:line` ref against the worktree or HEAD. */
function codeRefChecker(worktree, at) {
  return (ref) => {
    const match = CODE_REF.exec(String(ref ?? "").trim());
    if (!match) return `code ref ${JSON.stringify(ref)} is not <file>:<line>`;
    const [, file, start, end] = match;
    let text;
    try {
      text = at === "head"
        ? execFileSync("git", ["-C", worktree, "show", `HEAD:${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })
        : readFileSync(path.join(worktree, file), "utf8");
    } catch {
      return `code ref ${file} does not exist ${at === "head" ? "at HEAD" : "in the worktree"}`;
    }
    const lines = text.split("\n").length;
    return Number(end ?? start) > lines || Number(start) < 1 ? `code ref ${ref} is past the end of ${file} (${lines} lines)` : null;
  };
}

/** Checks a capture is a real image file; memoized by path. */
function captureChecker(base) {
  const seen = new Map();
  return (file) => {
    const resolved = path.resolve(base, String(file ?? ""));
    if (!seen.has(resolved)) seen.set(resolved, checkCapture(resolved));
    return seen.get(resolved);
  };
}

function checkCapture(file) {
  if (!existsSync(file)) return { problem: `capture ${file} does not exist`, sha256: null };
  let print;
  try { print = evidenceFingerprint(file); }
  catch (error) { return { problem: `capture ${file}: ${error instanceof Error ? error.message : String(error)}`, sha256: null }; }
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  const image = IMAGE_MAGIC.some((magic) => magic.every((byte, index) => head[index] === byte))
    && (head[0] !== 0x52 || head.subarray(8, 12).toString("latin1") === "WEBP");
  return image ? { problem: null, sha256: print.sha256 } : { problem: `capture ${file} is not a PNG, JPEG, WebP or GIF image`, sha256: null };
}

function anchorSlug(worktree) {
  try {
    const record = readSessionRecord(worktree);
    return { slug: record?.liveTicket ?? record?.ticket ?? null, members: record?.memberTickets ?? [], operator: record?.operator?.name ?? null };
  } catch {
    return { slug: null, members: [], operator: null };
  }
}

/** `gh pr view`'s state and merge time for a pull request, or the problem that kept it from answering. */
export function pullRequestLookup({ gh = "gh", run = spawnSync } = {}) {
  return (repo, number) => {
    const result = run(gh, ["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: LOOKUP_TIMEOUT_MS });
    if (result.error || result.status !== 0) return { problem: `gh pr view failed: ${firstLine(result.stderr) || result.error?.message || `exit ${result.status}`}` };
    try {
      const { state, mergedAt } = capturedJson(result.stdout);
      return { state, mergedAt: mergedAt ?? null };
    } catch {
      return { problem: `gh pr view answered something other than JSON: ${firstLine(result.stdout)}` };
    }
  };
}

// Run in a child so the review stays synchronous: GET the url with the key from the named environment variable, and
// print only the status field of the answer (inside its envelope when it has one), or the problem.
const FETCH_STATUS = `
const [url, tokenEnv, envelope, field] = process.argv.slice(1);
const say = (value) => process.stdout.write(JSON.stringify(value));
let response;
try {
  response = await fetch(url, { headers: { Authorization: "Bearer " + process.env[tokenEnv], Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
} catch (error) {
  const cause = error?.cause?.code ?? error?.cause?.message;
  say({ failed: (error?.message || "fetch failed") + (cause ? " (" + cause + ")" : "") });
  process.exit(0);
}
if (!response.ok) say({ problem: "HTTP " + response.status });
else {
  let body;
  try { body = await response.json(); } catch (error) {
    if (error?.name === "SyntaxError") say({ problem: "a body that is not JSON (" + (response.headers.get("content-type") || "no content type") + ")" });
    else {
      const cause = error?.cause?.code ?? error?.cause?.message;
      say({ failed: (error?.message || "reading the answer failed") + (cause ? " (" + cause + ")" : "") });
    }
    process.exit(0);
  }
  const document = envelope && body && typeof body === "object" && body[envelope] !== undefined ? body[envelope] : body;
  const status = document && typeof document === "object" ? document[field] : undefined;
  say(typeof status === "string" && body?.success !== false ? { status } : { problem: "the answer has no " + field });
}`;

/**
 * The bound tracker's status for a ticket, read through its provider's `tickets.statusLookup`
 * (`{url: "https://...{slug}...", tokenEnv, envelope?, statusField, done: [<done states>]}`), or the problem that kept
 * it from answering. The key stays in the child's environment: it is never an argument and never printed.
 */
export function ticketStatusLookup(spec, { env = process.env, run = spawnSync } = {}) {
  return (slug) => {
    if (!validStatusLookup(spec)) return { problem: "the bound tracker declares no status lookup" };
    if (!env[spec.tokenEnv]) return { problem: `${spec.tokenEnv} is not set` };
    const url = spec.url.replaceAll("{slug}", encodeURIComponent(slug));
    const result = run(process.execPath, ["--input-type=module", "-e", FETCH_STATUS, url, spec.tokenEnv, spec.envelope ?? "", spec.statusField],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: LOOKUP_TIMEOUT_MS });
    if (result.error || result.status !== 0) return { problem: `the tracker lookup failed: ${firstLine(result.stderr) || result.error?.message || `exit ${result.status}`}` };
    let answer;
    try { answer = capturedJson(result.stdout); } catch { return { problem: "the tracker lookup printed no answer" }; }
    if (typeof answer?.failed === "string") return { problem: `the tracker lookup failed: ${answer.failed}` };
    if (typeof answer?.status !== "string") return { problem: `the tracker answered ${answer?.problem ?? "nothing readable"}` };
    return { status: answer.status, done: spec.done.includes(answer.status) };
  };
}

function validStatusLookup(spec) {
  return typeof spec?.url === "string" && spec.url.startsWith("https://") && spec.url.includes("{slug}")
    && typeof spec.tokenEnv === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.tokenEnv)
    && typeof spec.statusField === "string" && spec.statusField !== "" && (spec.envelope === undefined || typeof spec.envelope === "string")
    && Array.isArray(spec.done) && spec.done.length > 0 && spec.done.every((status) => typeof status === "string");
}

/** The real lookups for one review run, each citation asked once. */
function defaultLookups(worktree) {
  const memo = (lookup) => {
    const seen = new Map();
    return (...key) => {
      const id = key.join("#");
      if (!seen.has(id)) seen.set(id, lookup(...key));
      return seen.get(id);
    };
  };
  return {
    pullRequest: memo(pullRequestLookup()),
    ticketStatus: memo(ticketStatusLookup(providerDataOr(sessionBinding(worktree), "tickets", "statusLookup", null))),
  };
}


/** Reviews a unit's completed work from files: the criteria, the gaps and the operator's lines. */
export function reviewUnit({ worktree, ticket, review, body, slug, members = [], prds = [], plans = [], at, unitTickets, marks, audit, lookups, rulings, record, advisoryCode = false, read = file => readFileSync(file, "utf8") }) {
  const session = anchorSlug(worktree);
  const anchor = slug ?? session.slug;
  if (!anchor || !slugPattern(worktree).test(anchor)) throw new Error("name the ticket with --slug <slug>; the worktree has no session ticket");
  // A board unit supplies its own membership. Session members only default a standalone session review.
  const recorded = unitTickets === undefined && anchor === session.slug ? session.members : [];
  const { criteria, problems: criteriaProblems } = unitCriteria({ slug: anchor, ticket: read(ticket), members, prds, plans, recorded, read });
  const parsed = JSON.parse(read(review));
  for (const key of ["rows", "applies", "deliveredElsewhere", "dispositions"]) {
    if (Array.isArray(parsed?.[key])) parsed[key] = parsed[key].map((row) => (LOCAL_CRITERION_ID.test(row?.criterion ?? "") ? { ...row, criterion: `${anchor}:${row.criterion}` } : row));
  }
  const tickets = [anchor, ...members.map((entry) => entry.slice(0, entry.indexOf("=")))];
  const surface = audit ? noSurfaceMarks(read(audit), auditCriteria(criteria, anchor, tickets), { worktree, at }) : { marks: marks ?? new Map(), problems: [] };
  const unitMarks = new Map([...surface.marks].map(([id, mark]) => [LOCAL_CRITERION_ID.test(id) ? `${anchor}:${id}` : id, mark]));
  const result = reviewGaps(criteria, parsed, { codeRef: codeRefChecker(worktree, at), capture: captureChecker(path.dirname(path.resolve(review))), anchor, marks: unitMarks, lookups: lookups ?? defaultLookups(worktree), advisoryCode });
  result.problems.unshift(...criteriaProblems, ...surface.problems);
  const override = sessionGateOverride(worktree, execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), "unit review");
  const overrideTickets = new Set(override ? [override.ticket] : []);
  const coveredGaps = [];
  const gapIds = shapeProblems(parsed).length > 0 ? null : result.gaps.map((gap) => `${gap.ticket}:${gap.criterion}`);
  result.gaps = result.gaps.filter((gap) => {
    const criterion = `${gap.ticket}:${gap.criterion}`;
    const row = parsed.rows?.find((entry) => entry?.criterion === criterion && typeof entry.override === "string"
      && overrideTickets.has(entry.override));
    if (!row) return true;
    coveredGaps.push({ ...gap, override: row.override });
    return false;
  });
  const reviewDir = path.dirname(path.resolve(review));
  const disposal = disposeGaps(result.gaps, (Array.isArray(parsed.dispositions) ? parsed.dispositions : []).map((entry) => ({ ...entry, rulings: path.resolve(reviewDir, String(entry?.rulings ?? "")) })),
    { read: programRulings({ worktree, record, rulings, read }), operator: session.operator, gapIds });
  result.gaps = disposal.gaps;
  result.disposedGaps = disposal.disposed;
  result.problems.push(...disposal.problems);
  for (const missing of (unitTickets ?? []).filter((entry) => !tickets.includes(entry))) result.problems.push(`unit ticket ${missing} has no criteria in this review; pass --member ${missing}=<its body>`);
  const ok = result.gaps.length === 0 && result.problems.length === 0;
  const headRead = spawnSync("git", ["-C", worktree, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  const head = headRead.status === 0 ? headRead.stdout.trim() : null;
  const notApplicable = result.notApplicable ?? [];
  const deliveredElsewhere = result.deliveredElsewhere ?? [];
  const closedCounts = [[deliveredElsewhere.length, "delivered elsewhere"], [notApplicable.length, "with N/A pages or surfaces"], [result.disposedGaps.length, "disposed by operator rulings"]].filter(([count]) => count > 0).map(([count, what]) => `, ${count} ${what}`).join("");
  const lines = [...gapLines(result), `unit review: ${criteria.length - result.outOfScope.length} criteria, ${result.gaps.length} with gaps, ${result.problems.length} problems, ${result.outOfScope.length} out of scope${closedCounts}`];
  return { ok, head, tickets, criteria: criteria.map(({ id }) => id), outOfScope: result.outOfScope.map(({ id }) => id), notVisible: result.notVisible,
    noSurface: result.noSurface ?? [], notApplicable, deliveredElsewhere, gaps: result.gaps, disposedGaps: result.disposedGaps, coveredGaps, problems: result.problems, lines };
}

/** Reads a disposition's cited file only when it is the program's own rulings file, never a symlink to it or a copy. */
function programRulings({ worktree, record, rulings, read }) {
  return (cited) => {
    const recorded = record && path.join(resolveWorkDir(record).dir, "rulings.md");
    const registered = fleetProgramsFor(worktree).map((dir) => path.join(dir, "rulings.md"));
    const [program, ...others] = registered.length ? registered : [recorded].filter(Boolean);
    if (!program || others.length) throw new Error("no program is known: register this worktree as a writer of one fleet program, or record with --record");
    for (const file of [program, cited, rulings, recorded].filter(Boolean)) {
      if (lstatSync(file).isSymbolicLink()) throw new Error("a rulings file must not be a symlink");
      if (realpathSync(file) !== realpathSync(program)) throw new Error(`${file} is not the program's rulings file ${program}`);
    }
    return read(rulings ?? program);
  };
}

/** The ticket and member criteria under the ids the audit file uses: `AC-n` for the unit's own ticket, `<member>:AC-n` for a member. */
function auditCriteria(criteria, anchor, tickets) {
  return criteria
    .filter((criterion) => criterion.origin === Origin.Ticket && tickets.includes(splitId(criterion.id).ticket))
    .map((criterion) => ({ id: criterion.id.startsWith(`${anchor}:`) ? criterion.id.slice(anchor.length + 1) : criterion.id, text: criterion.text }));
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    worktree: { type: "string" }, ticket: { type: "string" }, review: { type: "string" }, slug: { type: "string" }, audit: { type: "string" },
    member: { type: "string", multiple: true }, prd: { type: "string", multiple: true }, plan: { type: "string", multiple: true }, body: { type: "string" }, at: { type: "string" },
    json: { type: "boolean" }, record: { type: "string" }, unit: { type: "string" },
  } });
  if (!values.worktree || !values.ticket || !values.review || Boolean(values.record) !== Boolean(values.unit)) {
    throw new Error("Usage: unit-review.mjs --worktree <wt> --ticket <body> --review <review.json> [--body <PR body>] [--slug <ticket>] [--member <slug>=<body> ...] [--prd <slug>=<body> ...] [--plan <slug>=<body> ...] [--at head] [--json] [--record <orchDir> --unit <name>] [--audit <audit .md>]");
  }
  let unitTickets;
  if (values.record) {
    unitTickets = readBoard(values.record).units[values.unit]?.tickets;
    if (!unitTickets) throw new Error(`no open unit ${values.unit} on the board`);
  }
  const { lines, ...summary } = reviewUnit({ ...values, members: values.member ?? [], prds: values.prd ?? [], plans: values.plan ?? [], unitTickets });
  if (values.record) {
    const file = unitReviewFile(values.record, values.unit);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ unit: values.unit, at: new Date().toISOString(), ...summary }, null, 2)}\n`);
  }
  process.stdout.write(values.json ? `${JSON.stringify(summary, null, 2)}\n` : `${lines.join("\n")}\n`);
  return summary.ok ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
