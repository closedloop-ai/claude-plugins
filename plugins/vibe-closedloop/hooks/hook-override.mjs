// Shared approval path at the hook output boundary. A block challenges one
// immutable tool input in one session. Only the harness can decide native
// prompts or supply a transcript that contains a person-authored reply.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessOfCommand, processAncestry } from "../lib/vibe/scripts/harness-identity.mjs";
import { absoluteGitDir } from "../lib/vibe/scripts/session-record.mjs";
import { CONVERSATION_ID, readJson, startupDir } from "../lib/vibe/scripts/startup-record.mjs";
import { transcriptPosition, userReplyRecords } from "./skill-transcript.mjs";

import { nativeReplyTranscripts, safeTranscript } from "../lib/vibe/scripts/native-session-transcript.mjs";

const OVERRIDE_DIR = "hook-overrides";
const CODE = /^[a-f0-9]{12}$/;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Claude hook children have piped stdin, so inspect the hosting Claude process and its terminal. */
function interactiveClaude() {
  const host = processAncestry().find(harnessOfCommand);
  if (harnessOfCommand(host) !== "claude" || /(?:^|\s)(?:-p|--print)(?:\s|$)/.test(host)) return false;
  try {
    closeSync(openSync("/dev/tty", "r"));
    return true;
  } catch {
    return false;
  }
}

function canonicalInput(value) {
  if (Array.isArray(value)) return value.map(canonicalInput);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalInput(value[key])]));
}

function canonicalPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return null;
  try { return realpathSync(value); } catch { return null; }
}

function overrideState(event, options) {
  const chat = event?.session_id;
  if (!CONVERSATION_ID.test(chat ?? "") || chat === "." || chat === ".." || typeof event?.tool_name !== "string") return null;
  // Codex supplies turn_id on PreToolUse. A nested Codex thread may inherit
  // CLAUDE_CODE_SESSION_ID, so the actual hook envelope takes precedence.
  const env = options.env ?? process.env;
  const runtime = options.runtime ?? (typeof event.turn_id === "string" || env.CODEX_THREAD_ID === chat ? "codex" : "claude");
  const home = env.HOME || os.homedir();
  const cwd = event.cwd ?? process.cwd();
  let stateDir = options.stateDir;
  if (!stateDir) {
    let gitDir;
    try { gitDir = absoluteGitDir(options.worktree ?? cwd); } catch { /* Pre-worktree and non-repo chats use startup state. */ }
    stateDir = path.join(gitDir ?? startupDir(home), OVERRIDE_DIR);
  }
  const commandHash = hash(JSON.stringify([event.tool_name, canonicalInput(event.tool_input), canonicalPath(cwd) ?? cwd]));
  const request = hash(JSON.stringify([runtime, chat, commandHash]));
  const pendingFile = path.join(stateDir, `${request}.pending.json`);
  return {
    chat, runtime, env, home, stateDir, pendingFile, commandHash, request,
    current: canonicalPath(event.transcript_path), toolUseId: event.tool_use_id, promptId: event.prompt_id,
    time: new Date((options.now ?? Date.now)()).toISOString(),
  };
}

function nativePendingFile(state) {
  // Claude can run the same command in two parallel tool invocations. Keep
  // their native prompts distinguishable by tool id. PostToolUse may include
  // input added by the harness, such as the answers to AskUserQuestion.
  const name = hash(JSON.stringify([state.chat, state.toolUseId]));
  return path.join(state.stateDir, `${name}.native-pending.json`);
}

function receiptFile(state, code) {
  return path.join(state.stateDir, `${state.request}-${code}.approved.json`);
}

