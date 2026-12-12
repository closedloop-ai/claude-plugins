import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundleDirectory } from "./test-fixtures.js";

const CHAT_BINDING = join(bundleDirectory, "../../../../lib/fleet-orchestrator/scripts/chat-binding.mjs");

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** A fleet home whose program keeps rulings, with `chat` bound to it as the orchestrator. */
function boundProgram(chat: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "claude-worker-rulings-")));
  homes.push(home);
  mkdirSync(join(home, "programs", "p1"), { recursive: true });
  mkdirSync(join(home, "worktree"));
  writeFileSync(join(home, "current"), "p1\n");
  writeFileSync(join(home, "programs", "p1", "rulings.md"), "- Ruling 2026-11-12 (operator message: chat 10:02): one final review round per PR, no rerun per fix\n");
  const bound = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { bindChat } from ${JSON.stringify(CHAT_BINDING)}; bindChat(${JSON.stringify(chat)}, ${JSON.stringify(home)}, "p1", { HOME: ${JSON.stringify(home)} });`], { encoding: "utf8" });
  expect(bound.status, bound.stderr).toBe(0);
  return home;
}

function launch(home: string, chat: string) {
  const input = { worktree: join(home, "worktree"), agentName: "vibe-adversarial-reviewer", mode: "handoff", requestId: "second-review", input: "Review the fix.", capabilities: [] };
  const result = spawnSync(process.execPath, [join(bundleDirectory, "claude-worker.mjs")], { input: JSON.stringify(input), encoding: "utf8", timeout: 20000,
    env: { ...process.env, HOME: home, CLAUDE_CODE_SESSION_ID: chat, CODEX_THREAD_ID: "" } });
  return { ...result, json: JSON.parse(result.stdout) };
}

describe("claude-worker rulings gate (ISS-15268 AC-2)", () => {
  it("warns, records and continues a bound fleet launch when the program rulings source is missing", () => {
    const home = boundProgram("lead-chat");
    rmSync(join(home, "programs", "p1", "rulings.md"));
    const result = launch(home, "lead-chat");
    expect(result.json.code).not.toMatch(/^RULINGS_/);
    expect(result.stderr).toMatch(/^Warning \[RULINGS_SOURCE_UNAVAILABLE\]: Cannot read the program rulings\.md/m);
    const records = readFileSync(join(home, "programs", "p1", "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(records.map((record) => record.code)).toEqual(["RULINGS_SOURCE_UNAVAILABLE"]);
  });

  it("warns, records and continues a bound fleet launch when the rulings lookup itself fails", () => {
    const home = boundProgram("lead-chat");
    writeFileSync(join(home, "programs", "p1", "rulings-lookups"), "not a directory\n");
    const result = launch(home, "lead-chat");
    expect(result.json.code).not.toMatch(/^RULINGS_/);
    expect(result.stderr).toMatch(/^Warning \[RULINGS_LOOKUP_FAILED\]: The launch rulings lookup failed \(.+\); the worker starts without its admission record/m);
    const records = readFileSync(join(home, "programs", "p1", "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(records.map((record) => record.code)).toEqual(["RULINGS_LOOKUP_FAILED"]);
  });

  it("leaves a chat bound to no fleet program to its other launch checks", () => {
    const home = boundProgram("lead-chat");
    const result = launch(home, "writer-chat");
    expect(result.json.code).not.toMatch(/^RULINGS_/);
  });
});
