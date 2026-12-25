#!/usr/bin/env node
// Do the tickets' statuses match the evidence? Assigned tickets sat in
// BACKLOG, children of merged pull requests stayed IN_PROGRESS or IN_REVIEW,
// and open children had no writer; the operator noticed each one first.
// Run it at every merge and every writer assignment.
//
// Usage: status-audit.mjs --snapshot <snapshot.json> [--at assignment|merge|report] [--board <orchDir>]
//
// With `--board`, each open unit on the board (board.mjs unit; closed units
// are skipped) is delivered by one PR, the one on its writer's board row. Each
// member is judged against that PR alone, found by number among the members'
// pullRequests: IN_PROGRESS while the writer has no PR, IN_REVIEW while it is
// open, DONE once it merges and the member's own criteria are checked. The
// orchestrator makes those moves through the tracker; this audit finds the
// drift. A member missing from the snapshot prints `UNREAD-MEMBER <slug>`
// (put a member with no PRD under `{"slug": null}`). `UNIT-PR-UNREAD <unit>`,
// with the unit's members left unjudged, means the writer's PR is in no
// member's pullRequests, or the writer row has no PR while a member lists an
// open one. IN_REVIEW and DONE also need the unit's passing recorded review
// (handoff's unit-review.mjs --record: every member and PRD criterion passed
// code review and visual QA on each page and surface it names). Until then
// every member is expected IN_PROGRESS, and one at IN_REVIEW or DONE prints
// `UNIT-UNREVIEWED <slug> <status>`; move it back.
//
// `--at report` with FLEET_TRIM_STATUS_AUDIT=1 (off by default) still prints progress.
// It skips the child audit without reading the audit snapshot, so the
// audit runs at assignments and merges only. Without the variable, or at any other
// point, it audits as before.
//
// snapshot.json, gathered from the ticket tool and the code host:
//   {"prds": [{"slug", "children": [{"slug", "status", "writer": <name or null>,
//     "pullRequests": [{"url", "state": "MERGED" | "OPEN" | "CLOSED"}],
//     "body": "<the ticket's latest text>", "plans": [{"slug", "status"}],
//     "absorbedBy": {"slug", "status"} (the umbrella ticket that absorbed it)}]}],
//    "outOfScope": [{"slug", "reason": "<who ruled it out, and where>"}],
//    "programRulings": "<current rulings.md>", "pullRequestTickets": {"123": "<slug>"},
//    "artifactLinks": [{"source": "<slug>", "target": "<slug>", "linkType": "BLOCKS"}]}
// For each child: a merged pull request means DONE; an open pull request or an
// assigned writer means IN_PROGRESS or IN_REVIEW; not DONE or CANCELED with
// neither means UNOWNED. A merged pull request is not DONE on its own: a child
// that is DONE or has one merged needs its `body`, and every acceptance
// criterion in it checked, followed up or excluded by a human (executed-check
// --kind ticket); about sixty children were swept to DONE minutes after their
// merges with criteria unchecked. Prints `MISMATCH <slug> <status>, expected
// <status> (<evidence>)`, `UNOWNED <slug> <status>`, `UNREAD <slug> <status>`,
// `UNCHECKED <slug> <status>: <criteria>` and `OUT-OF-SCOPE <slug>: <reason>`
// lines, then `status audit: <n> children, <m> mismatched, <u> unowned,
// <c> unchecked, <s> unscoped`; exits 1 until every finding is fixed or ruled
// out of scope by a reason that names the child or its PRD (`UNSCOPED`
// otherwise: rollout tickets were once closed on a ruling about another surface).
// It is also the program's status sweep, run at every merge and every status
// report (the board's `status-sweep` duty): `PLAN-OPEN <slug>: <plan> <status>`
// for a DONE ticket whose plan is not EXECUTED, and `ABSORBED-OPEN <slug>
// <status>: absorbed by <umbrella> DONE` for a child still open after the
// umbrella that absorbed it closed; close those children in the same step as
// the umbrella, with its merge as evidence. Plans stayed open behind DONE
// tickets and absorbed children stayed IN_PROGRESS until the operator noticed.
// It also prints SEQUENCING-UNRESOLVED or SEQUENCING-BLOCKS-MISSING when a
// sourced human sequencing ruling cannot be resolved or lacks its graph edge.

