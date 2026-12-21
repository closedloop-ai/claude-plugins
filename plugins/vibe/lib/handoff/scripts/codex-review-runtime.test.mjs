import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acceptManagedReviewer, codexGraphSetupProblem, followUpManagedReviewer, graphReadConfig, managedReviewClient, observedCodexTurn, readCodexReviewTurn, readCodexTurnItems, reviewReadClient, runManagedReviewer, runManagedReviewTeam } from "./codex-review-runtime.mjs";
import { graphAliases } from "./mcp-tool-names.mjs";
import { beginReviewPass, branchReviewPasses, finishReviewPass } from "./code-review-pass.mjs";
import { copyVibe, PROVIDER_BINDING } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { reviewClientFixture, reviewFixture } from "./codex-reviewer-test-support.mjs";

test("launch and receipt clients use the bundled Codex executable for both daemon discovery and proxy", async t => {
  const codex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
  const socket = "/fixture/managed.sock";
  const resolveCli = t.mock.fn(() => codex);
  const daemon = t.mock.fn(() => ({ socketPath: socket }));
  const core = { managedDaemon: daemon, AppServerClient: class { constructor(options) { this.options = options; } }, initializeClient() {} };
  const launched = await managedReviewClient({ core, resolveCli });
  assert.deepEqual(daemon.mock.calls[0].arguments, [{ runtime: "codex", codex }]);
  assert.deepEqual(launched.options, { runtime: "codex", transport: "proxy", socket, codex });

  const discover = t.mock.fn(() => socket);
  const connect = t.mock.fn(() => ({}));
  reviewReadClient({ discover, connect, resolveCli });
  assert.deepEqual(discover.mock.calls[0].arguments, [codex]);
  assert.deepEqual(connect.mock.calls[0].arguments, [socket, codex]);
  assert.deepEqual(resolveCli.mock.calls.map(call => call.arguments), [["codex"], ["codex"]]);
  assert.throws(() => reviewReadClient({ resolveCli: () => null }), /Codex executable/);
});

test("managed Codex reviewer calls come only from its completed App Server turn items", async () => {
  const thread = { id: "thread-1", turns: [{ id: "turn-1", status: "completed", items: [
    { type: "mcpToolCall", server: "custom_graph", tool: "sync-status", status: "completed" },
    { type: "mcpToolCall", server: "custom_graph", tool: "claimed-only", status: "failed" },
    { type: "agentMessage", text: "I called another tool" },
  ] }] };
  assert.deepEqual(observedCodexTurn(thread, "thread-1", "turn-1"), {
    sessionId: "thread-1", turnId: "turn-1", status: "completed", toolCalls: ["mcp__custom_graph__sync-status"],
    failedToolCalls: [{ name: "mcp__custom_graph__claimed-only", error: "tool call failed" }],
  });
  const calls = [];
  let turnPages = 0;
  const client = { request: async (method, args) => {
    calls.push([method, args]);
    if (method === "thread/read") return { thread: { id: "thread-1" } };
    if (method === "thread/turns/list" && turnPages++ === 0) return { data: [{ id: "other", status: "completed" }], nextCursor: "turn-next" };
    if (method === "thread/turns/list") return { data: [{ id: "turn-1", status: "completed", itemsView: "notLoaded" }] };
    if (method === "thread/items/list" && !args.cursor) return { data: [{ item: thread.turns[0].items[0] }], nextCursor: "next" };
    if (method === "thread/items/list") return { data: thread.turns[0].items.slice(1).map(item => ({ item })) };
    throw new Error(method);
  } };
  const raw = await readCodexTurnItems("thread-1", "turn-1", client);
  assert.deepEqual(raw.items, thread.turns[0].items);
  const loadedTurn = { ...raw.turn, items: raw.items };
  delete loadedTurn.itemsView;
  assert.deepEqual(observedCodexTurn({ ...raw.thread, turns: [loadedTurn] }, "thread-1", "turn-1"),
    observedCodexTurn(thread, "thread-1", "turn-1"));
  assert.equal(calls.some(([method, args]) => method === "thread/read" && args.includeTurns === true), false);
  assert.equal(calls.filter(([method]) => method === "thread/turns/list").length, 2, "turn pages are read until the exact turn");
  assert.equal(calls.filter(([method]) => method === "thread/items/list").length, 2, "all item pages are read");
  assert.throws(() => observedCodexTurn(thread, "other", "turn-1"), /another native reviewer thread/);
  assert.throws(() => observedCodexTurn({ ...thread, turns: [{ ...thread.turns[0], status: "inProgress" }] }, "thread-1", "turn-1"), /no loaded completed/);
  assert.throws(() => observedCodexTurn({ ...thread, turns: [{ ...thread.turns[0], items: [], itemsView: "notLoaded" }] }, "thread-1", "turn-1"), /no loaded completed/);
});

