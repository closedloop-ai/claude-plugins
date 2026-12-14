import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { startProgram } from "../lib/fleet-orchestrator/scripts/fleet-home.mjs";
import { runHook } from "./runtime.mjs";

const chat = "00000000-0000-4000-8000-000000000158";
const question = "Should we ship Friday or Monday?";

test("ISS-15800 Stop enforces the current program's desk and same-turn send", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-question-desk-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previousHome; });
  const env = { ...process.env, HOME: home, CODEX_THREAD_ID: chat };
  const { dir } = startProgram(home, "desk-test", "fleet", { env, chat });
  const file = path.join(dir, "transcript.jsonl");
  const stop = (last_assistant_message, core = { runtime: "claude" }) =>
    runHook({ event: "Stop", input: { session_id: chat, transcript_path: file, last_assistant_message }, core });
  const write = rows => writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const user = { sessionId: chat, type: "user", message: { role: "user", content: "Report what is ready." } };
  const send = (to, content) => ({ sessionId: chat, type: "assistant", message: { content: [
    { type: "tool_use", id: "sent", name: "SendMessage", input: { to, message: content } },
  ] } });
  const result = { sessionId: chat, type: "user", message: { content: [{ type: "tool_result", tool_use_id: "sent", content: "sent" }] } };
  write([user]);
  assert.equal(await stop(question), null, "program without a desk");
  const cli = new URL("../lib/fleet-orchestrator/scripts/fleet-home.mjs", import.meta.url);
  const set = spawnSync(process.execPath, [cli.pathname, "questions-desk", "liaison", "--home", home], { env, encoding: "utf8" });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "program.json"), "utf8")).questionsDesk, "liaison");
  const blocked = await stop(`Build complete. ${question}`);
  assert.equal(blocked?.decision, "block");
  assert.match(blocked?.reason, /liaison/);
  assert.ok(blocked?.reason.includes(question));
  assert.equal(await stop('Completed. The label is "Ready?"'), null);
  write([user, send("liaison", question), result, user]);
  assert.equal((await stop(question))?.decision, "block", "the previous turn's send cannot count");
  write([user, send("liaison", "Can we finish testing?"), result]);
  assert.equal((await stop(question))?.decision, "block", "a different question cannot count");
  write([user, send("liaison", question), result]);
  assert.equal(await stop(question), null);
  const item = payload => ({ type: "response_item", payload });
  write([{ type: "event_msg", payload: { type: "task_started", turn_id: "current" } },
    item({ type: "function_call", call_id: "send", name: "mcp__mesh__send_message",
      arguments: JSON.stringify({ recipient: "liaison", message: question }) }),
    item({ type: "function_call_output", call_id: "send", output: "sent" })]);
  assert.equal(await runHook({ event: "Stop", input: { session_id: chat, transcript_path: file,
    last_assistant_message: question, turn_id: "current" }, core: { runtime: "codex" } }), null);
  const { resumeLines } = await import("../lib/fleet-orchestrator/scripts/fleet-home.mjs");
  assert.ok(resumeLines(home, { env, chat }).includes("QUESTIONS-DESK liaison"));
});
