import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { capturedJson } from "./captured-json.mjs";
import { redactUserinfo } from "./cloud-validation-host.mjs";
import { writeAtomic } from "./owned-state.mjs";

/** The newest saved create streams kept; older ones are deleted when a new one is saved. */
export const KEPT_STREAMS = 5;
/** The stream characters one saved file holds at most; the last lines are kept, since the tool call and its result end the stream. */
export const STREAM_CHARS = 256 * 1024;
const SAVED_NAME = /^\d{8}T\d{6}\d{3}Z-[\w-]+\.json$/;
/**
 * A RemoteTrigger call Claude Code refused before running it (every call's input was rejected, so the tool never
 * reached the routine service): nothing was created, changed or run.
 */
export const TOOL_NOT_EXECUTED = "CLOUD_TOOL_NOT_EXECUTED";
/** A create, update or run that Claude Code refused because nobody could approve it: nothing reached the routine service. */
export const APPROVAL_REFUSED = "CLOUD_APPROVAL_REFUSED";
/** Whether this error proves Claude Code stopped the call before the routine service saw it. */
export const nothingSent = (error) => error?.code === TOOL_NOT_EXECUTED || error?.code === APPROVAL_REFUSED;

/** One line of reported text with credential strings (URL and proxy userinfo included) removed, or "" for a non-string. */
export function redactedLine(value, preserveFormatting = false) {
  if (typeof value !== "string") return "";
  const clean = redactUserinfo(value).replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+|\bBearer\s+[A-Za-z0-9._~+-]+/gi, "[redacted]");
  return preserveFormatting ? clean.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "") : clean.replace(/[\x00-\x20\x7f]+/g, " ").trim();
}

/**
 * The prompt for one RemoteTrigger call. The tool input is indented, one key per line: retyping it as one compact
 * line, the model closed the deeply nested create input with one brace too many, Claude Code refused the unparsable
 * input and the create's single turn ended with nothing sent.
 */
export function remoteTriggerPrompt(sent) {
  return `Call RemoteTrigger exactly once with this complete tool input:\n\n${JSON.stringify(sent, null, 2)}\n\nDo not call any other tool or take any other action.`;
}

/**
 * Match execution evidence to tool calls. Proposed tool use without a result never proves an execution; `unanswered`
 * counts the calls that have none.
 */
export function remoteTriggerStream(stdout) {
  const proposed = new Map();
  const answered = new Set();
  const executed = [];
  let terminal = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = capturedJson(line);
    if (event?.type === "result") terminal = event;
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item?.type === "tool_use" && item.name === "RemoteTrigger" && typeof item.id === "string") {
        proposed.set(item.id, proposed.has(item.id) ? undefined : item.input);
      }
      if (item?.type === "tool_result" && proposed.has(item.tool_use_id)) {
        const raw = typeof item.content === "string" ? item.content : Array.isArray(item.content)
          ? item.content.map((entry) => entry?.text ?? "").join("\n") : "";
        executed.push({ id: item.tool_use_id, input: proposed.get(item.tool_use_id), raw, structured: event.tool_use_result });
        answered.add(item.tool_use_id);
      }
    }
  }
  return { terminal, executed, unanswered: [...proposed.keys()].filter((id) => !answered.has(id)).length };
}

/**
 * True only when every RemoteTrigger call in the stream was answered by Claude Code's own input rejection (its input
 * could not be parsed, so the tool never ran) and no call is left without an answer: then no request reached the service.
 */
export function rejectedBeforeRun(frames) {
  return frames.executed.length > 0 && frames.unanswered === 0 && frames.executed.every(({ input, raw }) =>
    Boolean(input) && Object.hasOwn(input, "__unparsedToolInput") && raw.trimStart().startsWith("<tool_use_error>"));
}

/** True only when Claude Code's final event lists every RemoteTrigger call in the stream as denied. */
export function refusedForApproval(frames) {
  const denials = Array.isArray(frames.terminal?.permission_denials) ? frames.terminal.permission_denials : [];
  const denied = new Set(denials.map((denial) => denial?.tool_use_id));
  return frames.executed.length > 0 && frames.unanswered === 0 && frames.executed.every(({ id }) => denied.has(id));
}

/** Where vibe keeps the Claude stream of each failed RemoteTrigger create: private, outside any worktree. */
export function createStreamDir(home = os.homedir()) { return path.join(home, ".codex", "vibe", "cloud", "create-streams"); }

/**
 * Keep the redacted stream of a failed RemoteTrigger helper. Create retains its existing intent-based location;
 * other actions have a separate bounded history and unique names for repeated attempts. Credential strings are removed before the stream is
 * cut to its last STREAM_CHARS characters; only the newest KEPT_STREAMS files stay. Returns the saved path, or null
 * when nothing could be saved: keeping the evidence never hides the create's own failure.
 */
export function keepTriggerStream({ home = os.homedir(), action, intent, result, now = new Date() }) {
  try {
    const lines = String(result?.stdout ?? "").split("\n").filter((line) => line.trim()).map((line) => redactedLine(line, true));
    const kept = [];
    let chars = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      chars += lines[index].length;
      if (chars > STREAM_CHARS) break;
      kept.unshift(lines[index]);
    }
    const dir = action === "create" ? createStreamDir(home) : path.join(path.dirname(createStreamDir(home)), "trigger-streams");
    const stamp = now.toISOString().replace(/[-:.]/g, "");
    const label = action === "create" ? (/^[\w-]{1,64}$/.test(intent ?? "") ? intent : "no-intent") : randomUUID();
    const file = path.join(dir, `${stamp}-${label}.json`);
    writeAtomic(file, {
      savedAt: now.toISOString(), action, intent: intent ?? null, exitStatus: result?.status ?? null,
      processError: redactedLine(result?.error?.message) || null, stderr: redactedLine(String(result?.stderr ?? ""), true).slice(-4096),
      droppedLines: lines.length - kept.length, lines: kept,
    });
    const saved = readdirSync(dir).filter((name) => SAVED_NAME.test(name)).sort();
    for (const name of saved.slice(0, Math.max(0, saved.length - KEPT_STREAMS))) rmSync(path.join(dir, name), { force: true });
    return file;
  } catch {
    return null;
  }
}

/** Preserve the create stream interface for existing callers. */
export const keepCreateStream = (options) => keepTriggerStream({ ...options, action: "create" });