test("a managed Codex reviewer names a graph approval refusal and the suggested route", () => {
  const runtime = observedCodexTurn({ id: "thread-1", turns: [{ id: "turn-1", status: "completed", items: [
    { type: "mcpToolCall", server: "closedloop-graph", tool: "code_symbols", status: "failed",
      error: { message: "MCP tool call requires approval, but approval policy is never" } },
  ] }] }, "thread-1", "turn-1");
  assert.match(codexGraphSetupProblem(runtime, ["mcp__closedloop_graph__code_symbols"]), /Approve graph reads for any follow-up checks/);
  assert.equal(codexGraphSetupProblem(runtime, ["mcp__other__code_symbols"]), null);
});

test("reviewer approvals are scoped to discovered reads of the bound graph", async () => {
  const capability = (operation, overrides = {}) => ({
    name: `mcp__team_graph__${operation}`, service: "graph", access: "read", operation, ...overrides,
  });
  const reads = [capability("code_importers"), capability("get_routing_protocol"), capability("code_symbols"),
    capability("write_file"), capability("code_callers", { access: "write" }),
    capability("ticket_detail", { service: "tracker" })];
  const client = { async request(method, params) {
    assert.equal(method, "mcpServerStatus/list");
    if (!params.cursor) return { data: [{ name: "other-graph", tools: { code_importers: {} } }], nextCursor: "next" };
    assert.equal(params.cursor, "next");
    return { data: [{ name: "team-graph", tools: { code_importers: {}, "get-routing-protocol": {},
      code_symbols: { annotations: { readOnlyHint: false } }, code_callers: {}, ticket_detail: {}, write_file: {} } }] };
  } };
  assert.deepEqual(await graphReadConfig(client, reads, PROVIDER_BINDING), {
    "mcp_servers.team-graph.tools.code_importers.approval_mode": "approve",
    "mcp_servers.team-graph.tools.get-routing-protocol.approval_mode": "approve",
  });
  assert.equal(await graphReadConfig(null, reads, null), undefined);
});

test("managed reviewer thread/start and thread/resume receive the discovered graph approval", async t => {
  const provider = { ...PROVIDER_BINDING, capabilities: ["graph"] };
  const { input, client, calls } = reviewFixture(t, { provider });
  const original = await runManagedReviewer(input, async () => client);
  const assertReadApproval = (params) => {
    assert.equal(params.sandbox, "read-only");
    assert.equal(params.approvalPolicy, "never");
    assert.deepEqual(params.config, { "mcp_servers.test-graph.tools.code_symbols.approval_mode": "approve" });
  };
  assertReadApproval(calls.find(([method]) => method === "thread/start")[1]);

  const approval = "Go ahead.";
  let notify;
  const followClient = { ...client, onNotification(handler) { notify = handler; return () => {}; },
    async request(method, params) {
      if (method === "thread/resume") {
        assert.equal(params.threadId, original.threadId);
        assertReadApproval(params);
        return client.request("thread/read", params);
      }
      if (method !== "turn/start") return client.request(method, params);
      const turn = { id: "follow-up", status: "completed" };
      notify("item/completed", { threadId: original.threadId, turnId: turn.id,
        item: { type: "agentMessage", phase: "final_answer", text: "Same evidence reviewed." } });
      notify("turn/completed", { threadId: original.threadId, turn });
      return { turn };
    } };
  const follow = await followUpManagedReviewer({ ...input, threadId: original.threadId, approval,
    admissionDependencies: { verifyReply: () => ({ chat: "operator", text: approval, timestamp: new Date().toISOString() }) } },
  async () => followClient);
  assert.equal(follow.answer, "Same evidence reviewed.");
});

