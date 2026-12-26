import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { activatedChat, ACTIVATED_SESSION } from "./activation-test-support.mjs";
import { readHookSkill, recordHookSkill } from "./hook-session-scope.mjs";

const hook = fileURLToPath(new URL("./user-prompt-submit.mjs", import.meta.url));

test("only operator text reaches the away and program-change reminders", t => {
  const chat = activatedChat(t);
  recordHookSkill(ACTIVATED_SESSION, "vibe:fleet-orchestrator", chat.home);
  const run = prompt => spawnSync(process.execPath, [hook], {
    input: JSON.stringify(chat.payload({ hook_event_name: "UserPromptSubmit", prompt })),
    encoding: "utf8", env: chat.env, cwd: chat.home,
  }).stdout;
  const words = "stepping away. start from scratch.";
  assert.equal(run(`[SYSTEM NOTIFICATION - NOT USER INPUT]\n${words}`), "");
  const notice = "<task-notification>\nFinished.\n</task-notification>";
  const inline = "<task-notification>Finished.</task-notification>";
  for (const prompt of [`${notice}\n\n${words}\n\n${notice}`, `${inline} ${words} ${inline}`]) {
    assert.match(run(prompt), /record it before acting/);
  }
  for (const [open, close] of [
    ['<cross-session-message from="peer" from-name="Peer" from-mode="agent">', "</cross-session-message>"],
    ["<task-notification>", "</task-notification>"],
    ["<system-reminder>", "</system-reminder>"],
    ['<pasted_content id="paste_1">', '</pasted_content id="paste_1">'],
    ["[SYSTEM NOTIFICATION - NOT USER INPUT]\nBackground task finished.\n\n<task-notification>", "</task-notification>"],
  ]) {
    const block = `${open}\nfirst line\n${close}\n${words}\n${close}`;
    assert.equal(run(block), "", open);
    assert.equal(run(`${open}\n${words}`), "", open);
    for (const prompt of [`${words}\n\n${block}`, `${block}\n\n${words}`]) {
      const result = run(prompt);
      assert.match(result, /operator is stepping away/);
      assert.match(result, /record it before acting/);
    }
  }
});

test("a skill name from a notice never records a launch", t => {
  const chat = activatedChat(t);
  const run = (prompt, session_id = "operator-prompt-skill") => spawnSync(process.execPath, [hook], {
    input: JSON.stringify(chat.payload({ hook_event_name: "UserPromptSubmit", session_id, turn_id: "turn", prompt })),
    encoding: "utf8", env: chat.env, cwd: chat.home,
  });
  const notice = "<system-reminder>\n$vibe\n</system-reminder>";
  assert.equal(run(notice).status, 0);
  assert.equal(readHookSkill("operator-prompt-skill", chat.env.HOME), null);
  assert.equal(run(`${notice}\n\n$vibe`).status, 0);
  assert.equal(readHookSkill("operator-prompt-skill", chat.env.HOME), "vibe");
  assert.equal(run(`$vibe\n\n${notice}`, "operator-prompt-skill-before").status, 0);
  assert.equal(readHookSkill("operator-prompt-skill-before", chat.env.HOME), "vibe");
});
