// Skill launches record hook scope and the loaded definition for diagnostics.

import path from "node:path";
import { existsSync } from "node:fs";
import { eventCwd } from "./hook-dispatch.mjs";
import { hookRuntime, recordHookSkill } from "./hook-session-scope.mjs";
import { VIBE_NAME_PATTERN, vibeSkillPattern } from "../shared/plugin-roots.mjs";
import { vibeRootOrNull, vibeSkill } from "../shared/vibe-install.mjs";

const STARTS_SKILL = new RegExp(`^\\s*\\/(${vibeSkillPattern("(?:vibe|fleet-orchestrator)")})(?:\\s|$)`);
const CODEX_SKILL_START = new RegExp(`^\\s*\\$(?:${VIBE_NAME_PATTERN}:)?(vibe|fleet-orchestrator)(?:\\s|$)`);
// Any vibe-plugin skill started from a prompt: `/<vibe>:<name>` in Claude Code, `$<name>` or `$<vibe>:<name>` in Codex.
const ANY_SKILL_START = new RegExp(`^\\s*(?:\\/${VIBE_NAME_PATTERN}:|\\$(?:${VIBE_NAME_PATTERN}:)?)([a-z0-9-]+)(?:\\s|$)`);
const CONVERSATION = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Record a Skill tool launch without gating subsequent work. */
export function observeSkillStart(event, home) {
  recordHookSkill(event?.session_id, event?.tool_input?.skill, home, new Date(), hookRuntime(event), eventCwd(event));
  return null;
}

/** Record the skill named at the start of a prompt. */
export function observeSkillPrompt(event, home) {
  if (!CONVERSATION.test(event?.session_id ?? "")) return null;
  const prompt = String(event?.prompt ?? "");
  const codex = CODEX_SKILL_START.exec(prompt)?.[1];
  const skill = (codex ? vibeSkill(codex, eventCwd(event)) : STARTS_SKILL.exec(prompt)?.[1]) ?? shippedSkillStart(prompt, eventCwd(event));
  if (skill) recordHookSkill(event.session_id, skill, home, new Date(), hookRuntime(event), eventCwd(event));
  return null;
}

/** `<vibe>:<name>` for a prompt that starts a skill the installed vibe ships, else null. */
function shippedSkillStart(prompt, cwd) {
  const name = ANY_SKILL_START.exec(prompt)?.[1];
  const root = name ? vibeRootOrNull(cwd) : null;
  return root && existsSync(path.join(root, "skills", name, "SKILL.md")) ? vibeSkill(name, cwd) : null;
}