/** Publish a complete record once, so concurrent hook processes all read the same winner. */
function publishOnce(state, file, value) {
  mkdirSync(state.stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}`;
  writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  try {
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

function writeReceipt(state, pending, source, messageTimestamp, via) {
  // A competing receipt is distinct from an I/O error. Only the first case
  // can be resolved by reading the winner's record.
  return publishOnce(state, receiptFile(state, pending.code), {
    commandHash: state.commandHash, code: pending.code, source, messageTimestamp,
    time: state.time, blockedAt: pending.time, toolUseId: state.toolUseId, promptId: state.promptId, via,
  });
}

/**
 * The person's reply that approves this block: the approval line as the whole message, so a pasted log or a quoted
 * refusal approves nothing. `mixed` says a reply after the block held that line beside other text.
 */
function verifiedApproval(state, pending) {
  const after = Date.parse(pending.time);
  const reply = `Approve vibe override ${pending.code}`;
  const line = new RegExp(`\\b${reply}\\b`);
  let mixed = false;
  const approved = (record) => {
    if (!(Date.parse(record.timestamp) > after)) return false;
    if (record.text === reply) return true;
    mixed ||= line.test(record.text);
    return false;
  };
  // File mtimes can lag the harness timestamp on a coarse filesystem. The
  // native record timestamp and the saved byte boundary decide ordering.
  if (pending.position && pending.transcript === state.current && safeTranscript(state.current, 0)) {
    for (const record of userReplyRecords(state.current, pending.position, state.chat, state.runtime)) {
      if (approved(record)) return { approval: record };
    }
  }
  for (const { runtime, chat, file } of nativeReplyTranscripts({ env: state.env, home: state.home, notBefore: after - 2000 })) {
    // If the retry moved, the original rollout still has its saved byte
    // boundary. Read it only when the native store identifies this session.
    const original = file === pending.transcript;
    if (original && (file === state.current || !pending.position || chat !== state.chat || runtime !== state.runtime)) continue;
    // A resumed invocation can supply a different rollout path. As the
    // current transcript it must still identify this invocation's session.
    if (file === state.current && (chat !== state.chat || runtime !== state.runtime)) continue;
    for (const record of userReplyRecords(file, original ? pending.position : undefined, chat, runtime, { interactiveOnly: true })) {
      if (approved(record)) return { approval: record };
    }
  }
  return { mixed };
}

function refusal(output, code, interactive, mixed = false) {
  const detail = output.hookSpecificOutput;
  const permission = detail.hookEventName === "PermissionRequest";
  const instructions = interactive
    ? "Decide whether to proceed in this permission prompt."
    : `Present this block and code to the user and ask them to reply with “Approve vibe override ${code}” as the whole message, with no other text. Retry only the exact tool call after they approve. The reply can be in this session or another local session.`;
  const approval = code
    ? `Override code: ${code}. ${mixed ? "A reply with this approval line did not count, because the message also had other text. " : ""}${instructions}`
    : "The hook could not save its approval state. Restore access to the session state and retry the tool call.";
  const reason = `${permission ? detail.decision.message : detail.permissionDecisionReason}\n${approval}`;
  return {
    ...output,
    hookSpecificOutput: permission
      ? { ...detail, decision: { behavior: "deny", message: reason } }
      : { ...detail, permissionDecision: interactive ? "ask" : "deny", permissionDecisionReason: reason },
  };
}

function permitted(output, allowClaudeTool = false) {
  const detail = output.hookSpecificOutput;
  if (detail.hookEventName === "PermissionRequest") {
    return { ...output, hookSpecificOutput: { ...detail, decision: { behavior: "allow" } } };
  }
  if (allowClaudeTool) {
    return { ...output, hookSpecificOutput: { ...detail, permissionDecision: "allow" } };
  }
  const { permissionDecision: _decision, permissionDecisionReason: _reason, ...remaining } = detail;
  return output.systemMessage || remaining.additionalContext ? { ...output, hookSpecificOutput: remaining } : null;
}

/** Claude PermissionRequest omits tool_use_id. Only PreToolUse can hand off
 * permission for this exact input, once, to its protected-write permission hook. */
function claimPermissionPhase(state, pending, receipt) {
  if (receipt?.via !== "transcript" || !receipt.toolUseId ||
      state.toolUseId && state.toolUseId !== receipt.toolUseId ||
      !state.promptId || state.promptId !== receipt.promptId) return false;
  try {
    writeFileSync(`${receiptFile(state, pending.code)}.permission`, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch { return false; }
}

function sameTranscriptApproval(state, receipt) {
  return receipt?.via === "transcript" && state.toolUseId && receipt.toolUseId === state.toolUseId;
}

/** The receipt makes a challenge immutable and identifies the one successor both guards can create. */
function challenge(state, permissionPhase) {
  let file = state.pendingFile;
  for (;;) {
    const pending = readJson(file);
    if (!CODE.test(pending?.code ?? "")) return { file };
    const receipt = readJson(receiptFile(state, pending.code));
    if (!receipt) return { file, pending };
    if (permissionPhase ? claimPermissionPhase(state, pending, receipt) : sameTranscriptApproval(state, receipt)) {
      return { permitted: true };
    }
    file = path.join(state.stateDir, `${state.request}-${pending.code}.next.json`);
  }
}

/** Apply one shared override policy to a merged PreToolUse refusal or a protected-write PermissionRequest denial. */
export function applyHookOverride(event, output, options = {}) {
  const detail = output?.hookSpecificOutput;
  if (detail?.permissionDecision !== "deny" && detail?.decision?.behavior !== "deny") return output;
  let code = hash(JSON.stringify([event?.tool_name, event?.tool_input, randomBytes(16).toString("hex")])).slice(0, 12);
  try {
    const state = overrideState(event, options);
    if (!state) return refusal(output, null, false);
    const interactive = state.runtime === "claude" && detail.hookEventName === "PreToolUse" &&
      (options.interactive ?? interactiveClaude());
    const active = interactive ? { file: nativePendingFile(state) }
      : challenge(state, detail.hookEventName === "PermissionRequest");
    if (active.permitted) return permitted(output, options.allowClaudeTool);
    if (active.pending) {
      const { pending } = active;
      code = pending.code;
      const { approval, mixed } = verifiedApproval(state, pending);
      if (approval) {
        const written = writeReceipt(state, pending, approval.recordRef, approval.timestamp, "transcript");
        // The protected-write hook and core dispatcher may see the same
        // Claude tool_use_id. Neither success opens a later tool invocation.
        if (written || sameTranscriptApproval(state, readJson(receiptFile(state, code)))) {
          return permitted(output, options.allowClaudeTool);
        }
      }
      return refusal(output, code, false, mixed);
    }
    code = hash(state.request + code).slice(0, 12);
    const created = publishOnce(state, active.file, {
      code, time: state.time, transcript: state.current, position: transcriptPosition(state.current),
      ...(interactive ? { commandHash: state.commandHash, request: state.request, tool: event.tool_name } : {}),
    });
    if (!created) code = readJson(active.file)?.code;
    return CODE.test(code ?? "") ? refusal(output, code, interactive) : refusal(output, null, false);
  } catch {
    // Both issuing a challenge and consuming approval require durable state.
    return refusal(output, null, false);
  }
}

/** A Claude tool which ran after a forced native prompt leaves an approval receipt keyed by its tool call id. */
export function recordNativeOverride(event, options = {}) {
  if (!["PostToolUse", "PostToolUseFailure"].includes(event?.hook_event_name) || typeof event?.tool_use_id !== "string" ||
      options.runtime === "codex" || typeof event.turn_id === "string") return;
  try {
    const state = overrideState(event, options);
    if (!state || state.runtime !== "claude") return;
    const pending = readJson(nativePendingFile(state));
    if (!CODE.test(pending?.code ?? "") || pending.tool !== event.tool_name) return;
    const approved = { ...state, commandHash: pending.commandHash, request: pending.request };
    writeReceipt(approved, pending, { transcriptPath: state.current ?? pending.transcript, recordId: state.toolUseId },
      null, "native-prompt");
  } catch {
    // Audit failures cannot change the result of a tool that already ran.
  }
}
