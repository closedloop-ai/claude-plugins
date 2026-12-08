import { lstatSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { transcriptLines } from "../../../hooks/skill-transcript.mjs";

const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const CODEX_ROLLOUT = new RegExp(`^rollout-.*-(${UUID_PATTERN})\\.jsonl$`, "i");
const CLAUDE_ROLLOUT = new RegExp(`^(${UUID_PATTERN})\\.jsonl$`, "i");

/** Resolve a native session path against the account home, independent of harness environment overrides. */
export function nativeSessionTranscript(file, actor) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(actor?.id ?? "") || !["codex", "claude"].includes(actor.runtime)) return null;
  const home = realpathSync(os.userInfo().homedir);
  const native = actor.runtime === "codex" ? path.join(home, ".codex", "sessions") : path.join(home, ".claude", "projects");
  const source = realpathSync(file);
  const name = path.basename(source);
  const nativeName = actor.runtime === "codex" ? name.startsWith("rollout-") && name.endsWith(`-${actor.id}.jsonl`)
    : name === `${actor.id}.jsonl`;
  return nativeName && source.startsWith(native + path.sep) ? source : null;
}

/** A regular local transcript owned by the current account. */
export function safeTranscript(file, notBefore) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.mtimeMs >= notBefore && (stat.mode & 0o022) === 0 &&
      (!process.getuid || stat.uid === process.getuid());
  } catch { return false; }
}

/** Only visit harness-owned transcript layouts and files modified since the challenge. */
function* localTranscripts(root, matcher, runtime, notBefore, depth) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    if (depth > 0 && entry.isDirectory()) {
      yield* localTranscripts(file, matcher, runtime, notBefore, depth - 1);
    } else if (entry.isFile()) {
      const chat = matcher.exec(entry.name)?.[1];
      if (chat && safeTranscript(file, notBefore)) yield { runtime, chat, file };
    }
  }
}

function* transcriptCandidates({ env, home, notBefore }) {
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const sessions = canonicalPath(path.join(codex, "sessions"));
  const archived = canonicalPath(path.join(codex, "archived_sessions"));
  const projects = canonicalPath(path.join(claude, "projects"));
  if (sessions) yield* localTranscripts(sessions, CODEX_ROLLOUT, "codex", notBefore, 3);
  if (projects) yield* localTranscripts(projects, CLAUDE_ROLLOUT, "claude", notBefore, 1);
  if (archived) yield* localTranscripts(archived, CODEX_ROLLOUT, "codex", notBefore, 0);
}

function codexSessionMatches(file, chat) {
  for (const line of transcriptLines(file)) {
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    return row?.type === "session_meta" && row.payload?.id === chat &&
      (row.payload.source === "cli" || row.payload.source === "vscode");
  }
  return false;
}

function canonicalPath(value) {
  try { return realpathSync(value); } catch { return null; }
}

/** Discover genuine native rollout files, optionally restricted to the bound chat. */
export function* nativeReplyTranscripts({ env = process.env, home = os.homedir(), chat, notBefore }) {
  for (const candidate of transcriptCandidates({ env, home, notBefore })) {
    if (chat !== undefined && candidate.chat !== chat) continue;
    if (candidate.runtime === "codex" && !codexSessionMatches(candidate.file, candidate.chat)) continue;
    yield candidate;
  }
}
