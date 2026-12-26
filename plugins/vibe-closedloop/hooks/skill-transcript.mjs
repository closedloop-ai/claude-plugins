// Which vibe-plugin skills a hook event's session loaded, read from the
// transcript the event names (Claude Code and Codex both pass transcript_path).
// A guard whose rule binds one skill's sessions checks it here, so a worker's
// or another skill's session never gets that skill's refusals or reminders.

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { VIBE_NAME_PATTERN, vibeSkillOf } from "../shared/plugin-roots.mjs";
import { operatorPrompt } from "./operator-prompt.mjs";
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

const BASE_DIRECTORY = /^Base directory for this skill: (.+)\/skills\/([a-z0-9-]+)$/;
const VIBE_BASE = new RegExp(`(?:/plugins/vibe|/${VIBE_NAME_PATTERN}/[^/]+)$`);
const CODEX_SKILL = /^<skill>\s*<name>([^<>]+)<\/name>[\s\S]*<\/skill>$/;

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
      // A restart can renumber the disk, so the saved device number proves nothing. The inode names the file.
      const [, ino, length] = position.split("-");
      offset = Number(length);
      if (ino !== String(stat.ino) || !Number.isSafeInteger(offset) || offset < 0 || offset > size) return;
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

/**
 * Main-chat text replies after a hook asked a question. Exclude assistant text, tool results and injected context, and
 * queued messages too: the caller sees no timestamp, and one typed before the question can be saved after it.
 */
export function* userReplies(file, position, chat, runtime) {
  for (const { text } of userReplyRecords(file, position, chat, runtime, { queued: false })) yield text;
}

/** Verified user replies with their harness timestamps and stable references in the supplied transcript. */
export function* userReplyRecords(file, position, chat, runtime, { interactiveOnly = false, question, queued = !question } = {}) {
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
    // A queued message is saved after rows newer than it, so its place cannot show which question it answers.
    const reply = (queued && queuedHumanReply(row)) || row;
    for (const candidate of verifiedReplyText(reply, chat, runtime)) {
      const text = operatorPrompt(candidate, { standalone: true });
      if (!text) continue;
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

/**
 * The user row for a message a person typed while a turn was running, else null. Claude Code saves other sessions'
 * messages, task notifications and automatic continuations in the same shape, so both human markers are required.
 */
export function queuedHumanReply(row) {
  const { attachment } = row ?? {};
  if (row?.type !== "attachment" || attachment?.type !== "queued_command" || attachment.origin?.kind !== "human" ||
      attachment.humanTurn !== true || attachment.isMeta === true) return null;
  return { ...row, type: "user", message: { role: "user", content: attachment.prompt } };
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

/** Loads from Claude's main-thread Skill calls and injected base directories. Legacy base records are opt-in. */
export function claudeLoadedSkills(row, { allowLegacyBase = false } = {}) {
  if (row?.isSidechain === true) return [];
  const content = row?.message?.content;
  if (row?.type === "assistant" && Array.isArray(content)) {
    return content.flatMap(block => {
      const name = block?.type === "tool_use" && block.name === "Skill" && vibeSkillOf(block.input?.skill);
      return name ? [{ name, plugin: true }] : [];
    });
  }
  if (row?.type !== "user" || row.toolUseResult !== undefined) return [];
  // Older records can omit isMeta and store the base line as a flat message or role-user content.
  if (allowLegacyBase && row.isMeta === undefined) {
    const text = typeof row.message === "string" ? row.message : row.message?.role === "user" ? content : null;
    const match = typeof text === "string" ? BASE_DIRECTORY.exec(text) : null;
    return match && match[0] === text && VIBE_BASE.test(match[1]) ? [{ name: match[2], plugin: true }] : [];
  }
  if (row.isMeta !== true) return [];
  const texts = typeof content === "string" ? [content] : Array.isArray(content)
    ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text) : [];
  return texts.flatMap(text => {
    const match = BASE_DIRECTORY.exec(text.split(/\r?\n/, 1)[0]);
    return match ? [{ name: match[2], plugin: VIBE_BASE.test(match[1]) }] : [];
  });
}

/** Codex records injected skills in dedicated input blocks of a role-user response item. */
function codexLoadedSkills(row) {
  const item = row?.payload;
  if (row?.type !== "response_item" || item?.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) return [];
  const metadata = item.internal_chat_message_metadata_passthrough?.content_item_metadata;
  return item.content.flatMap((block, index) => {
    // Older rollouts omit item provenance. They still need a complete, standalone skill envelope.
    if (metadata?.[index]?.provenance?.type === "user" || block?.type !== "input_text" || typeof block.text !== "string") return [];
    const name = vibeSkillOf(CODEX_SKILL.exec(block.text.trim())?.[1]);
    return name ? [{ name, plugin: true }] : [];
  });
}

/** Whether transcript `text` contains a trusted load of this skill. */
export function loadsSkill(text, skill) {
  return latestSkill(text, [skill]) !== null;
}

/** The last trusted load among `skills`, in transcript and content block order. */
export function latestSkill(text, skills) {
  if (typeof text !== "string") return null;
  let latest = null;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end === -1 ? undefined : end);
    start = end === -1 ? text.length : end + 1;
    if (!line.includes("skill") && !line.includes("Skill")) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    for (const { name, plugin } of [...claudeLoadedSkills(row, { allowLegacyBase: true }), ...codexLoadedSkills(row)]) {
      const found = skills.find(skill => skill === "vibe-plugin" ? plugin : name === skill);
      if (found) latest = found;
    }
  }
  return latest;
}
