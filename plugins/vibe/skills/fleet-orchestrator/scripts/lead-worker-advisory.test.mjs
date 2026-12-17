import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { leadWorkerBrief, leadWorkerFindings } from "./lead-worker-advisory.mjs";

const astra = "gpt-6.3-astra";
const sol = "gpt-6.2-sol";
const terra = "gpt-6.1-terra";
const row = (type, payload) => ({ type, payload });
const call = (name, args) => row("response_item", { type: "function_call", name, arguments: JSON.stringify(args) });

test("delegating briefs carry both configured worker IDs and report missing role assignments", () => {
  const config = { codeModel: "fixture-sol", explorerModel: "fixture-explorer", leadModel: astra };
  const output = leadWorkerBrief("Delegates: yes\nCode workers use Sol. Terra explores.", config);
  assert.deepEqual(output.problems, ["code role needs model fixture-sol", "exploration role needs model fixture-explorer"]);
  assert.match(output.brief, /code: fixture-sol; exploration: fixture-explorer; lead only: gpt-6\.3-astra/);
  const correct = "Delegates: yes\nCode: fixture-sol\nExploration: fixture-explorer";
  assert.deepEqual(leadWorkerBrief(correct, config).problems, []);
  assert.deepEqual(leadWorkerBrief("Implement the ticket", config), { brief: "Implement the ticket", problems: [] });
});

test("Codex guidance describes inheritance and explicit model arguments", () => {
  const guide = readFileSync(new URL("../../vibe/references/vibe-harness-codex.md", import.meta.url), "utf8");
  assert.match(guide, /set every spawn's `model` and\s+`reasoning_effort` explicitly/);
  assert.match(guide, /Without `model`, `spawn_agent` runs the parent's model/);
});

test("monitor reports eight inherited children and an explorer edit, with child and lead thread IDs", async (t) => {
  const sessions = mkdtempSync(path.join(tmpdir(), "vibe-lead-rollouts-"));
  t.after(() => rmSync(sessions, { recursive: true, force: true }));
  const lead = "lead-thread";
  function write(id, model, name, ...items) {
    const source = name ? { subagent: { thread_spawn: { parent_thread_id: lead, agent_nickname: name } } } : "exec";
    const records = [row("session_meta", { id, source, base_instructions: "x".repeat(30_000) }), row("turn_context", { model }), ...items];
    writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), records.map(record => JSON.stringify(record)).join("\n") + "\n");
  }
  write(lead, astra);
  for (let i = 0; i < 8; i++) write(`child-${i}`, astra, `sol_${i}`);
  write("correct-code", sol, "sol_build", call("exec_command", { cmd: "pnpm build" }));
  write("correct-exploration", terra, "terra_search", call("exec_command", { cmd: "rg needle source" }));
  write("explorer-edit", terra, "terra_patch", row("response_item", { type: "custom_tool_call", name: "apply_patch" }));
  write("explorer-build", terra, "terra_build", call("exec_command", { cmd: "pnpm --filter example build" }));
  write("explorer-write", terra, "terra_write", call("exec_command", { cmd: "printf demo > test.txt" }));
  const output = await leadWorkerFindings([lead], { sessions, explorerModel: terra });
  assert.equal(output.length, 11);
  for (let i = 0; i < 8; i++) assert.ok(output.includes(`LEAD-WORKER-ADVISORY sol_${i}: lead ${lead}, child child-${i}, model ${astra} inherited the lead's model`));
  assert.ok(output.includes(`LEAD-WORKER-ADVISORY terra_patch: lead ${lead}, child explorer-edit, explorer model ${terra} used apply_patch`));
  assert.ok(output.some(line => line.includes("terra_build")));
  assert.ok(output.some(line => line.includes("terra_write")));
  assert.deepEqual(await leadWorkerFindings(["other-lead"], { sessions }), []);
});
