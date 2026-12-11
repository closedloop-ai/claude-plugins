// Which vibe-plugin skills a hook event's session loaded, read from the
// transcript the event names (Claude Code and Codex both pass transcript_path).
// A guard whose rule binds one skill's sessions checks it here, so a worker's
// or another skill's session never gets that skill's refusals or reminders.

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { VIBE_NAME_PATTERN, vibeSkillPattern } from "../shared/plugin-roots.mjs";
import { assertIsolatedTestRead } from "../lib/vibe/scripts/test-state-isolation.mjs";

/**
 * How much of a transcript a hook reads: all of it up to TRANSCRIPT_LIMIT_BYTES, else its first
 * HEAD_BYTES and last TAIL_BYTES. A long chat's transcript grows past what one string can hold
 * (Node's limit is about 512 MiB), and a whole read then returned nothing at all; the sticky hook
 * record (hook-session-scope.mjs) carries a load that falls between the two ends.
 */
export const TRANSCRIPT_LIMIT_BYTES = 64 * 1024 * 1024;
const HEAD_BYTES = 16 * 1024 * 1024;
const TAIL_BYTES = 48 * 1024 * 1024;

/**
 * Each skill's load markers, never a mention of its files: Claude Code's skill base line
 * ("Base directory for this skill: <...>/skills/<name>"), a Skill tool call, and Codex's
 * injected `<skill><name><plugin>:<name></name>` block, under either vibe plugin name. A plain
 * Read or a file listing of skills/vibe/SKILL.md once made any session in the plugin's own
 * repository a vibe session (PR #350 review).
 */
const SKILL_MARKERS = Object.freeze({
  vibe: skillMarker("skills\\/vibe", "vibe"),
  "fleet-orchestrator": skillMarker("skills\\/fleet-orchestrator", "fleet-orchestrator"),
  // Any skill of the vibe plugin: its base line under the plugin's own folder (a checkout's
  // plugins/vibe, or <vibe name>/<version> in a harness cache), a Skill call, or a Codex skill block.
  "vibe-plugin": skillMarker(`(?:plugins\\/vibe|${VIBE_NAME_PATTERN}\\/[^/"\\\\\\n]+)\\/skills\\/[a-z0-9-]+`, "[a-z0-9-]+"),
});

