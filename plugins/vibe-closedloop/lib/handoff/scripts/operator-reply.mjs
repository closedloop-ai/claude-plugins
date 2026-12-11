import os from "node:os";
import path from "node:path";
import { nativeReplyTranscripts } from "../../vibe/scripts/native-session-transcript.mjs";
import { userReplyRecords } from "../../../hooks/skill-transcript.mjs";
import { readSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { programChats } from "../../fleet-orchestrator/scripts/chat-binding.mjs";

/** Re-read the program lead's native, interactive user reply for an exact operation. */
export function recordedOperatorReply(program, text, notBefore, { home = os.homedir(), worktree, question } = {}) {
  if (!Number.isFinite(notBefore) || !text) return null;
  const session = !program && worktree ? readSessionRecord(worktree) : null;
  const chats = program ? programChats(path.dirname(path.dirname(program)), path.basename(program), { HOME: home })
    : [...(session?.codexSessions?.orchestrators ?? []), ...(session?.claudeSessions?.orchestrators ?? [])].map(item => item.id);
  for (const chat of new Set(chats.filter(Boolean))) {
    for (const { file, runtime } of nativeReplyTranscripts({ home, env: {}, chat, notBefore })) {
      for (const reply of userReplyRecords(file, undefined, chat, runtime, { interactiveOnly: true, question })) {
        if (reply.text === text && Date.parse(reply.timestamp) > notBefore) return { chat, runtime, ...reply };
      }
    }
  }
  return null;
}
