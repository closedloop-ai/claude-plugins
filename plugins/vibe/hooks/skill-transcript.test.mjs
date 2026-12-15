import assert from "node:assert/strict";
import test from "node:test";
import { claudeLoadedSkills, latestSkill, loadsSkill } from "./skill-transcript.mjs";

const transcript = (...rows) => rows.map(row => JSON.stringify(row)).join("\n");
const base = (dir) => ({ type: "user", isMeta: true, message: { content: `Base directory for this skill: ${dir}\n` } });
const skill = (id, name = "Skill") => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { skill: id } }] } });
const codex = (id, provenance = "skill") => ({ type: "response_item", payload: { type: "message", role: "user",
  content: [{ type: "input_text", text: `<skill><name>${id}</name></skill>` }],
  internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: provenance } }] },
} });

test("a skill load counts under either vibe name: its cache folder, Skill call or Codex skill block", () => {
  for (const name of ["vibe", "vibe-generic"]) {
    const cache = `/home/x/.claude/plugins/cache/closedloop-ai/${name}/1.1.88/skills`;
    assert.equal(loadsSkill(transcript(base(`${cache}/handoff`)), "vibe-plugin"), true, name);
    assert.equal(loadsSkill(transcript(skill(`${name}:handoff`)), "vibe-plugin"), true, name);
    assert.equal(loadsSkill(transcript(codex(`${name}:pr-takeover`)), "vibe-plugin"), true, name);
    assert.equal(loadsSkill(transcript(skill(`${name}:vibe`)), "vibe"), true, name);
    assert.equal(loadsSkill(transcript(codex(`${name}:fleet-orchestrator`)), "fleet-orchestrator"), true, name);
    assert.equal(latestSkill(transcript(base(`${cache}/vibe`), skill(`${name}:fleet-orchestrator`)), ["vibe", "fleet-orchestrator"]), "fleet-orchestrator", name);
  }
  assert.equal(loadsSkill(transcript(base("/repo/plugins/vibe/skills/handoff")), "vibe-plugin"), true);
});

test("quoted markers, sidechains and other tools do not activate a skill", () => {
  const quoted = transcript(
    { ...base("/repo/plugins/vibe/skills/fleet-orchestrator"), isMeta: false },
    skill("vibe:fleet-orchestrator", "Bash"),
    { ...skill("vibe:fleet-orchestrator"), isSidechain: true },
    { type: "user", message: { content: 'Read plugins/vibe/skills/vibe/SKILL.md, "skill": "vibe:vibe"' } },
    codex("vibe:fleet-orchestrator", "user"),
    base("/home/x/.claude/plugins/cache/closedloop-ai/vibe-core/1.0.10/skills/handoff"),
    skill("vibe-core:handoff"), codex("other:vibe"),
  );
  assert.equal(latestSkill(quoted, ["vibe-plugin", "vibe", "fleet-orchestrator"]), null);
});

test("conversation scope accepts standalone legacy Claude base records", () => {
  const text = "Base directory for this skill: /plugins/vibe/skills/fleet-orchestrator";
  const flat = { type: "user", message: text };
  const nested = { type: "user", message: { role: "user", content: text } };
  for (const row of [flat, nested]) {
    assert.equal(loadsSkill(transcript(row), "fleet-orchestrator"), true);
    assert.deepEqual(claudeLoadedSkills(row), [], "the context guard still needs explicit metadata");
  }
  for (const row of [
    { ...flat, message: `${text}\nquoted in another message` },
    { ...nested, isMeta: false },
    { ...nested, isSidechain: true },
    { ...nested, toolUseResult: {} },
    { ...flat, message: text.replace("/plugins/vibe/", "/other/") },
  ]) {
    assert.equal(loadsSkill(transcript(row), "fleet-orchestrator"), false);
  }
});
