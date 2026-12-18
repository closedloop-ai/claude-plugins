import { git, readSessionRecord, sessionLiveTicket, writeSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";
import { readEvidence } from "./handoff-evidence.mjs";

export class BodyFileError extends Error {}

/** The named checks a ticketed session override may cover. */
export const OVERRIDE_CHECKS = Object.freeze({
  HeadOwnership: "head ownership", SessionRecord: "session record", HandoffGate: "handoff gate", VisualQa: "visual QA",
});

/** Read one bounded literal PR body file or return a path-specific refusal. */
export function readPrBodyEvidence(bodyFile, maxBytes = 65536) {
  if (!bodyFile) throw new BodyFileError("the PR body-file path is missing or could not be read");
  try {
    return readEvidence(bodyFile, undefined, maxBytes);
  } catch (error) {
    throw new BodyFileError(`PR body-file ${JSON.stringify(bodyFile)} could not be read: ${error.message}`);
  }
}

/** Return the literal text for consumers that do not retain a fingerprint. */
export function readPrBodyFile(bodyFile, maxBytes) {
  return readPrBodyEvidence(bodyFile, maxBytes).text;
}


const CHECKS = new Set([...Object.values(OVERRIDE_CHECKS), "ci lanes", "e2e lane", "database cost", "unit review"]);
const members = session => new Set([sessionLiveTicket(session), session.ticket, ...(Array.isArray(session.memberTickets) ? session.memberTickets : [])]);

/** Scope a verbatim operator reply to one bound ticket, check and committed head. */
export function sessionGateOverride(worktree, head, check, { program, prefix, verifyReply = recordedOperatorReply } = {}) {
  const session = readSessionRecord(worktree);
  if (!session || !CHECKS.has(check) || !/^[a-f0-9]{40}$/.test(head ?? "")) return null;
  const programs = program ? [program] : worktreePrograms(worktree);
  if (programs.length > 1) return null;
  const start = Number(git(worktree, ["show", "-s", "--format=%ct", head])) * 1000 - 1;
  for (const row of Array.isArray(session.gateOverrides) ? session.gateOverrides : []) {
    if (row?.head !== head || row.check !== check || !members(session).has(row.ticket) || !row.ticket) continue;
    const expected = prefix ?? `Approve ${row.ticket} ${check} ${head}:`;
    if (typeof row.quote === "string" && row.quote.startsWith(expected + " ") && row.quote.slice(expected.length).trim()
        && verifyReply(programs[0], row.quote, start, { worktree })) return row;
  }
  return null;
}

/** Store a candidate from the owning conversation. Publication re-verifies its native source. */
export function recordSessionGateOverride(worktree, { ticket, check, quote }) {
  const session = readSessionRecord(worktree);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  if (!session || !ticket || !members(session).has(ticket) || !CHECKS.has(check) || !quote?.trim()) {
    throw new Error("A gate override needs the session's ticket, a named check and the verbatim operator reply");
  }
  const gateOverrides = (session.gateOverrides ?? []).filter(row => row.head !== head || row.check !== check || row.ticket !== ticket);
  writeSessionRecord(worktree, { ...session, gateOverrides: [...gateOverrides, { ticket, check, head, quote }] });
}
