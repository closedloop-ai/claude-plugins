// @vibe-test-reads plugins/vibe/skills/**/*.md
// vibe's own skill text for the loaded-release check vibe-core's skill-freshness.mjs enforces
// (moved from vibe-core's skill-freshness.test.mjs: the words it pins are vibe's).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readAssembled } from "../../vibe/scripts/skill-split.mjs";

test("vibe and fleet both record the release loaded by the current conversation", () => {
  const fleet = readAssembled(new URL("../SKILL.md", import.meta.url));
  const vibe = readAssembled(new URL("../../vibe/SKILL.md", import.meta.url));
  assert.match(fleet, /plugin-version\.mjs loaded --runtime codex\|claude/);
  assert.match(vibe, /plugin-version\.mjs loaded --runtime codex/);
  assert.match(vibe, /plugin script the installed release no longer has/);
});

test("fleet briefs require quoted operator authority and remaining-work estimates cite timed runs", () => {
  const fleet = readAssembled(new URL("../SKILL.md", import.meta.url));
  const templates = readFileSync(new URL("../references/templates.md", import.meta.url), "utf8");
  for (const text of [fleet, templates]) {
    assert.match(text, /Privilege and write-mode flags require the operator's own words/);
    assert.match(text, /Label only quoted operator words as operator rulings/);
    assert.match(text, /earlier timed runs/);
    assert.match(text, /unknown/);
    assert.doesNotMatch(text, /time to ready/);
  }
  const report = templates.split("## Remaining work report")[1].split("\n## ")[0];
  assert.match(report, /Estimate:.*Evidence:/);
});

test("a flagged writer's results and requested PR are preserved before stopping", () => {
  const fleet = readAssembled(new URL("../SKILL.md", import.meta.url));
  assert.match(fleet, /Before stopping a writer after a security flag, read its pending check result/);
  assert.match(fleet, /If green, commit the checked work and push in Handover mode before asking the operator/);
  assert.match(fleet, /If the operator approved opening a PR, continue that PR path after the stop/);
  assert.match(fleet, /engineering handoff requires a named engineering blocker/);
});

test("an updated skill reloads in the current conversation", () => {
  const vibe = readAssembled(new URL("../../vibe/SKILL.md", import.meta.url));
  const afterUpdate = vibe.split("Its `sessions` names each vibe session")[1].split("### Setup check")[0];
  assert.match(afterUpdate, /run `\/reload-plugins` in the same Claude Code session/);
  assert.match(afterUpdate, /reload the vibe skill in this conversation/);
  assert.match(afterUpdate, /reopen the same Codex thread/);
  assert.doesNotMatch(afterUpdate, /start a new chat|start a new one|Then stop/);
});

test("fleet hands off once when exact-source readiness evidence is incomplete", () => {
  const fleet = readAssembled(new URL("../SKILL.md", import.meta.url));
  assert.match(fleet, /handoff-gate\.mjs --fleet-dir <program>/);
  assert.match(fleet, /run the handoff skill once for that head and finish only the missing steps/);
});
