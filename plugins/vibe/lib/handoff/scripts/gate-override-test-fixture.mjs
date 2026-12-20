import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";


/** Write a session gate exception and its native operator message into a fixture home. */
export function fixtureGateOverride(t, worktree, check, reason, { ticket = "#12", home, prefix } = {}) {
  const fixture = home ? null : makeHome("gate-operator-");
  if (fixture) t.after(fixture.cleanup);
  home ??= fixture.home;
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  const quote = (prefix ?? `Approve ${ticket} ${check} ${head}:`) + " " + reason;
  const id = "9ea74436-b167-4cb4-967c-1620f2a7b003";
  const file = path.join(git("rev-parse", "--absolute-git-dir"), "vibe-session.json");
  let record;
  try { record = JSON.parse(readFileSync(file, "utf8")); } catch { record = {}; }
  writeFileSync(file, JSON.stringify({ ...record, ticket, codexSessions: { orchestrators: [{ id }] },
    gateOverrides: [{ head, check, ticket, quote }] }));
  const sessions = path.join(home, ".codex", "sessions");
  mkdirSync(sessions, { recursive: true });
  const transcript = path.join(sessions, `rollout-fixture-${id}.jsonl`);
  writeFileSync(transcript, [
    { type: "session_meta", payload: { id, source: "cli" } },
    { type: "event_msg", timestamp: new Date(Date.now() + 1000).toISOString(), payload: { type: "user_message", message: quote } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  return { home, quote, file, transcript };
}