test("a reviewer with approval set to never can call its recorded read from the qualified catalog", async t => {
  const provider = { ...PROVIDER_BINDING, capabilities: ["graph"] };
  const { input, client, items, runtimeRead } = reviewFixture(t, { provider });
  const clientWithApprovals = { ...client, async request(method, params) {
    if (method === "mcpServerStatus/list") return { data: [{ name: "test-graph", tools: {
      mcp__test_graph__code_symbols: { name: "code_symbols", annotations: { readOnlyHint: true } },
      mcp__test_graph__code_importers: { name: "code_importers", annotations: { readOnlyHint: true } },
    } }] };
    if (method === "thread/start") {
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.sandbox, "read-only");
      const policy = params.config ?? {};
      assert.equal(policy["mcp_servers.test-graph.tools.code_importers.approval_mode"], undefined);
      if (policy["mcp_servers.test-graph.tools.code_symbols.approval_mode"] !== "approve") {
        items[0] = { ...items[0], status: "failed", error: "MCP tool call requires approval" };
      }
    }
    return client.request(method, params);
  } };
  const { threadId } = await runManagedReviewer(input, async () => clientWithApprovals);
  const observed = await runtimeRead(threadId, "turn-1");
  assert.deepEqual(observed.toolCalls, ["mcp__test_graph__code_symbols"]);
  assert.deepEqual(observed.failedToolCalls, []);
});

test("the team reports unavailable graph approval before dispatching any reviewer", async t => {
  const provider = { ...PROVIDER_BINDING, capabilities: ["graph"] };
  const { input } = reviewFixture(t, { provider });
  const output = t.mock.method(console, "warn", () => {});
  let catalogClosed = false;
  const team = await runManagedReviewTeam({ ...input, base: "HEAD" }, {
    openGraphClient: async () => ({
      async request() { return { data: [{ name: "test-graph", tools: {} }] }; },
      close() { catalogClosed = true; },
    }),
    async run(member) {
      assert.equal(catalogClosed, true);
      assert.match(output.mock.calls.map(call => call.arguments[0]).join("\n"), /Could not approve reviewer graph read mcp__test_graph__code_symbols/);
      return { report: member.helper };
    },
    async accept(member) { return { receipt: member.report }; },
  });
  assert.ok(team.members.length);
  assert.ok(team.members.every(member => member.receipt));
});

test("the managed review prints uncommitted changes as an advisory and reaches the reviewer", async t => {
  const { input } = reviewFixture(t);
  writeFileSync(path.join(input.worktree, "dirty.txt"), "pending source\n");
  const warning = t.mock.method(console, "warn", () => {});
  const reachedLauncher = new Error("reached the reviewer client");
  await assert.rejects(runManagedReviewer(input, async () => { throw reachedLauncher; }), reachedLauncher);
  assert.ok(warning.mock.calls.some(call => call.arguments[0] === "Warning: The review candidate includes uncommitted changes"));
});

test("native reviewer receipt refuses absent items after a completed summary", async () => {
  const summary = { id: "turn-1", status: "completed", itemsView: "notLoaded" };
  const thread = { id: "thread-1", turns: [summary] };
  assert.throws(() => observedCodexTurn(thread, "thread-1", "turn-1"), /no loaded completed/);
  assert.throws(() => observedCodexTurn({ ...thread, turns: [{ ...summary, items: [{ type: "agentMessage" }] }] }, "thread-1", "turn-1"), /no loaded completed/);
  const client = { request: async (method) => {
    if (method === "thread/read") return { thread: { id: "thread-1" } };
    if (method === "thread/turns/list") return { data: [summary] };
    if (method === "thread/items/list") return { data: [] };
    throw new Error(method);
  } };
  await assert.rejects(readCodexReviewTurn("thread-1", "turn-1", client), /no loaded completed/);
});

