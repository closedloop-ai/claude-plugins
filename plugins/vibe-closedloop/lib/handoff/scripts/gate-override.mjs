import { git, readSessionRecord, readSessionRecordFile, sessionLiveTicket, sessionRecordPath, writeSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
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
export function sessionGateOverride(worktree, head, check, options) {
  return sessionGateOverrides(worktree, head, check, options)[0] ?? null;
}

/** Every verified exception for the check and head, one per approved ticket. */
export function sessionGateOverrides(worktree, head, check, { program, prefix, verifyReply = recordedOperatorReply } = {}) {
  let file;
  try { file = sessionRecordPath(worktree); }
  catch { return []; } // Outside a git checkout there is no session record, so nothing is excepted.
  const session = readSessionRecordFile(file);
  const rows = Array.isArray(session?.gateOverrides) ? session.gateOverrides : [];
  if (!CHECKS.has(check) || !rows.some(row => row?.check === check)) return [];
  if (head === undefined) {
    try { head = git(worktree, ["rev-parse", "--verify", "HEAD"]); }
    catch { return []; } // An unborn checkout has no commit an exception can cover.
  }
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) return [];
  const programs = program ? [program] : worktreePrograms(worktree);
  if (programs.length > 1) return [];
  const start = Number(git(worktree, ["show", "-s", "--format=%ct", head])) * 1000 - 1;
  return rows.filter(row => {
    if (row?.head !== head || row.check !== check || !members(session).has(row.ticket) || !row.ticket) return false;
    const expected = prefix ?? `Approve ${row.ticket} ${check} ${head}:`;
    return typeof row.quote === "string" && row.quote.startsWith(expected + " ") && row.quote.slice(expected.length).trim()
      && verifyReply(programs[0], row.quote, start, { worktree });
  });
}

/** Store a candidate from the owning conversation. Publication re-verifies its native source. */
export function recordSessionGateOverride(worktree, { ticket, check, quote }) {
  const session = readSessionRecord(worktree);
  if (!session || !ticket || !members(session).has(ticket) || !CHECKS.has(check) || !quote?.trim()) {
    policyAdvisory({ worktree, code: "GATE_OVERRIDE_UNRECORDED",
      found: "No gate override was recorded",
      suggest: "supply the session's ticket, a named check and the verbatim operator reply" });
    return false;
  }
  const head = git(worktree, ["rev-parse", "HEAD"]);
  const gateOverrides = (session.gateOverrides ?? []).filter(row => row.head !== head || row.check !== check || row.ticket !== ticket);
  writeSessionRecord(worktree, { ...session, gateOverrides: [...gateOverrides, { ticket, check, head, quote }] });
  return true;
}
