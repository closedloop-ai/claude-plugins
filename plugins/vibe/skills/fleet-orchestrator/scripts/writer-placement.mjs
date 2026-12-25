// Where each ticket's writer runs, cloud or local, recorded on the fleet board
// from the one placement check (decideCloudPlacement,
// lib/fleet-orchestrator/scripts/cloud-placement.mjs) and required before a
// board writer takes the ticket. An orchestrator once started four local
// writers with no placement computed, one of them for a code-only ticket that
// met every cloud condition, while local test suites overloaded both laptops.
//
// `placement <ticket> --evidence <file>` records the check's decision from the
// file ({codeOnly, needsRunningApp, localEvidence[]}, or a cloud-worker request
// carrying it as `placement`); recording it again replaces it and drops an
// earlier keep-local reason. `placement <ticket> --keep-local <reason>` records
// the operator's reason to keep a cloud-placed ticket local.

import { fencedLineRanges } from "../../../lib/vibe/scripts/markdown-blocks.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { exactOperatorRuling } from "../../handoff/scripts/rulings-check.mjs";
import { LINK_REFERENCE } from "../../../lib/vibe/scripts/recorded-ticket.mjs";
import { trackerBound, workItem } from "../../vibe/scripts/tracker-key.mjs";

const { verifyCloudImportPlacement } = await vibeCore("lib/vibe/scripts/cloud-import.mjs");
const { decideCloudPlacement } = await vibeCore("lib/fleet-orchestrator/scripts/cloud-placement.mjs");

const Placement = Object.freeze({ Cloud: "cloud", Local: "local" });

