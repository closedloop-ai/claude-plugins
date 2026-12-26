// SessionStart guard for a compaction: an orchestrator whose context was just
// compacted is handed its program's reading list and the newest resume-log
// entry. fleet-orchestrator's state rules already said to re-read the resume
// log after a compaction, and two sessions acted on the harness summary alone
// (2026-10-22, twice; 2026-10-26), carrying the summary's wrong counts and
// dropping state it left out.
//
// Its first line says to invoke the skill again, because compaction keeps only
// the start of it. It fires only when the session's transcript loaded the fleet-orchestrator
// skill and the chat's fleet home (FLEET_HOME, else its bound home, else
// ~/fleet-orchestrator) has a program, so a writer's compaction gets nothing.
// The reading list is the chat's own program (chat-binding.mjs, keyed by the
// event's session_id); a chat with none whose home's current program belongs
// to another chat is told how to bind instead.
//
// Runs from session-start.mjs.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { validChat } from "../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { defaultHome, FLEET_HOME_SCRIPT, resumeLines } from "../lib/fleet-orchestrator/scripts/fleet-home.mjs";
import { loadsSkill, readTranscript } from "./skill-transcript.mjs";
import { readHookSkill } from "./hook-session-scope.mjs";
import { readMigratedRulingSkillIds } from "../lib/fleet-orchestrator/scripts/ruling-skill-ids.mjs";
import { vibeScriptPath, vibeSkill } from "../shared/vibe-install.mjs";

const ENTRY_HEADING = /^## /m;
const MAX_ENTRY_CHARS = 3000;
// Claude Code re-attaches only the first 5,000 tokens of each invoked skill after compaction
// (code.claude.com/docs/en/skills, "Skill content lifecycle"); invoking it again appends the full copy.
export function reinvokeLine(cwd = process.cwd()) {
  return `Reload the fleet-orchestrator skill (the Skill tool with \`${vibeSkill("fleet-orchestrator", cwd)}\` in Claude Code, \`$fleet-orchestrator\` in Codex): after compaction only the first 5,000 tokens of it are left in context.`;
}

/** Restore explicit skill names from the standing and program rulings after compaction. */
function ruledSkillLines(home, programDir) {
  const skills = new Map();
  for (const file of [path.join(home, "standing-rulings.md"), path.join(programDir, "rulings.md")]) {
    if (!existsSync(file)) continue;
    for (const specified of readMigratedRulingSkillIds(file)) {
      const name = specified.split(":").at(-1);
      if (name !== "fleet-orchestrator" && (!skills.has(name) || specified.includes(":"))) skills.set(name, specified);
    }
  }
  return Array.from(skills, ([name, specified]) =>
    `Invoke the program's \`${specified}\` skill again before dispatching work (the Skill tool in Claude Code, \`$${name}\` in Codex).`);
}

/** The SessionStart result after a compaction in an orchestrator session: its reading list as context, or null. */
export function fleetResume(event, env = process.env) {
  if (event?.source !== "compact" || !(loadsSkill(readTranscript(event.transcript_path), "fleet-orchestrator")
    || readHookSkill(event?.session_id, env.HOME) === "fleet-orchestrator")) return null;
  const chat = validChat(event?.session_id);
  const home = defaultHome(env, chat);
  if (!existsSync(path.join(home, "programs"))) return null;
  const lines = resumeLines(home, { env, chat });
  const active = lines.find((line) => line.startsWith("ACTIVE "));
  if (!active) {
    const unbound = lines.find((line) => line.startsWith("UNBOUND"));
    return unbound ? { context: [`Your context was just compacted. ${unbound}`, ...lines.filter((line) => line.startsWith("PROGRAM "))].join("\n") } : null;
  }
  const programDir = active.split(" ").slice(2).join(" ");
  const entry = lastEntry(path.join(programDir, "resume-log.md"));
  return {
    context: [
      reinvokeLine(event.cwd),
      ...ruledSkillLines(home, programDir),
      `The compaction summary may be incomplete or wrong. Combine the skill reload and all READ files in one request where possible. Run \`node "${vibeScriptPath(FLEET_HOME_SCRIPT)}" resume\` to bind the program. Read long append-only files from the end. The reading list:`,
      ...lines,
      ...(entry ? ["", "The newest resume-log entry:", entry] : []),
    ].join("\n"),
  };
}

function lastEntry(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const starts = [...text.matchAll(new RegExp(ENTRY_HEADING.source, "gm"))].map((match) => match.index);
  const entry = (starts.length ? text.slice(starts.at(-1)) : text).trim();
  if (!entry) return null;
  return entry.length > MAX_ENTRY_CHARS ? `${entry.slice(0, MAX_ENTRY_CHARS)}\n(cut; read the file for the rest)` : entry;
}