/** The transcript text at `file` (both ends of one past TRANSCRIPT_LIMIT_BYTES), or null when there is none to read. */
export function readTranscript(file) {
  if (typeof file !== "string" || file === "") return null;
  assertIsolatedTestRead(file);
  let fd = null;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    if (size <= TRANSCRIPT_LIMIT_BYTES) return readRange(fd, 0, size);
    return `${readRange(fd, 0, HEAD_BYTES)}\n${readRange(fd, size - TAIL_BYTES, TAIL_BYTES)}`;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Capture the append position from which this turnless prompt's host can record its hook output. */
export function transcriptPosition(file) {
  if (typeof file !== "string" || !file) return null;
  assertIsolatedTestRead(file);
  try {
    const { dev, ino, size } = statSync(file, { bigint: true });
    return `${dev}-${ino}-${size}`;
  } catch { return null; }
}

/** Yield contiguous, complete rollout records, optionally from a previously observed file position. */
export function* transcriptLines(file, position) {
  for (const { line } of transcriptRows(file, position)) yield line;
}

/** Offsets are bytes in the original file, including across split UTF-8 characters. */
function* transcriptRows(file, position) {
  if (typeof file !== "string" || !file) return;
  assertIsolatedTestRead(file);
  let fd;
  try {
    fd = openSync(file, "r");
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    let offset = 0;
    if (position !== undefined) {
      const [dev, ino, length] = position.split("-");
      offset = Number(length);
      if (dev !== String(stat.dev) || ino !== String(stat.ino) || !Number.isSafeInteger(offset) || offset < 0 || offset > size) return;
    }
    const buffer = Buffer.alloc(64 * 1024);
    let byteOffset = offset;
    let pending = [];
    while (offset < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!count) return;
      const chunk = buffer.subarray(0, count);
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        const tail = chunk.subarray(start, end);
        const line = pending.length === 0 ? tail.toString("utf8") : Buffer.concat([...pending, tail]).toString("utf8");
        yield { line, byteOffset };
        pending = [];
        start = end + 1;
        byteOffset = offset + start;
      }
      if (start < count) pending.push(Buffer.from(chunk.subarray(start)));
      offset += count;
    }
  } catch {
    // A missing or incomplete transcript cannot prove a notice was absent.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Read either Codex user-message record. Role-user response items can also carry injected context. */
export function codexUserMessage(row) {
  const payload = row?.payload;
  if (row?.type === "event_msg" && payload?.type === "user_message") return { event: payload };
  if (row?.type !== "response_item" || payload?.type !== "message" || payload.role !== "user"
      || !Array.isArray(payload.content)) return null;
  const metadata = payload.internal_chat_message_metadata_passthrough?.content_item_metadata;
  // Older rollouts omit provenance. When present, use it to exclude instructions and hook output.
  const content = metadata === undefined ? payload.content : payload.content.filter(
    (_, index) => metadata?.[index]?.provenance?.type === "user",
  );
  return { content };
}

/** Main-chat text replies after a hook asked a question. Exclude assistant text, tool results and injected context. */
export function* userReplies(file, position, chat, runtime) {
  for (const { text } of userReplyRecords(file, position, chat, runtime)) yield text;
}

/** Verified user replies with their harness timestamps and stable references in the supplied transcript. */
export function* userReplyRecords(file, position, chat, runtime, { interactiveOnly = false, question } = {}) {
  let asked = false;
  for (const { line, byteOffset } of transcriptRows(file, position)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (interactiveOnly && runtime === "claude" && row?.entrypoint !== "cli") continue;
    const recordId = runtime === "codex" ? row?.payload?.id ?? row?.id : row?.uuid ?? row?.message?.id;
    const recordRef = { transcriptPath: file, byteOffset };
    if (typeof recordId === "string" && recordId) recordRef.recordId = recordId;
    const timestamp = typeof row?.timestamp === "string" ? row.timestamp : null;
    if (question) {
      const answer = assistantReplyText(row, chat, runtime);
      if (answer) {
        asked = answer.includes(question);
      }
    }
    for (const text of verifiedReplyText(row, chat, runtime)) {
      if (question && !asked) continue;
      if (question) asked = false;
      yield { text, timestamp, recordRef };
    }
  }
}

/** Read an assistant's actual visible question, excluding tools, reasoning and injected context. */
function assistantReplyText(row, chat, runtime) {
  const payload = row?.payload;
  if (runtime === "codex" && row.type === "response_item" && payload?.type === "message" && payload.role === "assistant") {
    return payload.content?.filter(part => part.type === "output_text").map(part => part.text).join("\n");
  }
  if (runtime === "claude" && row?.sessionId === chat && row.type === "assistant" && !row.isSidechain) {
    return row.message?.content?.filter(part => part.type === "text").map(part => part.text).join("\n");
  }
  return null;
}

function* verifiedReplyText(row, chat, runtime) {
  if (runtime === "codex") {
    const message = codexUserMessage(row);
    if (typeof message?.event?.message === "string") yield message.event.message.trim();
    const content = message?.content;
    if (content?.length === 1 && content[0]?.type === "input_text" && typeof content[0].text === "string") {
      yield content[0].text.trim();
    }
    return;
  }
  if (row?.sessionId !== chat || row.type !== "user" || row.isSidechain === true || row.isMeta === true ||
      row.toolUseResult !== undefined || row.message?.role !== "user") return;
  const { content } = row.message;
  if (typeof content === "string") yield content.trim();
  else if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    yield content[0].text.trim();
  }
}

function readRange(fd, position, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, position + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read).toString("utf8");
}

/** Whether transcript `text` shows the session loaded `skill` (a key of SKILL_MARKERS). */
export function loadsSkill(text, skill) {
  return lastLoad(text, skill) >= 0;
}

/** Of `skills`, the one transcript `text` loaded most recently, or null when it loaded none. */
export function latestSkill(text, skills) {
  let latest = null;
  let at = -1;
  for (const skill of skills) {
    const position = lastLoad(text, skill);
    if (position > at) {
      latest = skill;
      at = position;
    }
  }
  return latest;
}

function lastLoad(text, skill) {
  if (typeof text !== "string") return -1;
  let position = -1;
  for (const match of text.matchAll(SKILL_MARKERS[skill])) position = match.index;
  return position;
}

/** The load markers of a skill whose base directory ends in `base` and whose id is `<either vibe name>:<skill>`. */
function skillMarker(base, skill) {
  const id = vibeSkillPattern(skill);
  return new RegExp(`Base directory for this skill: [^"\\\\\\n]*\\/${base}(?=\\\\n|\\n|"|$)|"skill":\\s*"${id}"|<name>${id}<\\/name>`, "gm");
}