test("native MCP server separators match recorded aliases without trusting command text", () => {
  const observed = observedCodexTurn({ id: "thread-1", turns: [{ id: "turn-1", status: "completed", items: [
    { type: "mcpToolCall", server: "closedloop-graph", tool: "code_symbols", status: "completed" },
    { type: "mcpToolCall", server: "closedloop_graph", tool: "code_importers", status: "completed" },
    { type: "mcpToolCall", server: "closedloop-other", tool: "code_symbols", status: "completed" },
    { type: "mcpToolCall", server: "closedloop-graph", tool: "code_callers", status: "failed" },
    { type: "mcpToolCall", server: "closedloop-graph", tool: "code_symbols_extra", status: "completed" },
    { type: "commandExecution", status: "completed", command: "tools.mcp__closedloop_graph__code_callers({})" },
    { type: "agentMessage", text: "I used mcp__closedloop_graph__code_callers" },
  ] }] }, "thread-1", "turn-1");
  const aliases = graphAliases([
    { name: "mcp__closedloop_graph__code_symbols", service: "graph", operation: "code_symbols", access: "read" },
    { name: "mcp__closedloop_graph__code_importers", service: "graph", operation: "code_importers", access: "read" },
    { name: "mcp__closedloop_graph__code_callers", service: "graph", operation: "code_callers", access: "read" },
  ]);

  assert.deepEqual(observed.toolCalls.filter(name => aliases.includes(name)), [
    "mcp__closedloop_graph__code_symbols",
    "mcp__closedloop_graph__code_importers",
  ]);
  assert.ok(!observed.toolCalls.includes("mcp__closedloop_graph__code_callers"), "failed calls and command text do not count");
  assert.ok(observed.toolCalls.includes("mcp__closedloop_other__code_symbols"), "a different server remains distinct");
  assert.ok(observed.toolCalls.includes("mcp__closedloop_graph__code_symbols_extra"), "a different operation remains distinct");
  assert.deepEqual(observed.failedToolCalls, [{ name: "mcp__closedloop_graph__code_callers", error: "tool call failed" }]);
});

test("the first database reviewer reaches the launcher without recorded publication evidence", async t => {
  const { input } = reviewFixture(t, { role: "vibe-database-reviewer" });
  const warning = t.mock.method(console, "warn", () => {});
  const reachedLauncher = new Error("reached the reviewer client");
  await assert.rejects(runManagedReviewer(input, async () => { throw reachedLauncher; }), reachedLauncher);
  assert.match(warning.mock.calls.map(call => call.arguments[0]).join("\n"), /database publication evidence is missing or unclear/i);
  assert.equal(branchReviewPasses(input.worktree).length, 1);
});

