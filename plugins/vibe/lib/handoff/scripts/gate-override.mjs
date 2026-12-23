import path from "node:path";
import { git, readSessionRecord, readSessionRecordFile, sessionLiveTicket, sessionRecordPath, writeSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import { readEvidence } from "./handoff-evidence.mjs";
import { sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { inventoryBlockingRuleNames } from "../../../skills/handoff/scripts/inventory-cache.mjs";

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


const CHECKS = new Set([...Object.values(OVERRIDE_CHECKS), "ci lanes", "e2e lane", "database cost", "database slowdown", "unit review", "cloud lanes"]);
const members = session => new Set([sessionLiveTicket(session), session.ticket, ...(Array.isArray(session.memberTickets) ? session.memberTickets : [])]);

/** Scope a verbatim operator reply to one bound ticket, check and committed head. */
export function sessionGateOverride(worktree, head, check, options) {
  return sessionGateOverrides(worktree, head, check, options)[0] ?? null;
}

/** Every verified exception for the check and head, one per approved ticket. */
export function sessionGateOverrides(worktree, head, check, { program, prefix, verifyReply = recordedOperatorReply, sourceDiff } = {}) {
  let file;
  try { file = sessionRecordPath(worktree); }
  catch { return []; } // Outside a git checkout there is no session record, so nothing is excepted.
  const session = readSessionRecordFile(file);
  const rows = Array.isArray(session?.gateOverrides) ? session.gateOverrides : [];
  if (!rows.some(row => row?.check === check && (CHECKS.has(check) || sourceDiff && row.sourceDiff === sourceDiff))) return [];
  if (head === undefined) {
    try { head = git(worktree, ["rev-parse", "--verify", "HEAD"]); }
    catch { return []; } // An unborn checkout has no commit an exception can cover.
  }
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) return [];
  const verify = gateReplyVerifier(worktree, head, { program, verifyReply });
  return rows.filter(row => {
    if (row?.head !== head || row.check !== check || !members(session).has(row.ticket) || !row.ticket ||
        !CHECKS.has(check) && row.sourceDiff !== sourceDiff) return false;
    const expected = prefix ?? `Approve ${row.ticket} ${check} ${head}:`;
    return typeof row.quote === "string" && row.quote.startsWith(expected + " ") && row.quote.slice(expected.length).trim()
      && verify(row.quote);
  });
}

/** Verify a verbatim reply in the owning conversation after the approved commit was made. */
export function gateReplyVerifier(worktree, head, { program, verifyReply = recordedOperatorReply } = {}) {
  const programs = program ? [program] : worktreePrograms(worktree);
  if (programs.length > 1) return () => false;
  const start = Number(git(worktree, ["show", "-s", "--format=%ct", head])) * 1000 - 1;
  return (quote) => verifyReply(programs[0], quote, start, { worktree });
}

/** Store a candidate from the owning conversation. Publication re-verifies its native source. */
export function recordSessionGateOverride(worktree, { ticket, check, quote }) {
  const legacy = CHECKS.has(check);
  const source = legacy ? null : sourceIdentity(worktree);
  const ruleNames = legacy ? [] : inventoryBlockingRuleNames(path.dirname(sessionRecordPath(worktree)), source);
  const ruleSpecific = ruleNames.includes(check);
  if (!legacy && !ruleSpecific) {
    throw new Error(`Unknown gate check ${JSON.stringify(check)}. Accepted checks: ${[...CHECKS].join(", ")}. `
      + `Rule-specific routes: ${ruleNames.join(", ") || "none reported for this source; run handoff-inventory --phase handoff first"}.`);
  }
  const session = readSessionRecord(worktree);
  if (!session || !ticket || !members(session).has(ticket) || !quote?.trim()) {
    policyAdvisory({ worktree, code: "GATE_OVERRIDE_UNRECORDED",
      found: "No gate override was recorded",
      suggest: "supply the session's ticket, a named check and the verbatim operator reply" });
    return false;
  }
  const head = source?.head ?? git(worktree, ["rev-parse", "HEAD"]);
  const gateOverrides = (session.gateOverrides ?? []).filter(row => row.head !== head || row.check !== check || row.ticket !== ticket);
  writeSessionRecord(worktree, { ...session, gateOverrides: [...gateOverrides,
    { ticket, check, head, quote, ...(ruleSpecific ? { sourceDiff: source.diffSha256 } : {}) }] });
  return true;
}

/** Classify current findings against verified rule-scoped operator replies, once per rule. */
export function applyInventoryRuleOverrides(worktree, source, findings) {
  const decisions = new Map();
  const blocked = [];
  const overridden = [];
  for (const finding of findings) {
    const { rule } = finding;
    if (!decisions.has(rule)) decisions.set(rule, CHECKS.has(rule) ? null :
      sessionGateOverride(worktree, source.head, rule, { sourceDiff: source.diffSha256 }));
    const override = decisions.get(rule);
    if (override) overridden.push({ ...finding, override });
    else blocked.push(finding);
  }
  return { blocked, overridden };
}
