// Independent sources shared by the question, live-ticket and PR gates.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { nativeSessionTranscript } from "../../../lib/vibe/scripts/native-session-transcript.mjs";
import { providerDataOr, recordedBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { readWorkerScope } from "../../../lib/vibe/scripts/worker-scope.mjs";
import { eventCwd } from "../../../hooks/hook-dispatch.mjs";
import { transcriptLines } from "../../../hooks/skill-transcript.mjs";
import { sessionPlanEvidencePaths } from "../../vibe/scripts/session-plan.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { chatBinding, commandChat, worktreePrograms } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
const { readSessionRecord, sessionLiveTicket } = await vibeCore("lib/vibe/scripts/session-record.mjs");

/** Locate the rulings of this chat's program or the unique program registering its writer worktree. */
export function boundProgramRulingsFile(chat = commandChat(), home = os.homedir(), worktree = null) {
  const binding = chatBinding(chat, { HOME: home });
  const bound = binding && path.join(binding.home, "programs", binding.program);
  const registered = worktree ? worktreePrograms(worktree, { ...process.env, HOME: home }) : [];
  const programs = new Set([...registered, ...(bound ? [bound] : [])].map(directory => realpathSync(directory)));
  return programs.size === 1 ? path.join([...programs][0], "rulings.md") : null;
}

/** Read the rulings of the one program this conversation or, when given, its registered writer worktree names. */
export function boundProgramRulings(chat = commandChat(), home = os.homedir(), worktree = null) {
  const file = boundProgramRulingsFile(chat, home, worktree);
  return file && existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Return the complete latest tracker body only when the snapshot identifies the expected ticket. */
export function currentTrackerBody(snapshot, ticket) {
  const version = snapshot?.version;
  if (!snapshot?.slug || (ticket && snapshot.slug !== ticket) || !Number.isSafeInteger(snapshot.latestVersion)
      || snapshot.latestVersion < 1 || version?.version !== snapshot.latestVersion || version.contentTruncated
      || typeof version.content !== "string" || !version.content.trim()) return null;
  return version.content;
}

const liveReadPath = (worktree, home) => path.join(sessionPlanEvidencePaths(worktree, home).root, "observed-tracker-read.json");
const bodyDigest = body => createHash("sha256").update(body).digest("hex");

/** Record evidence from a scoped ticket worker's bound tracker read for later transcript verification. */
export function observeTrackerRead(event, home = os.homedir()) {
  const tool = event?.tool_name;
  if (typeof tool !== "string" || !tool.startsWith("mcp__") || !event.session_id) return null;
  const worker = readWorkerScope(event.session_id, home);
  if (worker?.agent !== "vibe-ticket-worker") return null;
  const worktree = eventCwd(event);
  if (realpathSync(worker.worktree) !== realpathSync(worktree)) return null;
  const binding = recordedBinding({ worktree, conversation: event.session_id, home });
  if (!binding) return null;
  const createTool = providerDataOr(binding, "tickets", "issueCreateTool", null);
  const readOperation = providerDataOr(binding, "tickets", "projectTracker", null)?.operations?.ticket;
  const prefix = typeof createTool === "string" ? createTool.slice(0, createTool.lastIndexOf("__") + 2) : null;
  if (!readOperation || !prefix || !tool.startsWith(prefix) || tool.slice(prefix.length).replaceAll("_", "-") !== readOperation) return null;
  const data = trackerToolPayload(event.tool_response);
  if (data) observeBoundTrackerRead(worktree, data.document ?? data, event.tool_input ?? {},
    { worker: worker.sessionId, file: event.transcript_path, tool, call: event.tool_use_id }, home);
  return null;
}

/** Persist the current ticket worker's tracker response as observed by the harness hook. */
function observeBoundTrackerRead(worktree, document, input, { worker, file, tool, call }, home) {
  const ticket = sessionLiveTicket(readSessionRecord(worktree) ?? {});
  if (!ticket || ![ticket, document?.id].includes(input.documentId) || !input.includeContent) return;
  const body = currentTrackerBody(document, ticket);
  writeAtomic(liveReadPath(worktree, home), { ticket, version: document?.latestVersion,
    digest: body === null ? null : bodyDigest(body), worker, file, tool, call, observedAt: Date.now() });
}

/** Decode the provider response as represented by hook events and native tool result rows. */
export function trackerToolPayload(value) {
  if (typeof value === "string") {
    try { return trackerToolPayload(capturedJson(value)); } catch { return null; }
  }
  if (Array.isArray(value) && value[0]?.type === "text") return trackerToolPayload(value[0].text);
  if (!value || typeof value !== "object" || value.isError === true) return null;
  return value.structuredContent ?? (value.content ? trackerToolPayload(value.content) : value);
}

/** Verify the saved read against the native tool use and its actual response in the ticket worker's transcript. */
function trackerReadInTranscript(evidence, doc) {
  if (typeof evidence.call !== "string" || !evidence.call || typeof evidence.tool !== "string") return false;
  const transcript = nativeSessionTranscript(evidence.file, { id: evidence.worker, runtime: "claude" });
  let matched = false;
  for (const line of transcriptLines(transcript)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.sessionId !== evidence.worker || row.isSidechain === true || !Array.isArray(row.message?.content)) continue;
    for (const content of row.message.content) {
      if (row.type === "assistant" && row.message.role === "assistant" && content.type === "tool_use" &&
          content.id === evidence.call && content.name === evidence.tool &&
          [doc.slug, doc.id].filter(Boolean).includes(content.input?.documentId) && content.input?.includeContent === true) matched = true;
      if (matched && row.type === "user" && row.message.role === "user" && content.type === "tool_result" &&
          content.tool_use_id === evidence.call && content.is_error !== true) {
        const payload = trackerToolPayload(content.content);
        const result = payload?.document ?? payload;
        const body = currentTrackerBody(result, doc.slug);
        return body !== null && result.latestVersion === doc.latestVersion && bodyDigest(body) === evidence.digest;
      }
    }
  }
  return false;
}

/** A protected path needs the body seen in the ticket worker's live read, not just two matching copies. */
export function hasObservedTrackerRead(worktree, current, read, home = os.homedir()) {
  const evidence = JSON.parse(read(liveReadPath(worktree, home)));
  const age = Date.now() - evidence.observedAt;
  return age >= 0 && age <= 30 * 60_000 && evidence.ticket === current.doc.slug && evidence.version === current.doc.latestVersion &&
    evidence.digest === bodyDigest(current.body) && trackerReadInTranscript(evidence, current.doc);
}

/** A candidate ticket, PR draft, or caller-supplied text cannot create its own settlement authority. */
export function settlementSources(worktree) {
  const sources = [boundProgramRulings(undefined, undefined, worktree)];
  if (!worktree) return sources;
  const ticket = sessionLiveTicket(readSessionRecord(worktree) ?? {});
  const file = sessionPlanEvidencePaths(worktree).liveTicketDocument;
  if (ticket && existsSync(file)) sources.push(currentTrackerBody(JSON.parse(readFileSync(file, "utf8")), ticket));
  return sources;
}
