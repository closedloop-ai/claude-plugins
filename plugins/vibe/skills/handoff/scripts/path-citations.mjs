import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { boundProgramRulingsFile, currentTrackerBody, hasObservedTrackerRead } from "./ruling-evidence.mjs";
import { verifiedPathRuling } from "../../vibe/scripts/session-questions.mjs";
import { ticketCriteria, unreadCriteriaProblems, visibleMarkdownLines } from "./criteria-list.mjs";
import { sessionPlanEvidencePaths } from "../../vibe/scripts/session-plan.mjs";
import { CARD_FILE, cardProblems } from "../../vibe/scripts/spec-card.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { absoluteGitDir, sessionLiveTicket } from "../../../lib/vibe/scripts/session-record.mjs";
import { parseRulingRecords } from "../../../lib/fleet-orchestrator/scripts/ruling-records.mjs";

const INSTRUCTION_FILES = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md"];

/** Surface the owning instruction chain and resolve declared path rules to live citations. */
export function repositoryInstructionInventory(changed, tracked, read, declared = []) {
  const scoped = declared.map(rule => [new RegExp(rule.paths), rule]);
  return changed.map(file => {
    const instructionFiles = [];
    for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
      for (const name of INSTRUCTION_FILES) {
        const instruction = path.posix.join(directory, name);
        if (tracked.has(instruction)) instructionFiles.push(instruction);
      }
      if (directory === ".") break;
    }
    const rules = scoped.filter(([matches, rule]) => instructionFiles.includes(rule.instruction) && matches.test(file)).map(([, rule]) => {
      const lines = read(rule.instruction)?.split(/\r?\n/) ?? [];
      return { ...rule, line: lines.findIndex(text => text.includes(rule.anchor)) + 1 };
    });
    return { path: file, instructionFiles, rules };
  });
}

/** Require a review of each owner and an answer to each independently matched rule. */
export function repositoryInstructionProblems(inventory, evidence, read) {
  const changed = new Set(inventory.map(entry => entry.path));
  const reviews = Array.isArray(evidence?.repositoryInstructionReviews) ? evidence.repositoryInstructionReviews : [];
  const answers = Array.isArray(evidence?.repositoryRuleAnswers) ? evidence.repositoryRuleAnswers : [];
  const nonempty = text => typeof text === "string" && text.trim().length > 0;
  const applies = (row, file, instruction) => row?.instruction === instruction && Array.isArray(row.paths) && row.paths.includes(file);
  const cited = (row, file, instruction) => applies(row, file, instruction) && Number.isInteger(row.line) && row.line > 0
    && nonempty(row.quote) && read(instruction)?.split(/\r?\n/)[row.line - 1]?.includes(row.quote)
    && (row.status === "done" && nonempty(row.evidence) || row.status === "not-applicable" && nonempty(row.reason));
  const problems = [];
  for (const entry of inventory) {
    for (const instruction of entry.instructionFiles) {
      if (!reviews.some(row => applies(row, entry.path, instruction) && nonempty(row.reason))
        && !answers.some(row => cited(row, entry.path, instruction))) {
        problems.push(`${entry.path}: review ${instruction} and cite its applicable rules or explain why none apply`);
      }
    }
    for (const rule of entry.rules) {
      if (!rule.line) {
        problems.push(`${entry.path}: cannot locate ${rule.name} in ${rule.instruction}`);
      } else if (!answers.some(row => cited(row, entry.path, rule.instruction) && row.line === rule.line
        && row.quote.includes(rule.anchor) && (row.status === "not-applicable"
          || (rule.changedWith ?? []).every(file => changed.has(file))))) {
        problems.push(`${entry.path}: answer ${rule.name} at ${rule.instruction}:${rule.line} with evidence of ${(rule.changedWith ?? []).join(", ") || "compliance"} or a reason it does not apply`);
      }
    }
  }
  return problems;
}

/**
 * Whether `text` names `file`, a literal repository-relative path, as a complete token. A disclosure is possible only
 * then; frozen-story-moves.mjs applies the same test to a story ID.
 */
export function namesFile(text, file) {
  return fileMentionIndex(text, file) >= 0;
}

/** Where `text` first names `file` as a complete token (namesFile), as the index of its first character; -1 when it does not. */
export function fileMentionIndex(text, file) {
  if (typeof file !== "string" || !file || file.trim() !== file || path.posix.isAbsolute(file)
      || /[\\`*?{}<>\x00-\x1f]/u.test(file) || file.split("/").some(part => !part || part === "." || part === "..")) return -1;
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp("(?:^|[\\s(`'\"“])" + escaped + "(?=$|[\\s)`'\"”,;:]|[.!](?=\\s|$))", "u").exec(text);
  return match ? match.index + match[0].length - file.length : -1;
}

/** Accept numbered ticket criteria as well as the normal tracker checklist, without inferring files from commands. */
export function citedCriteria(body) {
  // Join literal prose continuations only while still inside the same list item.
  const lines = [];
  let itemIndent = -1;
  for (const line of visibleMarkdownLines(body)) {
    const item = /^(\s*)(?:[-*] \[[ xX]\]|(?:AC[- ]?)?\d+[.):])\s+/u.exec(line);
    const continuation = itemIndent >= 0 && line.trim() && line.search(/\S/u) > itemIndent && !/^\s*(?:[-*+#>]|\d+[.)])\s/u.test(line);
    if (!item && continuation) lines[lines.length - 1] += " " + line.trim();
    else {
      lines.push(line);
      itemIndent = item ? item[1].length : -1;
    }
  }
  const text = lines.join("\n");
  const rows = ticketCriteria(text);
  if (unreadCriteriaProblems(text).length) return [];
  let inCriteria = false;
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) inCriteria = /^#{1,6}\s+(?:Scope and )?Acceptance criteria\s*:?\s*$/i.test(line);
    if (inCriteria) {
      const numbered = /^ {0,3}(?:AC[- ]?)?(\d+)[.):]\s+(?!\s*\[[ xX]\])(.+)$/.exec(line);
      if (numbered) rows.push({ id: "AC-" + numbered[1], text: numbered[2] });
    }
  }
  return rows;
}

