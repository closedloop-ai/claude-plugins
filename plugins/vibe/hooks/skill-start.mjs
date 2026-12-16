// Skill launches record hook scope and the loaded definition for diagnostics.

import path from "node:path";
import { existsSync } from "node:fs";
import { eventCwd } from "./hook-dispatch.mjs";
import { hookRuntime, recordHookSkill } from "./hook-session-scope.mjs";
import { VIBE_NAME_PATTERN } from "../shared/plugin-roots.mjs";
import { vibeRootOrNull, vibeSkill } from "../shared/vibe-install.mjs";

// Any vibe-plugin skill started from a prompt: `/<vibe>:<name>` in Claude Code, `$<name>` or `$<vibe>:<name>` in Codex.
const PROMPT_SKILL = {
  claude: new RegExp(`^\\s*\\/${VIBE_NAME_PATTERN}:([a-z0-9-]+)(?:\\s|$)`),
  codex: new RegExp(`^\\s*\\$(?:${VIBE_NAME_PATTERN}:)?([a-z0-9-]+)(?:\\s|$)`),
};
const CONVERSATION = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Record a Skill tool launch without gating subsequent work. */
export function observeSkillStart(event, home, runtime = hookRuntime(event)) {
  recordHookSkill(event?.session_id, event?.tool_input?.skill, home, new Date(), runtime, eventCwd(event));
  return null;
}

/** Record the skill named at the start of a prompt. */
export function observeSkillPrompt(event, home, runtime = hookRuntime(event)) {
  if (!CONVERSATION.test(event?.session_id ?? "")) return null;
  const prompt = String(event?.prompt ?? "");
  const cwd = eventCwd(event);
  const name = PROMPT_SKILL[runtime].exec(prompt)?.[1];
  if (!name) return null;
  const root = vibeRootOrNull(cwd);
  if (name === "vibe" || name === "fleet-orchestrator" || (root && existsSync(path.join(root, "skills", name, "SKILL.md")))) {
    recordHookSkill(event.session_id, vibeSkill(name, cwd), home, new Date(), runtime, cwd);
  }
  return null;
}