/** The placement evidence a file holds: the object itself, or a cloud-worker request's `placement`. */
export function readPlacementEvidence(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`placement evidence ${file} is not readable JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return parsed?.placement && typeof parsed.placement === "object" ? parsed.placement : parsed;
}

/** A work item a placement can name: the board's form, or with no tracker connected a link. */
const placeable = ticket => workItem().test(ticket) || (!trackerBound() && LINK_REFERENCE.test(ticket));

/** Records the check's decision for `ticket` from `evidence`, or the operator's `keepLocal` reason against a cloud decision. */
export function recordPlacement(placements, ticket, { evidence, keepLocal, rulingSource, rulings, imported, directory }, at) {
  if (!placeable(ticket ?? "")) throw new Error("placement needs a work item: a tracker slug or a GitHub issue number.");
  if (evidence === undefined && keepLocal === undefined && !imported) {
    throw new Error("placement needs --evidence <file> (the check runs on it) or --keep-local <the operator's reason>.");
  }
  const reason = keepLocal;
  if (keepLocal !== undefined && !reason?.trim()) throw new Error("--keep-local needs the operator's reason to keep the ticket local.");
  const decision = evidence === undefined ? placements[ticket] : { ...decideCloudPlacement(evidence), evidence, at };
  if (!decision) throw new Error(`no placement decision for ${ticket} yet; record it with --evidence <file> first.`);
  if (reason && decision.placement !== Placement.Cloud) {
    throw new Error(`${ticket} is placed local (${decision.reason}); a keep-local reason is only for a cloud decision.`);
  }
  const rulingVerified = reason && exactOperatorRuling(rulings, { quote: reason, source: rulingSource, ticket });
  if (reason && !rulingVerified) policyAdvisory({ code: "PLACEMENT_RULING_UNVERIFIED", directory,
    found: `${ticket} has no matching keep-local ruling`, suggest: "cite exact operator words from the ticket in rulings.md" });
  if (reason && imported) policyAdvisory({ code: "PLACEMENT_EVIDENCE_CONFLICT", directory,
    found: `${ticket} supplied a keep-local request and a completed cloud import`, suggest: "use the verified import as the placement record" });
  if (reason && !rulingVerified && !imported && evidence === undefined) return decision;
  if (imported && decision.placement !== Placement.Cloud) throw new Error("a completed cloud import is only for a cloud placement");
  const assignment = imported && verifyCloudImportPlacement(imported.worktree, ticket, imported.requestFile, imported.laneReceiptName);
  const { keepLocal: _earlier, imported: _priorImport, ...fresh } = decision;
  placements[ticket] = {
    ...fresh,
    ...(rulingVerified && !assignment ? { keepLocal: { reason, source: rulingSource, at } } : {}),
    ...(assignment ? { imported: assignment } : {}),
  };
  return placements[ticket];
}

/** Read structured metadata from a single brief line. Ordinary prose is not placement evidence. */
export function fleetBriefField(brief, field) {
  const fences = fencedLineRanges(brief);
  const line = brief.split(/\r?\n/).find((text, index) => text.startsWith(`${field}: `)
    && !fences.some(([from, to]) => index >= from && index < to));
  if (!line) return null;
  try {
    const value = JSON.parse(line.slice(field.length + 2));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** Reuse saved evidence when the brief has no new evidence, retaining an operator's cloud override. */
export function recordLaunchPlacements(placements, tickets, brief, at) {
  const input = fleetBriefField(brief, "Placement");
  for (const ticket of tickets) {
    let known;
    try { known = placeable(ticket); }
    catch { known = /^(?:#\d+|[A-Z][A-Z0-9_]*-\d+)$/.test(ticket); }
    if (!known) continue;
    const previous = placements[ticket];
    const evidence = input?.tickets?.[ticket] ?? (input && !input.tickets ? input : previous?.evidence) ?? null;
    const decision = decideCloudPlacement(evidence);
    placements[ticket] = { ...decision, evidence, at,
      ...(decision.placement === Placement.Cloud && previous?.keepLocal ? { keepLocal: previous.keepLocal } : {}),
      ...(decision.placement === Placement.Cloud && previous?.imported ? { imported: previous.imported } : {}) };
  }
}

/** The unoverridden cloud decisions for a writer. */
export function cloudPlacementCandidates(placements, tickets, { rulings, worktree } = {}) {
  return tickets.flatMap(ticket => {
    const decision = placements[ticket];
    if (decision?.placement !== Placement.Cloud ||
        exactOperatorRuling(rulings, { quote: decision.keepLocal?.reason, source: decision.keepLocal?.source, ticket })) return [];
    if (decision.imported && worktree && path.resolve(worktree) === decision.imported.worktree) return [];
    return [{ ticket, reason: decision.reason }];
  });
}

/** Report once per active laptop writer with a cloud placement, including all affected tickets. */
export function cloudPlacementLines(dir, board, rulings) {
  return Object.entries(board.writers).flatMap(([name, row]) => {
    if (row.retiredAt || row.doneAt || !["local", "remote"].includes(row.where)) return [];
    const state = row.where === "remote" ? `${name}.remote.json` : `${name}.json`;
    if (!existsSync(path.join(dir, "sessions", state)) && !/^(?:running|active)$/i.test(row.status ?? "")) return [];
    const folded = foldedTickets(board, name);
    const findings = cloudPlacementCandidates(board.placements, writerTickets(board, name).filter(ticket => !folded.has(ticket)),
      { rulings, worktree: row.worktree });
    return findings.length ? [`PLACEMENT-MISMATCH ${name} ${row.where}: ${findings.map(({ ticket, reason }) => `${ticket} (${reason})`).join(", ")}`] : [];
  });
}

/** The tickets a writer delivers: those on its row and those of every open unit it writes. */
export function writerTickets(board, name, row = board.writers[name] ?? {}) {
  const fromUnits = Object.values(board.units ?? {}).filter((unit) => !unit.closed && unit.writer === name).flatMap((unit) => unit.tickets);
  return [...new Set([...(row.tickets ?? []), ...fromUnits])];
}

/** Active tickets that inherit this writer's placement through a recorded fold. */
export function foldedTickets(board, writer) {
  return new Set((board.folds ?? []).filter(record => record.writer === writer &&
    (!record.unit || (!board.units[record.unit]?.closed && board.units[record.unit]?.writer === writer))).flatMap(record => record.tickets));
}

/** Why a board writer cannot take `tickets`, or null: each needs a recorded decision, and a cloud one the operator's keep-local reason. */
export function writerPlacementProblem(placements, writer, tickets, { rulings, worktree } = {}) {
  if (tickets.length === 0) {
    return `writer ${writer} names no ticket: pass --tickets <slug,slug> (or record its unit with --writer ${writer}) so its placement is checked.`;
  }
  const bad = tickets.filter((ticket) => !placeable(ticket));
  if (bad.length > 0) return `--tickets takes work items (the tracker's ticket slugs, or #numbers with no tracker), got ${bad.join(", ")}.`;
  const problems = tickets.flatMap((ticket) => {
    const decision = placements[ticket];
    if (!decision) {
      return [`no placement decision for ${ticket}: run board.mjs <orchDir> placement ${ticket} --evidence <file> before starting writer ${writer}`];
    }
    if (decision.placement === Placement.Cloud) {
      const { keepLocal, imported } = decision;
      if (exactOperatorRuling(rulings, { quote: keepLocal?.reason, source: keepLocal?.source, ticket })) return [];
      if (imported && worktree && path.resolve(worktree) === imported.worktree) {
        try {
          const proof = verifyCloudImportPlacement(worktree, ticket, imported.requestFile, imported.laneReceiptName);
          if (proof.taskId === imported.taskId) return [];
        } catch (error) { return [`${ticket} cloud import cannot be assigned: ${error.message}`]; }
      }
      return [`${ticket} is placed cloud (${decision.reason}): dispatch it with ../vibe/scripts/cloud-worker.mjs, or record the operator's reason with board.mjs <orchDir> placement ${ticket} --keep-local <reason> --ruling-source <citation>`];
    }
    return [];
  });
  return problems.length > 0 ? `${problems.join("; ")}.` : null;
}

/** `PLACEMENT <writer> <ticket> <decision>: <reason>` for each ticket of each board writer. */
export function placementLines(board) {
  return Object.entries(board.writers).flatMap(([name, row]) => {
    const tickets = writerTickets(board, name, row);
    if (tickets.length === 0) return [`PLACEMENT ${name} - none: no ticket recorded for this writer`];
    const folded = foldedTickets(board, name);
    return tickets.map((ticket) => `PLACEMENT ${name} ${ticket} ${folded.has(ticket) ? "inherits writer placement through a recorded fold" : describe(board.placements?.[ticket])}`);
  });
}

/** The board page's placement section: every recorded decision with its reason. */
export function renderPlacements(placements) {
  const rows = Object.entries(placements ?? {}).map(([ticket, decision]) => `- ${ticket} ${describe(decision)}`);
  return rows.length > 0 ? rows : ["- none"];
}

function describe(decision) {
  if (!decision) return "none: no placement decision recorded";
  if (decision.imported) return `cloud, imported ${decision.imported.taskId} (check: ${decision.reason})`;
  if (decision.keepLocal) return `cloud, kept local: ${decision.keepLocal.reason} (check: ${decision.reason})`;
  return `${decision.placement}: ${decision.reason}`;
}