test("a source definition missing from the installed provider stops the whole team before launch", async t => {
  const installedProvider = new URL("../../../../vibe-closedloop/provider/", import.meta.url);
  const { input, calls } = reviewFixture(t, { provider: {
    ...PROVIDER_BINDING, root: fileURLToPath(installedProvider), capabilities: ["graph"],
  } });
  const builtLauncher = fileURLToPath(new URL("../skills/vibe/scripts/dist/codex-reviewer.mjs", installedProvider));
  const unexpectedLaunch = t.mock.fn(async () => { throw new Error("reviewer must not start"); });
  const options = { openGraphClient: unexpectedLaunch, run: unexpectedLaunch };
  const shipped = await runManagedReviewTeam({ ...input, base: "HEAD" }, options);
  assert.equal(shipped.status, "incomplete");
  assert.ok(shipped.members.every(member => member.status === "not-run" &&
    member.error.includes("source checkout") && member.error.includes(builtLauncher)));
  assert.ok(existsSync(builtLauncher));

  const genericRoot = copyVibe(path.join(input.orchDir, "generic-install"));
  const dist = "skills/vibe/scripts/dist";
  cpSync(new URL(`../../../${dist}/`, import.meta.url), path.join(genericRoot, dist), { recursive: true });
  const modelPolicy = "evals/codex/model-policy.json";
  mkdirSync(path.dirname(path.join(genericRoot, modelPolicy)), { recursive: true });
  cpSync(new URL(`../../../${modelPolicy}`, import.meta.url), path.join(genericRoot, modelPolicy));
  const generic = await import(pathToFileURL(path.join(genericRoot, "lib/handoff/scripts/codex-review-runtime.mjs")).href);
  const genericTeam = await generic.runManagedReviewTeam({ ...input, base: "HEAD" }, options);
  assert.ok(genericTeam.members.every(member => member.status === "not-run" &&
    member.error.includes("built release") && member.error.includes(`use the bound release's reviewer launcher at ${builtLauncher}`)));

  // Give three roles enough provider text, leaving just one missing placement.
  const { references } = JSON.parse(readFileSync(path.join(PROVIDER_BINDING.root, "provider.json"), "utf8"));
  const sourceProvider = path.join(input.orchDir, "fixture-release", "provider");
  cpSync(PROVIDER_BINDING.root, sourceProvider, { recursive: true });
  const contractFile = path.join(sourceProvider, "provider.json");
  const contract = JSON.parse(readFileSync(contractFile, "utf8"));
  const placed = Object.fromEntries(["adversarial-reviewer", "guardrails-reviewer", "storybook-decomposer"]
    .map(role => [`agents/vibe-${role}.md`, `agents/vibe-${role}.md`]));
  writeFileSync(contractFile, JSON.stringify({ ...contract, references, placed }));
  const sessionFile = path.join(input.worktree, ".git", "vibe-session.json");
  const session = JSON.parse(readFileSync(sessionFile, "utf8"));
  writeFileSync(sessionFile, JSON.stringify({ ...session, provider: { ...session.provider, root: sourceProvider } }));

  const team = await runManagedReviewTeam({ ...input, base: "HEAD" }, options);
  assert.equal(team.status, "incomplete");
  const failed = team.members.find(member => member.role === "vibe-verify-worker");
  assert.match(failed.error, /definition from a source checkout requires agents\/vibe-verify-worker\.md/);
  assert.ok(failed.error.includes(path.join(path.dirname(sourceProvider), "skills/vibe/scripts/dist/codex-reviewer.mjs")));
  assert.ok(team.members.every(member => member.status === "not-run"));
  assert.equal(unexpectedLaunch.mock.callCount(), 0);
  assert.equal(branchReviewPasses(input.worktree).find(pass => pass.file === team.pass)?.status, "incomplete");

  writeFileSync(sessionFile, JSON.stringify(session));
  const installed = await import("../../../../vibe-closedloop/lib/handoff/scripts/codex-review-runtime.mjs");
  const built = reviewClientFixture(input.worktree);
  const launched = await installed.runManagedReviewer({ ...input, pass: team.pass }, async () => built.client);
  assert.equal(launched.threadId, "thread-1");
  assert.ok(built.calls.some(([method]) => method === "turn/start"));
  assert.deepEqual(calls, []);
});