/** A reader that records each file's evidence fingerprint in `evidence` and refuses a file that changed while read. */
export function fingerprintedReader(evidence) {
  return file => {
    const fingerprint = evidenceFingerprint(file);
    const bytes = readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== fingerprint.sha256) throw new Error("Citation evidence changed");
    evidence.push(fingerprint);
    return bytes.toString("utf8");
  };
}

/**
 * The ticket worker's latest complete read of the bound `ticket` (session-plan.mjs paths), read through `read`, with
 * its criteria; null when the saved body is not that read (or differs from `primaryBody`). A missing file throws.
 */
export function currentLiveTicket(worktree, ticket, read, primaryBody) {
  const paths = sessionPlanEvidencePaths(worktree);
  const doc = JSON.parse(read(paths.liveTicketDocument));
  const body = read(paths.liveTicket);
  if (currentTrackerBody(doc, ticket) !== body || (primaryBody !== undefined && primaryBody !== body)) return null;
  return { doc, body, criteria: citedCriteria(body) };
}

/** Match an exact protected path to both the live read and the CLI's verified operator reply. */
function protectedPathRuling(worktree, current, criterion, candidate, evidence) {
  try {
    const program = boundProgramRulingsFile(undefined, undefined, worktree);
    if (!program) return null;
    const fingerprints = [];
    const read = fingerprintedReader(fingerprints);
    const ruling = verifiedPathRuling(worktree, program, current.doc.slug, criterion, candidate, read);
    if (!ruling || !hasObservedTrackerRead(worktree, current, read)) return null;
    for (const fingerprint of fingerprints) if (!evidence.some(entry => entry.path === fingerprint.path)) evidence.push(fingerprint);
    return ruling;
  } catch {
    return null;
  }
}

/** Resolve the writer's path citations against the ticket worker's latest complete read of the bound ticket. */
export function pathCitationAuthority(worktree, record, { requested, primaryBody } = {}) {
  const empty = { citations: [], evidence: [] };
  const ticket = sessionLiveTicket(record ?? {});
  if (!ticket || record.status !== "active") return empty;
  try {
    const cardPath = path.join(absoluteGitDir(worktree), CARD_FILE);
    const evidence = [];
    const read = fingerprintedReader(evidence);
    const card = existsSync(cardPath) ? JSON.parse(read(cardPath)) : null;
    const claims = [];
    if (card?.stage === "locked" && card.plan?.justifications?.length && !cardProblems(card, "locked").problems.length) {
      for (const row of card.plan.justifications) {
        const item = card.criteria.find(entry => entry.id === row.cites);
        if (item && item.source.split(" ")[0] === ticket) claims.push({ ...row, text: item.text, source: item.source });
      }
    }
    for (const row of record.pathCitations ?? []) {
      if (row.ticket === ticket) claims.push({ ...row, source: "session" });
    }
    if (requested) claims.push({ ...requested, source: "request" });
    if (!claims.length) return empty;
    const current = currentLiveTicket(worktree, ticket, read, primaryBody);
    if (!current) return empty;
    const { doc, criteria } = current;
    const citations = [];
    for (const { path: file, cites, text, source } of claims) {
      const matching = criteria.filter(row => row.id === cites);
      if (matching.length !== 1 || (source !== "request" && matching[0].text !== text) || !namesFile(matching[0].text, file)) continue;
      if (!["session", "request", ticket].includes(source)) {
        const origin = /^(\S+) v([1-9]\d*)$/.exec(source);
        if (origin?.[1] !== ticket || Number(origin[2]) > doc.latestVersion) continue;
      }
      const ruling = protectedPathRuling(worktree, current, cites, file, evidence);
      citations.push({ path: file, criterion: cites, ticket, version: doc.latestVersion, text: matching[0].text, source,
        ...(ruling ? { ruling } : {}),
        disclosure: "Path authorization: `" + file + "` (" + ticket + " " + cites + ")." });
    }
    return citations.length ? { citations, evidence } : empty;
  } catch {
    // Missing, unreadable or partial private evidence grants no paths.
    return empty;
  }
}

/** Independently recorded human rulings can authorize an exact file action without a numbered criterion. */
export function recordedFileRulings(worktree, record, files) {
  const ticket = sessionLiveTicket(record ?? {});
  const evidence = [];
  if (!ticket || record.status !== "active") return { citations: [], evidence };
  try {
    const program = boundProgramRulingsFile(undefined, undefined, worktree);
    if (!program) return { citations: [], evidence };
    const rulings = parseRulingRecords(fingerprintedReader(evidence)(program), { includeDate: true }).records;
    const citations = files.flatMap(file => rulings.filter(ruling =>
      /^\d{4}-\d{2}-\d{2}$/.test(ruling.date ?? "") && namesFile(ruling.decision, file)).map(ruling => ({
      path: file, ticket, text: ruling.decision, source: "ruling", criterion: `Ruling ${ruling.date}`,
      disclosure: `Path authorization: \`${file}\` (Ruling ${ruling.date}).`,
    })));
    return { citations, evidence: citations.length ? evidence : [] };
  } catch { return { citations: [], evidence: [] }; }
}
