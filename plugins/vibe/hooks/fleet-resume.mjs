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
import { markdownTextBlocks } from "../lib/vibe/scripts/markdown-blocks.mjs";
import { isAgentAttribution, readOperatorRuling } from "../skills/handoff/scripts/rulings-check.mjs";
import { vibeScriptPath, vibeSkill } from "../shared/vibe-install.mjs";

const ENTRY_HEADING = /^## /m;
const MAX_ENTRY_CHARS = 3000;
// Claude Code re-attaches only the first 5,000 tokens of each invoked skill after compaction
// (code.claude.com/docs/en/skills, "Skill content lifecycle"); invoking it again appends the full copy
// and gives the plugin-version guard the load evidence it checks (operator ruling, 2026-11-11).
export function reinvokeLine(cwd = process.cwd()) {
  return `First invoke the fleet-orchestrator skill again (the Skill tool with \`${vibeSkill("fleet-orchestrator", cwd)}\` in Claude Code, \`$fleet-orchestrator\` in Codex): after compaction only the first 5,000 tokens of it are left in context.`;
}

const PROGRAM_RULING = /^\s*[-*]\s+Ruling \d{4}-\d{2}-\d{2} \(((?:operator message|AskUserQuestion|ticket)(?:: [^)]*)?)\):\s+(.+)$/i;
const SKILL_NAME = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const QUALIFIED_SKILL = String.raw`${SKILL_NAME}(?::${SKILL_NAME})?`;
const SKILL_ACTION = String.raw`(?<action>(?<![\w:/-])(?:(?<prohibition>do\s+not|don['’]t|never)(?:\s*(?:,[^,]*,|\([^()]*\)))?\s+(?:ever\s+|under any circumstances\s+)?)?(?:invoke|load|use|run)(?![\w:/-]))`;
const SKILL_REFERENCE = String.raw`(?:^|[^\w/])(?:\$(?<dollar>${SKILL_NAME})|/(?<slash>${SKILL_NAME}:${SKILL_NAME})|\x60(?<code>${QUALIFIED_SKILL})\x60\s+skill\b)(?![\w:-])`;
const SKILL_EXCLUSION = /\b(?:not|except|excluding|rather than|instead of)\b(?:\s+the\b)?[\s*_'"`(]*$/i;
const SKILL_TOKENS = new RegExp(String.raw`${SKILL_ACTION}|${SKILL_REFERENCE}`, "gi");
const PLAIN_SKILL = new RegExp(String.raw`^\s+(?:the\s+)?(${QUALIFIED_SKILL})\s+skill\b`, "i");
const readRulings = (file) => existsSync(file) ? readFileSync(file, "utf8") : "";

/** Discover positive skill directions in mention order. Negation is local to its action or a continued prohibition. */
function* rulingSkills(ruling) {
  for (const clause of ruling.split(/[.!?;]\s+/)) {
    let prohibited = false;
    let tokenEnd = 0;
    for (const match of clause.matchAll(SKILL_TOKENS)) {
      if (match.index < tokenEnd) continue;
      const { action, prohibition, dollar, slash, code } = match.groups;
      const connector = clause.slice(tokenEnd, match.index);
      const excluded = SKILL_EXCLUSION.test(connector);
      tokenEnd = match.index + match[0].length;
      if (action) {
        prohibited = Boolean(prohibition) || excluded || (prohibited && /\b(?:or|nor)\s*$/i.test(connector));
        const name = PLAIN_SKILL.exec(clause.slice(tokenEnd));
        if (!name) continue;
        tokenEnd += name[0].length;
        if (!prohibited) yield name[1].toLowerCase();
      } else {
        // An exclusion applies to the rest of its list, until a new directive or sentence.
        prohibited ||= excluded;
        const name = dollar ?? slash ?? code;
        if (!prohibited && name === name.toLowerCase()) yield name;
      }
    }
  }
}

/** Restore explicit skill names from the standing and program rulings after compaction. */
function ruledSkillLines(home, programDir) {
  const skills = new Map();
  for (const file of [path.join(home, "standing-rulings.md"), path.join(programDir, "rulings.md")]) {
    const source = readRulings(file);
    const lines = source.split(/\r\n|\n|\r/);
    for (const block of markdownTextBlocks(source, { preserveCode: true })) {
      const raw = lines[block.line];
      const [, attribution] = PROGRAM_RULING.exec(raw) ?? [];
      const [, , visible] = PROGRAM_RULING.exec(`- ${block.text.split("\n", 1)[0]}`) ?? [];
      if (!attribution || isAgentAttribution(attribution) || !visible) continue;
      // Use the authored line to decode an exchange, but use Markdown blocks to exclude commented instructions.
      const ruling = visible.startsWith("Answer: ")
        ? markdownTextBlocks(readOperatorRuling(raw).ruling?.quote ?? "", { preserveCode: true })
          .map(item => item.text).join("\n")
        : visible;
      for (const specified of rulingSkills(ruling)) {
        const name = specified.split(":").at(-1);
        if (name !== "fleet-orchestrator" && (!skills.has(name) || specified.includes(":"))) skills.set(name, specified);
      }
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
      `Your context was just compacted, and the summary may be wrong or incomplete. Then run \`node "${vibeScriptPath(FLEET_HOME_SCRIPT)}" resume\` and read each READ file in order; it printed:`,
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
