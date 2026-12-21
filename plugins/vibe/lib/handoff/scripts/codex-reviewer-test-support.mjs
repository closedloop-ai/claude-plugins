// The deterministic App Server boundary the managed reviewer and QA guide tests share.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCodexReviewTurn } from "./codex-review-runtime.mjs";
import { reviewBrief } from "./review-context-test-support.mjs";

/** A deterministic App Server boundary. All session, helper and receipt code runs unchanged. */
export function reviewFixture(t, { finalBody = JSON.stringify, markerSeparator = "\n", role = "vibe-adversarial-reviewer", directory, provider, helper = "first-pass" } = {}) {
  const orchDir = directory ?? realpathSync(mkdtempSync(path.join(tmpdir(), "managed-review-")));
  if (!directory) t.after(() => rmSync(orchDir, { recursive: true, force: true }));
  const worktree = path.join(orchDir, "worktree-" + helper);
  mkdirSync(worktree);
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  execFileSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "base", "--allow-empty"]);
  if (provider) writeFileSync(path.join(worktree, ".git", "vibe-session.json"),
    JSON.stringify({ provider, flagKeys: { surfaces: [] } }));
  const definitionPath = fileURLToPath(new URL("../../../agents/" + role + ".md", import.meta.url));
  const capabilities = path.join(orchDir, "capabilities.json");
  const brief = path.join(orchDir, "brief.md");
  writeFileSync(brief, reviewBrief(orchDir, "Review the source for regressions."));
  writeFileSync(capabilities, JSON.stringify([{ name: "mcp__test_graph__code_symbols", service: "graph", access: "read", operation: "code_symbols" }]));
  const input = { orchDir, worktree, role, helper, model: "gpt-6.2-astra", capabilities, brief,
    definitionPath };
  const threadId = directory ? "thread-" + helper : "thread-1";
  const { client, calls, items } = reviewClientFixture(worktree, { threadId, finalBody, markerSeparator });
  const runtimeRead = (threadId, turnId) => readCodexReviewTurn(threadId, turnId, client);
  return { input, calls, client, items, runtimeRead, readHelper: () => JSON.parse(readFileSync(path.join(orchDir, "helpers.json"), "utf8"))[input.helper] };
}

/** The same in-memory App Server replies for runtime and spawned CLI tests. */
export function reviewClientFixture(worktree, { threadId = "thread-1", finalBody = JSON.stringify, markerSeparator = "\n" } = {}) {
  const calls = [];
  const turnId = "turn-1";
  const items = [{ type: "mcpToolCall", server: "test-graph", tool: "code_symbols",
    status: "completed" }];
  let notify;
  const client = {
    onNotification(handler) { notify = handler; return () => {}; },
    onConnection() { return () => {}; },
    close() {},
    async request(method, params) {
      calls.push([method, params]);
      switch (method) {
        case "model/list": return { data: [{ model: "gpt-6.2-astra" }] };
        case "thread/list": return { data: [] };
        case "mcpServerStatus/list": return { data: [{ name: "test-graph", tools: { code_symbols: {} } }] };
        case "thread/start":
        case "thread/read": return { thread: { id: threadId, cwd: worktree, turns: [], status: { type: "idle" } } };
        case "turn/start": return { turn: { id: turnId } };
        case "turn/steer": {
          const [prefix, marker] = params.input[0].text.split("Last line: ");
          const fields = prefix ? JSON.parse(prefix.slice("Use these fields: ".length)) : {};
          const result = { ...fields, observedToolCalls: [], findings: [] };
          const final = { type: "agentMessage", phase: "final_answer",
            text: finalBody(result) + markerSeparator + marker };
          items.push(final);
          notify("item/completed", { threadId, turnId, item: final });
          notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
          return { turnId };
        }
        case "thread/turns/list": return { data: [{ id: turnId, status: "completed" }] };
        case "thread/items/list": return { data: items.map(item => ({ item })) };
        default: throw new Error("Unexpected App Server method " + method);
      }
    },
  };
  return { client, calls, items };
}