test("a role relaunched in its pass after a pre-turn failure keeps accepted review evidence", async t => {
  const { input } = reviewFixture(t);
  const pass = beginReviewPass({ worktree: input.worktree, base: "HEAD", team: true });
  const prior = reviewClientFixture(input.worktree, { threadId: "cedar-first" });
  const priorDirectory = mkdtempSync(path.join(input.orchDir, "codex-review-"));
  const refused = { ...prior.client, async request(method, params) {
    if (method === "turn/start") throw new Error("fixture turn did not start");
    return prior.client.request(method, params);
  } };
  await assert.rejects(runManagedReviewer({ ...input, pass: pass.file }, async () => refused, { directory: priorDirectory }),
    /fixture turn did not start/);
  const priorReceipt = path.join(priorDirectory, "receipt.json");
  writeFileSync(priorReceipt, "{}\n");

  finishReviewPass(pass, []);
  const newer = beginReviewPass({ worktree: input.worktree, base: "HEAD", team: true });
  assert.notEqual(newer.file, pass.file);

  const retry = { ...input, helper: "cedar-retry", pass: pass.file };
  const next = reviewClientFixture(input.worktree, { threadId: "cedar-second" });
  const review = await runManagedReviewer(retry, async () => next.client);
  const { receipt } = await acceptManagedReviewer({ ...retry, report: review.report },
    (threadId, turnId) => readCodexReviewTurn(threadId, turnId, next.client));
  const accepted = JSON.parse(readFileSync(receipt, "utf8"));
  assert.equal(accepted.reviewPass, pass.file);
  assert.equal(accepted.workerId, "cedar-second");
  assert.deepEqual(accepted.graphCalls, ["mcp__test_graph__code_symbols"]);
  assert.equal(readFileSync(priorReceipt, "utf8"), "{}\n");
});

test("an entirely incomplete team keeps its record and the next attempt keeps its pass number", async t => {
  const { input } = reviewFixture(t);
  const base = execFileSync("git", ["-C", input.worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(input.capabilities, "[]\n");
  const request = { ...input, base };
  const first = await runManagedReviewTeam(request, {
    async run() { throw new Error("review did not finish"); },
  });
  assert.equal(first.number, 1);
  assert.ok(first.members.every(member => member.error === "review did not finish"));
  assert.equal(branchReviewPasses(input.worktree)[0].status, "incomplete");

  const second = await runManagedReviewTeam(request, {
    async run(member) {
      if (member.role === "vibe-guardrails-reviewer") return { report: "report.json" };
      throw new Error("review did not finish");
    },
    async accept() { throw new Error("receipt capture needs a retry"); },
  });
  assert.equal(second.number, 1);
  assert.notEqual(second.pass, first.pass);
  assert.deepEqual(branchReviewPasses(input.worktree).map(pass => [pass.number, pass.status, pass.completedRoles]), [
    [1, "incomplete", []],
    [1, "incomplete", ["vibe-guardrails-reviewer"]],
  ]);
  const complete = await runManagedReviewTeam(request, {
    async run() { return { report: "report.json" }; },
    async accept() { return { receipt: "receipt.json" }; },
  });
  assert.equal(complete.number, 1);
  assert.equal(complete.status, "completed");
  await assert.rejects(runManagedReviewTeam(request), /approve code review pass 2/);
});

test("a database change includes the specialist in the first team pass when publication evidence is missing", async t => {
  const { input } = reviewFixture(t);
  const { worktree } = input;
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
    ...args], { encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, "query.sql"), "SELECT 1;\n");
  git("add", "query.sql");
  git("commit", "-qm", "Database change");
  writeFileSync(path.join(worktree, "query.sql"), "SELECT 2;\n");
  const warning = t.mock.method(console, "warn", () => {});
  const dispatched = [];
  const team = await runManagedReviewTeam({ ...input, base }, {
    async run(member) { dispatched.push(member); return { report: "report" }; },
    async accept(member) { return { receipt: member.role + ".json" }; },
  });
  assert.ok(team.pass);
  assert.equal(dispatched.filter(member => member.role === "vibe-database-reviewer" && member.pass === team.pass).length, 1);
  assert.equal(branchReviewPasses(worktree)[0].databaseEvidence, null);
  const messages = warning.mock.calls.map(call => call.arguments[0]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^Warning: Database publication evidence is missing or unclear: /);
  assert.match(messages[0], /workload manifest and cost evidence.*vibe-database-evidence/);
  assert.match(messages[0], /review candidate includes uncommitted changes/i);
  assert.doesNotMatch(messages[0], /[\r\n]/);
});