import { trackerArtifacts } from "../../../lib/vibe/scripts/tracker-artifacts.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { ticketProblems } from "../../handoff/scripts/executed-check.mjs";
import { readOperatorRuling, rulingNamesScope, sequencingRequirements } from "../../handoff/scripts/rulings-check.mjs";
import { readBoard } from "./ticket-units.mjs";
import { deliveredWriter } from "./writer-retirement.mjs";
import { commitCheckpoint, progressReport } from "./progress-report.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
const { writeAtomic } = await vibeCore("lib/vibe/scripts/owned-state.mjs");

const { resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { unitReviewProblem } = await vibeCore("lib/handoff/scripts/unit-review-record.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const ACTIVE = ["IN_PROGRESS", "IN_REVIEW"];
const FINISHED = new Set(["DONE", "CANCELED"]);
const PLAN_CLOSED = new Set(["EXECUTED", "OBSOLETE"]);
const REVIEWED_STATUSES = new Set(["IN_REVIEW", "DONE"]);

export const TRIM_ENV = "FLEET_TRIM_STATUS_AUDIT";
export const AuditPoint = Object.freeze({ Assignment: "assignment", Merge: "merge", Report: "report" });

/** Whether this run is skipped: only a `report` run, and only with the trim switch on. */
export function skipsAudit(at, env = process.env) {
  if (at !== undefined && !Object.values(AuditPoint).includes(at)) throw new Error("--at must be assignment, merge or report");
  return at === AuditPoint.Report && env[TRIM_ENV] === "1";
}

/** Plan and absorption drift for one child: its plans behind a DONE ticket, or an absorbed child left open. */
export function sweepFindings(child) {
  const findings = [];
  if (child?.status === "DONE") {
    for (const plan of Array.isArray(child.plans) ? child.plans : []) {
      if (!PLAN_CLOSED.has(plan?.status)) findings.push({ kind: "PLAN-OPEN", plan: plan?.slug ?? "?", planStatus: plan?.status ?? "missing" });
    }
  }
  if (child?.absorbedBy?.status === "DONE" && !FINISHED.has(child.status)) {
    findings.push({ kind: "ABSORBED-OPEN", umbrella: child.absorbedBy.slug ?? "?" });
  }
  return findings;
}

/** What the evidence says one child's status should be, or null when it agrees. */
export function childFinding(child, prdSlug) {
  const pulls = Array.isArray(child?.pullRequests) ? child.pullRequests : [];
  const merged = pulls.find((pull) => pull?.state === "MERGED");
  if (merged || child?.status === "DONE") {
    const criteria = criteriaFinding(child, prdSlug);
    if (criteria) return criteria;
  }
  // Until the unit's review passes its members stay IN_PROGRESS; applyUnits reports a moved one as UNIT-UNREVIEWED.
  if (child?.unitHeld) return null;
  if (merged) {
    return child.status === "DONE" ? null : { kind: "MISMATCH", expected: "DONE", evidence: `${merged.url ?? "a pull request"} merged` };
  }
  const open = pulls.find((pull) => pull?.state === "OPEN");
  if (child?.unit && (open || child.writer)) {
    const expected = open ? "IN_REVIEW" : "IN_PROGRESS";
    return child.status === expected ? null : {
      kind: "MISMATCH",
      expected,
      evidence: open ? `${open.url ?? "a pull request"} open for unit ${child.unit}` : `writer ${child.writer} started unit ${child.unit}`,
    };
  }
  if (open || child?.writer) {
    return ACTIVE.includes(child.status) ? null : {
      kind: "MISMATCH",
      expected: ACTIVE.join(" or "),
      evidence: open ? `${open.url ?? "a pull request"} open` : `writer ${child.writer} assigned`,
    };
  }
  return FINISHED.has(child?.status) ? null : { kind: "UNOWNED" };
}

/** A DONE or merged child whose body was not read, or whose criteria are not all checked. */
function criteriaFinding(child, prdSlug) {
  if (typeof child?.body !== "string" || child.body.trim() === "") {
    return { kind: "UNREAD" };
  }
  const unchecked = ticketProblems(child.body, [child.slug, prdSlug].filter(Boolean));
  return unchecked.length === 0 ? null : { kind: "UNCHECKED", criteria: unchecked.map((problem) => problem.split(" ")[0]).join(", ") };
}

/** Each unit member is judged by the unit writer's PR and writer; members the snapshot lacks are UNREAD-MEMBER. */
export function applyUnits(children, units, writers = {}, reviewProblem = () => null) {
  const findings = [];
  for (const [name, unit] of Object.entries(units)) {
    const members = children.filter(({ child }) => unit.tickets.includes(child?.slug));

    for (const slug of unit.tickets.filter((ticket) => !members.some(({ child }) => child.slug === ticket))) {
      findings.push({ slug, status: "?", kind: "UNREAD-MEMBER", unit: name });
    }
    const row = writers[unit.writer] ?? {};
    const listed = members.flatMap(({ child }) => (Array.isArray(child.pullRequests) ? child.pullRequests : []));
    let pulls = [];
    let unread = null;
    if (row.pr) {
      const match = listed.find((pull) => isWriterPull(pull?.url, row));
      if (match) pulls = [match];
      else unread = `no member lists the writer's PR ${row.repo ?? ""}#${row.pr}; add its state to the snapshot`;
    } else {
      // A member's own merged PR from before it folded in is not the unit's; only an open one can be.
      const live = listed.filter((pull) => pull?.state === "OPEN").map((pull) => pull.url ?? "a pull request");
      if (live.length) unread = `the writer row records no PR, but members list open ${[...new Set(live)].join(", ")}; record the unit's PR with board.mjs writer ${unit.writer ?? "<writer>"} --pr <n>`;
    }
    // Without the unit's PR state, judging would push members backwards; report it instead.
    if (unread) findings.push({ slug: name, status: "?", kind: "UNIT-PR-UNREAD", unit: name, why: unread });
    const moved = members.filter(({ child }) => REVIEWED_STATUSES.has(child.status));
    const held = moved.length > 0 || pulls.length > 0 ? reviewProblem(name, unit) : null;
    for (const { child } of held ? moved : []) findings.push({ slug: child.slug, status: child.status, kind: "UNIT-UNREVIEWED", unit: name, why: held });
    for (const entry of members) {
      entry.child = { ...entry.child, unit: name, pullRequests: pulls, writer: entry.child.writer ?? unit.writer ?? null, ...(unread ? { unitUnread: true } : {}), ...(held ? { unitHeld: true } : {}) };
    }
  }
  return findings;
}

/** Whether a pull request URL is the writer row's PR: its number, and its repository when the row names one. */
function isWriterPull(url, row) {
  const match = /\/([^/]+\/[^/]+)\/pull\/(\d+)(?:$|[/?#])/.exec(url ?? "");
  return Boolean(match) && match[2] === String(row.pr) && (!row.repo || match[1] === row.repo);
}

/** Read the tracker and code host snapshot used by both the sweep and assignment. */
export function readStatusSnapshot(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function snapshotChildren(snapshot) {
  return (Array.isArray(snapshot?.prds) ? snapshot.prds : [])
    .flatMap((prd) => (Array.isArray(prd?.children) ? prd.children : []).map((child) => ({ child, prdSlug: prd?.slug })));
}

/** Pair repository and immutable tracker identity before checking scope or staffing. */
export const ticketKey = ({ repo, id }) => `${repo.toLowerCase()}#${id}`;
const repository = name => typeof name === "string" && /^[\w.-]+\/[\w.-]+$/.test(name);
const identity = value => typeof value === "string" && /^[\w.-]+$/.test(value);
const SCOPE_CACHE = "program-tracker-snapshot.json";

export function programScope(input) {
  const { namespace, operatorId, repositories, tickets, roots, zone = "America/Chicago" } = input ?? {};
  if (!identity(namespace) || !identity(operatorId) || !Array.isArray(repositories) || !repositories.length
    || !repositories.every(repository) || !Array.isArray(tickets) || !tickets.every(identity)
    || !Array.isArray(roots) || !roots.every(identity) || (!roots.length && !tickets.length)) {
    throw new Error("Usage: program scope needs namespace, operatorId, repositories, and ticket or requirements roots");
  }
  new Intl.DateTimeFormat("en", { timeZone: zone });
  const sorted = values => [...new Set(values)].sort();
  return { namespace, operatorId, repositories: sorted(repositories.map(repo => repo.toLowerCase())),
    tickets: sorted(tickets), roots: sorted(roots), zone };
}

/** Use the same history and checkpoint for worker passes and reports of this exact scope. */
export function progressFiles(dir, scope) {
  const version = createHash("sha256").update(JSON.stringify(programScope(scope))).digest("hex");
  return {
    snapshotFile: path.join(dir, `progress-snapshots-${version}.json`),
    checkpointFile: path.join(dir, `progress-checkpoint-${version}.json`),
  };
}

/** Read every page, including an explicit end, before trusting any membership or blocker. */
async function readPages(read, id) {
  const result = [];
  let offset = 0;
  let total;
  let cursorPaged = false;
  for (;;) {
    const page = await read(id, offset);
    if (offset === 0 && Array.isArray(page)) return page;
    if ((offset === 0 || cursorPaged) && Array.isArray(page?.items) && Object.hasOwn(page, "nextCursor")) {
      result.push(...page.items);
      if (page.nextCursor === null) return result;
      const next = Number(page.nextCursor);
      if (!page.items.length || !Number.isSafeInteger(next) || next <= offset) {
        throw new Error(`inconsistent tracker cursor for ${id} at ${offset}`);
      }
      cursorPaged = true;
      offset = next;
      continue;
    }
    if (cursorPaged || !Array.isArray(page?.items) || typeof page.hasMore !== "boolean" || page.offset !== offset
      || !Number.isSafeInteger(page.total) || page.total < 0 || (total !== undefined && total !== page.total)) {
      throw new Error(`incomplete tracker page for ${id} at ${offset}`);
    }
    total = page.total;
    result.push(...page.items);
    if (!page.hasMore && result.length === total) return result;
    if (!page.hasMore || !page.items.length || page.nextOffset !== offset + page.items.length || result.length >= total) {
      throw new Error(`inconsistent tracker pagination for ${id} at ${offset}`);
    }
    offset = page.nextOffset;
  }
}

/** The same adapter shape serves live reads and deterministic public-command fixtures. */
export function trackerFixture(file) {
  const data = readStatusSnapshot(file);
  const page = (rows, id, offset) => Array.isArray(rows?.[id]) ? rows[id] : rows?.[id]?.[offset];
  return {
    ticket: async id => data?.documents?.[id],
    childrenPage: async (id, offset) => page(data?.children, id, offset),
    blockersPage: async (id, offset) => page(data?.blockers, id, offset),
  };
}

async function collectProgramTickets(scope, reader) {
  const documents = new Map();
  const document = async key => {
    if (!documents.has(key)) {
      const value = await reader.ticket(key);
      if (!identity(value?.id) || !identity(value.slug) || (value.id !== key && value.slug !== key)) {
        throw new Error(`could not read tracker identity ${key}`);
      }
      documents.set(value.id, value);
      documents.set(value.slug, value);
    }
    return documents.get(key);
  };
  const queue = [...scope.roots];
  const seen = new Set();
  const issues = new Map();
  for (const key of scope.tickets) {
    const row = await document(key);
    issues.set(row.id, row);
  }
  for (const key of queue) {
    const root = await document(key);
    if (seen.has(root.id)) continue;
    seen.add(root.id);
    for (const edge of await readPages(reader.childrenPage, root.id)) {
      const target = edge.target?.id ?? edge.targetId;
      if (edge.linkType !== "PRODUCES" || (edge.source?.id ?? edge.sourceId) !== root.id || !identity(target)) {
        throw new Error(`invalid tracker lineage from ${root.slug}`);
      }
      if (edge.target?.type && edge.target.type !== "DOCUMENT") continue;
      const child = await document(target);
      if (["FEATURE", "ISSUE", "TICKET"].includes(edge.target?.subtype ?? child.type)) issues.set(child.id, child);
      // An issue may produce an intermediate plan with further delivery issues.
      queue.push(child.id);
    }
  }
  const tickets = [];
  for (const row of issues.values()) {
    const repos = row.repositorySnapshot?.repositories?.map(entry => entry.fullName ?? entry.name)
      ?? row.repositories ?? (row.repo ? [row.repo] : null);
    if (!Array.isArray(repos) || !repos.length || !repos.every(repository) || !identity(row.status)
      || !Object.hasOwn(row, "assigneeId")) throw new Error(`incomplete scoped ticket ${row.slug}`);
    const scoped = [...new Set(repos.map(repo => repo.toLowerCase()))].filter(repo => scope.repositories.includes(repo));
    if (!scoped.length) continue;
    let blocked = false;
    if (!FINISHED.has(row.status)) {
      for (const edge of await readPages(reader.blockersPage, row.id)) {
        const source = edge.source?.id ?? edge.sourceId;
        if (edge.linkType !== "BLOCKS" || (edge.target?.id ?? edge.targetId) !== row.id || !identity(source)) {
          throw new Error(`invalid incoming blocker for ${row.slug}`);
        }
        const blocker = await document(source);
        if (!identity(blocker.status)) throw new Error(`missing blocker status for ${blocker.slug}`);
        if (!FINISHED.has(blocker.status)) blocked = true;
      }
    }
    for (const repo of scoped) tickets.push({ id: row.id, slug: row.slug, status: row.status, repo,
      assigneeId: row.assigneeId, blocked });
  }
  return tickets;
}

/** Refresh from the tracker on each pass. Failed reads may display a cache as historical evidence. */
export async function refreshProgramQueue(dir, board, { reader, now = Date.now() } = {}) {
  if (!board.scope) return { diagnostics: ["TRACKER-SCOPE-UNCONFIGURED"], tickets: [] };
  const scope = programScope(board.scope);
  const file = path.join(dir, SCOPE_CACHE);
  const scopeVersion = JSON.stringify(scope);
  let tickets;
  try {
    tickets = await collectProgramTickets(scope, reader ?? trackerArtifacts(dir, board.trackerProvider ? { binding: board.trackerProvider } : undefined));
    writeAtomic(file, { scopeVersion, observedAt: new Date(now).toISOString(), tickets });
  } catch (error) {
    const diagnostics = [`TRACKER-READ-FAILED ${String(error.message).replace(/[\r\n]+/g, " ")}`];
    try {
      const cached = readStatusSnapshot(file);
      if (cached?.scopeVersion === scopeVersion) diagnostics.push(`TRACKER-CACHED ${cached.observedAt}: ${cached.tickets.length} repository entries`);
    } catch { diagnostics.push("TRACKER-CACHED unreadable"); }
    return { diagnostics, tickets: [], complete: false };
  }
  return classifyProgramQueue(tickets, board, scope, scopeVersion);
}

/** Use the worker check's last successful tracker read for the current scope only. */
export function readProgramQueueSnapshot(dir, board) {
  if (!board.scope) return null;
  const scope = programScope(board.scope);
  const scopeVersion = JSON.stringify(scope);
  const saved = readStatusSnapshot(path.join(dir, SCOPE_CACHE));
  if (saved?.scopeVersion !== scopeVersion || !Array.isArray(saved.tickets) || !Number.isFinite(Date.parse(saved.observedAt))
    || !saved.tickets.every(row => identity(row?.id) && identity(row.slug) && identity(row.status)
      && scope.repositories.includes(row.repo) && Object.hasOwn(row, "assigneeId") && typeof row.blocked === "boolean")) return null;
  return { ...classifyProgramQueue(saved.tickets, board, scope, scopeVersion), observedAt: saved.observedAt };
}

function classifyProgramQueue(tickets, board, scope, scopeVersion) {
  const diagnostics = [];
  const ranks = new Map((board.priority?.order ?? []).map((rank, index) => [rank, index]));
  return { complete: true, scopeVersion, diagnostics, tickets: tickets.map(ticket => {
    const key = ticketKey(ticket);
    const category = board.priority?.baseline?.includes(key) ? "assigned-existing" : board.categories?.[key]?.category;
    const decisions = board.eligibility?.[key] ?? {};
    for (const [pair, decision] of Object.entries(decisions)) {
      if (!eligibilityRuling(decision, ticket, board.rulings)) diagnostics.push(`TRACKER-RULING-UNVERIFIED ${ticket.repo} ${ticket.slug} ${pair}`);
    }
    return { ...ticket, rank: ranks.get(category), assigned: ticket.assigneeId === scope.operatorId,
      excluded: decisions.scope?.action === "exclude" && eligibilityRuling(decisions.scope, ticket, board.rulings),
      startable: !FINISHED.has(ticket.status) && !ticket.blocked
        && !(decisions.hold?.action === "hold" && eligibilityRuling(decisions.hold, ticket, board.rulings)) };
  }).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.repo.localeCompare(b.repo) || a.slug.localeCompare(b.slug)) };
}

/** An explicit action must be supported by the exact current operator quote. */
export function eligibilityRuling(decision, ticket, rulings) {
  if (!decision?.citation || !(rulings ?? "").split(/\r?\n/).includes(decision.citation)) return false;
  const { ruling } = readOperatorRuling(decision.citation);
  if (!ruling || !rulingNamesScope(ruling.quote, [ticket.slug], { exact: true })) return false;
  const actions = { hold: "(?:hold|park|pause)", release: "(?:release|resume|unhold|do not hold)", exclude: "exclude", include: "(?:include|reinstate)" };
  const slug = ticket.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(actions[decision.action] && new RegExp(
    `^(?:please\\s+)?${actions[decision.action]}\\s+${slug}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, "i").test(ruling.quote.trim()));
}

/** Admission uses current tracker status and can recognize any open linked delivery. */
export function assignmentStatusProblems(snapshot, tickets) {
  const children = snapshotChildren(snapshot);
  return tickets.flatMap(slug => {
    const reads = children.filter(({ child }) => child?.slug === slug).map(({ child }) => child);
    const valid = row => row.status === "IN_PROGRESS" || (row.status === "IN_REVIEW" &&
      Array.isArray(row.pullRequests) && row.pullRequests.some(pr => pr?.state === "OPEN" &&
        /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(pr.url ?? "")));
    if (reads.length && reads.every(valid)) return [];
    const status = [...new Set(reads.map(row => row.status ?? "unread"))].join(", ") || "unread";
    return [`${slug} is ${status}; set the ticket to IN_PROGRESS and refresh status-audit.json, or verify an open delivering PR for IN_REVIEW`];
  });
}

/** Report a pre-start tracker status for every ticket still held by a live board writer. */
export function liveTicketStatusFindings(snapshot, units, writers) {
  const held = new Set();
  for (const [name, row] of Object.entries(writers ?? {})) {
    if (row.retiredAt) continue;
    const assigned = Object.values(units).filter(unit => unit.writer === name);
    for (const slug of deliveredWriter(row) ? [] : row.tickets ?? []) {
      if (!assigned.some(unit => unit.closed && unit.tickets.includes(slug))) held.add(slug);
    }
    for (const unit of assigned.filter(unit => !unit.closed)) for (const slug of unit.tickets) held.add(slug);
  }
  const found = new Map();
  for (const { child } of snapshotChildren(snapshot)) {
    if ((held.has(child.slug) || (!writers && child.writer)) && ["TRIAGE", "BACKLOG", "TODO"].includes(child.status)) {
      found.set(child.slug, { kind: "TICKET-NOT-IN-PROGRESS", slug: child.slug, status: child.status });
    }
  }
  return [...found.values()];
}

export const ticketStatusLine = finding => `TICKET-NOT-IN-PROGRESS ${finding.slug} ${finding.status}: set the assigned ticket to IN_PROGRESS`;

/** Every child that disagrees with its evidence, and every one ruled out of scope. */
export function auditStatuses(snapshot, units = {}, writers, reviewProblem = () => null) {
  const ruled = new Map((Array.isArray(snapshot?.outOfScope) ? snapshot.outOfScope : [])
    .filter((entry) => typeof entry?.slug === "string" && typeof entry.reason === "string" && entry.reason.trim() !== "")
    .map((entry) => [entry.slug, entry.reason.trim()]));
  const children = snapshotChildren(snapshot);
  const held = liveTicketStatusFindings(snapshot, units, writers);
  const findings = [...sequencingFindings(snapshot), ...applyUnits(children, units, writers ?? {}, reviewProblem)];
  const outOfScope = [];
  for (const { child, prdSlug } of children) {
    findings.push(...sweepFindings(child).map((found) => ({ slug: child.slug, status: child.status, ...found })));
    const finding = child?.unitUnread ? null : childFinding(child, prdSlug);
    if (!finding) continue;
    const reason = ruled.get(child.slug);
    if (reason && rulingNamesScope(reason, [child.slug, prdSlug])) outOfScope.push({ slug: child.slug, reason });
    else if (reason) findings.push({ slug: child.slug, status: child.status, kind: "UNSCOPED", reason });
    else findings.push({ slug: child.slug, status: child.status, ...finding });
  }
  findings.push(...held);
  return { children: children.length, findings, outOfScope };
}

/** Missing or unresolved BLOCKS edges implied by the program's recorded sequencing rulings. */
function sequencingFindings(snapshot) {
  if (typeof snapshot?.programRulings !== "string") return [];
  const { edges, unresolved } = sequencingRequirements(snapshot.programRulings, snapshot.pullRequestTickets ?? {});
  const links = new Set((Array.isArray(snapshot.artifactLinks) ? snapshot.artifactLinks : [])
    .filter((link) => link?.linkType === "BLOCKS")
    .map((link) => `${link.sourceSlug ?? link.source}>${link.targetSlug ?? link.target}`));
  return [
    ...unresolved.map((entry) => ({ kind: "SEQUENCING-UNRESOLVED", ...entry })),
    ...edges.filter((edge) => !links.has(`${edge.blocker}>${edge.blocked}`))
      .map((edge) => ({ kind: "SEQUENCING-BLOCKS-MISSING", ...edge })),
  ];
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { snapshot: { type: "string" }, at: { type: "string" }, board: { type: "string" } } });
  if (!values.snapshot) {
    throw new Error("Usage: status-audit.mjs --snapshot <snapshot.json> [--at assignment|merge|report]");
  }
  const skipped = skipsAudit(values.at);
  const dir = values.board ? resolveWorkDir(values.board).dir : null;
  const board = dir ? readBoard(dir) : { units: {}, writers: {} };
  const report = values.at === AuditPoint.Report;
  const files = report && board.scope ? progressFiles(dir, board.scope) : null;
  const progress = files ? progressReport({ ...files, now: Date.now(), timeZone: programScope(board.scope).zone }) : null;
  const output = [];
  if (report) output.push(progress?.line ?? "Progress unavailable: program scope is required (pass --board)");
  if (skipped) output.push("status audit: skipped at report");
  else output.push(...auditLines(values, board));
  // The checkpoint covers an emitted report, including one with an unavailable progress line.
  await new Promise((resolve, reject) => {
    process.stdout.write(output.join("\n") + "\n", error => error ? reject(error) : resolve());
  });
  if (files) commitCheckpoint(files.checkpointFile, progress.candidate);
  return 0;
}

function auditLines(values, board) {
  const output = [];
  const reviewProblem = values.board ? (name, unit) => unitReviewProblem(values.board, name, unit) : () => null;
  const snapshot = readStatusSnapshot(values.snapshot);
  if (!snapshot) throw new Error("The tracker status snapshot is missing");
  const { children, findings, outOfScope } = auditStatuses(snapshot, board.units, values.board ? board.writers : undefined, reviewProblem);
  const lines = {
    "TICKET-NOT-IN-PROGRESS": ticketStatusLine,
    UNOWNED: (finding) => `UNOWNED ${finding.slug} ${finding.status}`,
    "PLAN-OPEN": (finding) => `PLAN-OPEN ${finding.slug}: ${finding.plan} is ${finding.planStatus}; a DONE ticket's plan is EXECUTED`,
    "ABSORBED-OPEN": (finding) => `ABSORBED-OPEN ${finding.slug} ${finding.status}: absorbed by ${finding.umbrella}, which is DONE; close it in the same step with that merge as evidence`,
    UNSCOPED: (finding) => `UNSCOPED ${finding.slug} ${finding.status}: the out-of-scope ruling "${finding.reason.slice(0, 120)}" names neither the ticket nor its PRD`,
    "UNIT-PR-UNREAD": (finding) => `UNIT-PR-UNREAD ${finding.unit}: ${finding.why}; its members are not judged until then`,
    "UNIT-UNREVIEWED": (finding) => `UNIT-UNREVIEWED ${finding.slug} ${finding.status}: ${finding.why}; a unit ticket stays IN_PROGRESS until every member and PRD criterion passes code review and visual QA`,
    "UNREAD-MEMBER": (finding) => `UNREAD-MEMBER ${finding.slug}: a ticket of unit ${finding.unit} is not in the snapshot; add it so its status moves with the unit`,
    UNREAD: (finding) => `UNREAD ${finding.slug} ${finding.status}: no ticket body in the snapshot; read it so its acceptance criteria are checked`,
    UNCHECKED: (finding) => `UNCHECKED ${finding.slug} ${finding.status}: ${finding.criteria}; check each against the merged code, or name its follow-up or human exclusion, before DONE (executed-check.mjs --kind ticket)`,
    MISMATCH: (finding) => `MISMATCH ${finding.slug} ${finding.status}, expected ${finding.expected} (${finding.evidence})`,
    "SEQUENCING-UNRESOLVED": (finding) => `SEQUENCING-UNRESOLVED ${finding.reference}: cannot resolve the recorded ruling "${finding.ruling.slice(0, 160)}" to ticket dependencies`,
    "SEQUENCING-BLOCKS-MISSING": (finding) => `SEQUENCING-BLOCKS-MISSING ${finding.blocker} blocks ${finding.blocked}: the recorded sequencing ruling has no matching BLOCKS link`,
  };
  for (const finding of findings) output.push(lines[finding.kind](finding));
  for (const entry of outOfScope) output.push(`OUT-OF-SCOPE ${entry.slug}: ${entry.reason}`);
  const count = (kind) => findings.filter((finding) => finding.kind === kind).length;
  output.push(`status audit: ${children} children, ${count("MISMATCH")} mismatched, ${count("UNOWNED")} unowned, ${count("UNREAD") + count("UNCHECKED") + count("UNREAD-MEMBER") + count("UNIT-PR-UNREAD") + count("UNIT-UNREVIEWED")} unchecked, ${count("UNSCOPED")} unscoped, ${count("PLAN-OPEN")} open plans, ${count("ABSORBED-OPEN")} absorbed open`);
  if (findings.length) policyAdvisory({ code: "TICKET_STATUS_UNVERIFIED", found: findings.map(({ kind, slug }) => `${kind} ${slug}`).join(", "),
    suggest: "check the reported ticket status and evidence against the merged work" });
  return output;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
