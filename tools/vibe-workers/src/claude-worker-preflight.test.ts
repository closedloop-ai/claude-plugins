import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentRoot } from "./plugin-root.js";
import * as worker from "./claude-worker.js";
import { bundleDirectory, fixture, graph, liveReads, readProof, recordWrite, testsForChanges, updateDocument, withReviewCriteria } from "./test-fixtures.js";

const installedRoot = resolve(bundleDirectory, "../../../..");
/** The name the installed plugin is published under: this source is vibe-generic, its ClosedLoop build vibe. */
const installedName = (JSON.parse(readFileSync(join(installedRoot, ".claude-plugin", "plugin.json"), "utf8")) as { name: string }).name;
const fixtures: ReturnType<typeof fixture>[] = [];
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });
function setup() { const value = fixture(); fixtures.push(value); return value; }
function launch(value: ReturnType<typeof fixture>, input: Record<string, unknown>, env: Record<string, string> = {}, timeout = 15000) {
  const result = spawnSync(process.execPath, [join(bundleDirectory, "claude-worker.mjs")], {
    input: JSON.stringify({ worktree: value.worktree, agentName: "vibe-change-worker", capabilities: graph,
      mode: "request", requestId: "first", ...withReviewCriteria(input, value.base) }),
    encoding: "utf8", env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}`, ...env }, timeout,
  });
  return { status: result.status, json: JSON.parse(result.stdout || "{}") as Record<string, unknown> };
}
function writeState(value: ReturnType<typeof fixture>, action: string, input: Record<string, unknown>) {
  const result = spawnSync(process.execPath, [join(bundleDirectory, "writer-state.mjs"), action], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 15000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
function proofCount(value: ReturnType<typeof fixture>) {
  return existsSync(join(value.metadata, "fake-proof.jsonl")) ? readProof(value.metadata).length : 0;
}
function staleCopy(value: ReturnType<typeof fixture>) {
  const stale = join(value.base, "vibe-old");
  cpSync(value.agentRoot, stale, { recursive: true });
  writeFileSync(join(stale, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version: "0.0.1" }));
  return stale;
}

describe("launcher agent root (operator ruling, 2026-10-15)", () => {
  it("names the request fields and accepted shapes for conflicting input and record capabilities", () => {
    const value = setup();
    expect(launch(value, { input: "new request", continuation: "other request" }).json)
      .toMatchObject({ code: "INVALID_REQUEST", summary: expect.stringMatching(/continuation.*omit input/i) });
    expect(launch(value, { input: "new request", capabilities: [...graph, updateDocument] }).json)
      .toMatchObject({ code: "RECORD_CAPABILITY_UNDECLARED", summary: expect.stringMatching(/capabilities array.*update_document/) });
    expect(launch(value, { agentName: "vibe-setup-worker", input: "record", mode: "record", recordAction: "create",
      exclusiveRecordTurn: true, capabilities: [...graph, recordWrite] }).json)
      .toMatchObject({ code: "RECORD_CAPABILITY_OUTSIDE_ACTION",
        summary: expect.stringMatching(/capabilities array.*create_document_version.*outside action create.*recordAction.*progress/) });
    expect(proofCount(value)).toBe(0);
  });
  it("binds the installed plugin's own definition when the caller omits agentRoot", () => {
    const value = setup();
    const result = launch(value, { agentName: "vibe-guardrails-reviewer", input: "inspect" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    const canonical = readFileSync(join(installedRoot, "agents", "vibe-guardrails-reviewer.md"), "utf8");
    expect(installedName).toBe("vibe-generic");
    const prompt = readProof(value.metadata)[0]?.definition[`${installedName}:vibe-guardrails-reviewer`]?.prompt ?? "";
    expect(prompt.length).toBeGreaterThan(0);
    expect(canonical).toContain(prompt.split("\n\nRuntime binding:")[0]?.trim().slice(0, 200));
  }, 20000);
  it("reads a supplied <root>/agents as the plugin root instead of failing every launch", () => {
    const value = setup();
    const result = launch(value, { agentRoot: join(value.agentRoot, "agents"), agentName: "vibe-guardrails-reviewer",
      input: "inspect" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    expect(readProof(value.metadata)[0]?.definition["vibe:vibe-guardrails-reviewer"]?.prompt)
      .toContain("Canonical fixture prompt for vibe-guardrails-reviewer");
  }, 20000);
  it("refuses another release's plugin root before starting anything", () => {
    const value = setup();
    const result = launch(value, { agentRoot: staleCopy(value), agentName: "vibe-guardrails-reviewer", input: "inspect" });
    expect(result.status).toBe(1);
    expect(result.json.code).toBe("STALE_PLUGIN_ROOT");
    expect(proofCount(value)).toBe(0);
  }, 20000);
  it("keeps a resumed writer on its recorded root when agentRoot is omitted", () => {
    const value = setup();
    expect(launch(value, { agentRoot: value.agentRoot, input: "PLAN_FIRST" }).status).toBe(0);
    const resumed = launch(value, { continuation: "Continue the same request" });
    expect(resumed.status, JSON.stringify(resumed.json)).toBe(0);
    const proof = readProof(value.metadata);
    expect(proof[1]?.args).toContain("--resume");
    expect(proof[1]?.definition["vibe:vibe-change-worker"]?.prompt).toContain("Canonical fixture prompt for vibe-change-worker");
  }, 20000);
  it("restores all persisted graph grants into both Claude CLI allowlists", () => {
    const value = setup();
    const launchTimeout = 2_000;
    const capabilities = [{ ...graph[0]!, name: "mcp__custom-graph__sync-status" },
      { ...testsForChanges, name: "mcp__custom-graph__code_tests_for_changes" }];
    const first = launch(value, { agentRoot: value.agentRoot, input: "PLAN_FIRST", capabilities }, {}, launchTimeout);
    expect(first.status, JSON.stringify(first.json)).toBe(0);
    const restored = launch(value, { continuation: "Continue the stored writer", capabilities },
      { FAKE_CLAUDE_NORMALIZE_MCP: "1" }, launchTimeout);
    expect(restored.status, JSON.stringify(restored.json)).toBe(0);
    const args = readProof(value.metadata)[1]!.args;
    expect(args[args.indexOf("--resume") + 1]).toBe(first.json.sessionId);
    for (const option of ["--tools", "--allowedTools"]) {
      const tools = args[args.indexOf(option) + 1]!.split(",");
      expect(tools).toEqual(expect.arrayContaining(["mcp__custom_graph__sync_status", "mcp__custom-graph__sync-status",
        "mcp__custom_graph__code_tests_for_changes", "mcp__custom-graph__code-tests-for-changes"]));
    }
  });
  it("migrates a recorded writer automatically when its definition was removed by an upgrade", () => {
    const value = setup();
    const first = launch(value, { agentRoot: value.agentRoot, input: "PLAN_FIRST" });
    expect(first.status, JSON.stringify(first.json)).toBe(0);
    rmSync(join(value.agentRoot, "agents", "vibe-change-worker.md"));
    const resumed = launch(value, { continuation: "Continue the same request" });
    expect(resumed.status, JSON.stringify(resumed.json)).toBe(0);
    expect(resumed.json.sessionId).not.toBe(first.json.sessionId);
    expect(resumed.json.writer).toMatchObject({ migrationCount: 1, lastMigration: { reason: "definition-missing" } });
  });
  it("resolves the same way for the Codex writer registration (writer-state)", () => {
    const value = setup();
    const registration = { worktree: value.worktree, runtime: "codex", workerId: "native-installed-root",
      agentName: "vibe-change-worker", capabilities: graph };
    const registered = writeState(value, "register", registration);
    expect(registered.status, registered.stderr).toBe(0);
    const ledger = JSON.parse(readFileSync(join(value.metadata, "vibe-writer.json"), "utf8"));
    expect(ledger.binding.agentRoot).toBe(installedRoot);
    const other = setup();
    const stale = writeState(other, "register", { ...registration, worktree: other.worktree, agentRoot: staleCopy(other) });
    expect(stale.status).toBe(1);
    expect(stale.stderr).toMatch(/omit agentRoot/);
    expect(existsSync(join(other.metadata, "vibe-writer.json"))).toBe(false);
  }, 20000);
  it("never resolves to a root that is not a vibe plugin", () => {
    const value = setup();
    expect(() => resolveAgentRoot(value.worktree, installedRoot)).toThrow(/not a vibe plugin root/);
    expect(() => resolveAgentRoot(join(value.base, "missing"), installedRoot)).toThrow(/does not exist/);
  });
});

describe("launcher sign-in and connection prechecks (operator ruling, 2026-10-15)", () => {
  it("ISS-13563 AC3 accepts a first init after fifteen seconds and bounds pending retries", async () => {
    const arm = (worker as unknown as { armMcpInitWatchdog?: (startupTimeoutMs: number | null,
      onTimeout: () => void) => ReturnType<typeof setTimeout> | undefined }).armMcpInitWatchdog;
    expect(typeof arm).toBe("function");
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const turn = setTimeout(() => events.push("turn deadline"), 30_000);
      const first = arm!(null, () => events.push("missing graph"));
      setTimeout(() => events.push("first init connected"), 16_000);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(first).toBeUndefined();
      expect(events).toEqual(["first init connected"]);
      clearTimeout(turn);
      const retry = arm!(5_000, () => events.push("pending retry expired"));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(events).toEqual(["first init connected"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toEqual(["first init connected", "pending retry expired"]);
      clearTimeout(retry);
    } finally { vi.useRealTimers(); }
  });
  it("ISS-13563 keeps one overall turn deadline across pending MCP attempts", () => {
    const budget = (worker as unknown as { remainingWorkerTurnBudget?: (input: {
      turnDeadline: number; readinessDeadline: number; now: number;
    }) => { turnTimeoutMs: number; startupTimeoutMs: number } }).remainingWorkerTurnBudget;
    expect(typeof budget).toBe("function");
    expect(budget!({ turnDeadline: 10_000, readinessDeadline: 3_000, now: 1_000 }))
      .toEqual({ turnTimeoutMs: 9_000, startupTimeoutMs: 2_000 });
    expect(budget!({ turnDeadline: 10_000, readinessDeadline: 3_000, now: 2_500 }))
      .toEqual({ turnTimeoutMs: 7_500, startupTimeoutMs: 500 });
    expect(budget!({ turnDeadline: 10_000, readinessDeadline: 3_000, now: 10_001 }))
      .toEqual({ turnTimeoutMs: 0, startupTimeoutMs: 0 });
  });
  it("ISS-13563 admits the first attempt after one millisecond of a valid turn", () => {
    const canStart = (worker as unknown as { canStartWorkerAttempt?: (budget: {
      turnTimeoutMs: number; startupTimeoutMs: number;
    }) => boolean }).canStartWorkerAttempt;
    expect(typeof canStart).toBe("function");
    expect(canStart!({ turnTimeoutMs: 999, startupTimeoutMs: 999 })).toBe(true);
    expect(canStart!({ turnTimeoutMs: 1, startupTimeoutMs: 1 })).toBe(true);
    expect(canStart!({ turnTimeoutMs: 0, startupTimeoutMs: 0 })).toBe(false);
  });
  it("stops before any worker or writer state when the Claude CLI is signed out, with one plain step", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it" }, { FAKE_CLAUDE_SIGNED_OUT: "1" });
    expect(result.status).toBe(1);
    expect(result.json.code).toBe("CLAUDE_SIGN_IN_NEEDED");
    expect(String(result.json.personAction)).toContain("claude auth login");
    expect(String(result.json.personAction)).not.toMatch(/\/login|MCP|OAuth/);
    expect(proofCount(value)).toBe(0);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  }, 20000);
  it("classifies an expired sign-in the CLI only reports at start and keeps the request for a retry", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "AUTH_EXPIRED" });
    expect(result.status).toBe(1);
    expect(result.json.code).toBe("CLAUDE_SIGN_IN_NEEDED");
    expect(String(result.json.personAction)).toContain("claude auth login");
    const ledger = JSON.parse(readFileSync(join(value.metadata, "vibe-writer.json"), "utf8"));
    expect(ledger.active.id).toBe("first");
    expect(ledger.active.status).toBe("FAILED");
    const retried = launch(value, { agentRoot: value.agentRoot, continuation: "Continue after sign-in" });
    expect(retried.status, JSON.stringify(retried.json)).toBe(0);
  }, 20000);
  it("stops a worker at its start event when a granted connection did not load", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, agentName: "vibe-guardrails-reviewer", input: "WAIT_FOR_CANCEL" },
      { FAKE_CLAUDE_DROP_SERVER: "custom_graph" });
    expect(result.status).toBe(1);
    expect(result.json.code).toBe("MCP_TOOLS_MISSING");
    expect(String(result.json.summary)).toContain("custom_graph");
    // The brief is already piped at spawn, so the fixture may have recorded it; the process itself must be gone.
    for (const proof of proofCount(value) ? readProof(value.metadata) : []) expect(() => process.kill(proof.pid, 0)).toThrow();
  }, 20000);
  it("ISS-13563 waits for a pending graph startup and keeps one writer identity", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it",
      timeoutMs: 5000 }, { FAKE_CLAUDE_PENDING_ONCE: "1" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    const starts = readFileSync(join(value.metadata, "fake-mcp-starts.jsonl"), "utf8").trim()
      .split("\n").map((line) => JSON.parse(line) as { id: string; pending: boolean });
    expect(starts.map((item) => item.pending)).toEqual([true, false]);
    expect(new Set(starts.map((item) => item.id)).size).toBe(1);
    const proof = readProof(value.metadata);
    expect(proof).toHaveLength(1);
    expect(proof[0]?.args).toContain("--resume");
  });
  it("keeps retrying a pending graph past three attempts while the shared startup deadline allows, under one identity", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it",
      timeoutMs: 20000 }, { FAKE_CLAUDE_PENDING_TIMES: "3" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    const starts = readFileSync(join(value.metadata, "fake-mcp-starts.jsonl"), "utf8").trim()
      .split("\n").map((line) => JSON.parse(line) as { id: string; pending: boolean });
    expect(starts.map((item) => item.pending)).toEqual([true, true, true, false]);
    expect(new Set(starts.map((item) => item.id)).size).toBe(1);
  });
  it("AC-13 refuses a launch on a shared fleet host whose worktree settings turn vibe's guards off, before Claude starts", () => {
    const value = setup();
    const slots = join(value.metadata, "fleet-slot-locks");
    mkdirSync(slots, { recursive: true });
    mkdirSync(join(value.worktree, ".claude"), { recursive: true });
    writeFileSync(join(value.worktree, ".claude", "settings.local.json"), JSON.stringify({ disableAllHooks: true }));
    const refused = launch(value, { agentRoot: value.agentRoot, input: "Build it" }, { SLOT_LOCK_DIR: slots });
    expect(refused.status).toBe(1);
    expect(refused.json.code).toBe("GUARDS_DISABLED");
    expect(String(refused.json.summary)).toContain("settings.local.json sets disableAllHooks");
    expect(proofCount(value)).toBe(0);
  });
  it.each(["pending on every attempt", "pending then no retry init"])("reports an MCP startup timeout with %s", (scenario) => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it",
      timeoutMs: 2500 }, scenario === "pending on every attempt"
      ? { FAKE_CLAUDE_PENDING_FOREVER: "1" } : { FAKE_CLAUDE_PENDING_ONCE: "stall-retry" });
    expect(result.status).toBe(1);
    expect(result.json.code, String(result.json.summary)).toBe("MCP_STARTUP_TIMEOUT");
    expect(String(result.json.summary)).toMatch(/timed out.*Retry request .* with continuation/);
    expect(String(result.json.summary)).toMatch(/custom_graph \(still pending after \d+ launch attempts? over \d+ s/);
    expect(result.json.pendingConnections).toEqual(["custom_graph"]);
    expect(proofCount(value)).toBe(0);
  });
  it("ISS-14394 holds Claude's start for a slow granted connection instead of racing relaunches", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it" }, { FAKE_CLAUDE_PENDING_UNLESS_WAITED: "1" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    const starts = readFileSync(join(value.metadata, "fake-mcp-starts.jsonl"), "utf8").trim()
      .split("\n").map((line) => JSON.parse(line) as { pending: boolean; mcpWait?: string });
    expect(starts).toEqual([{ id: expect.any(String), pending: false, failedServer: false, mcpWait: "60000" }]);
  });
  it("ISS-14394 sizes Claude's own connection hold to the launcher's startup budget", () => {
    expect(worker.childMcpStartupWaitMs(1_800_000, null)).toBe(60_000);
    expect(worker.childMcpStartupWaitMs(20_000, null)).toBe(15_000);
    expect(worker.childMcpStartupWaitMs(1_800_000, 30_000)).toBe(25_000);
    expect(worker.childMcpStartupWaitMs(3_000, null)).toBe(0);
  });
  it("ISS-13900 retains an MCP_STARTUP_TIMEOUT request and teaches the same-ID continuation", () => {
    const value = setup();
    const first = launch(value, { agentRoot: value.agentRoot, input: "Build it", timeoutMs: 1000 },
      { FAKE_CLAUDE_PENDING_FOREVER: "1" });
    expect(first.json.code).toBe("MCP_STARTUP_TIMEOUT");
    expect(String(first.json.summary)).toMatch(/Retry request first with continuation/);
    const duplicate = launch(value, { agentRoot: value.agentRoot, input: "Retry the same request" });
    expect(duplicate.json.code).toBe("REQUEST_ID_EXISTS");
    expect(String(duplicate.json.summary)).toContain("continuation");
    const continued = launch(value, { agentRoot: value.agentRoot, continuation: "Continue after restoring the connection" });
    expect(continued.status, JSON.stringify(continued.json)).toBe(0);
  });
  it("ISS-13563 refuses a failed graph without a startup retry", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, input: "Build it" },
      { FAKE_CLAUDE_FAILED_SERVER: "1" });
    expect(result.status).toBe(1);
    expect(result.json.code).toBe("MCP_TOOLS_MISSING");
    // AC-26: a permanent failure names the actual connection, not only the code.
    expect(String(result.json.summary)).toContain("started without its granted connections: custom_graph");
    expect(readFileSync(join(value.metadata, "fake-mcp-starts.jsonl"), "utf8").trim().split("\n"))
      .toHaveLength(1);
    expect(proofCount(value)).toBe(0);
  });
  it("launches when Claude reports the granted MCP operations with hyphens", () => {
    const value = setup();
    const result = launch(value, { agentRoot: value.agentRoot, agentName: "vibe-requirements-worker",
      input: "Read scope", capabilities: [...graph, ...liveReads] }, { FAKE_CLAUDE_HYPHENATE_MCP: "1" });
    expect(result.status, JSON.stringify(result.json)).toBe(0);
    const proof = readProof(value.metadata)[0];
    expect(proof?.definition["vibe:vibe-requirements-worker"]?.tools).toContain("mcp__live_workspace__get-document");
  }, 20000);
  it("refuses a requirements or ticket launch without the ClosedLoop reads it needs", () => {
    const value = setup();
    const startup = { kind: "startup" };
    const requirements = launch(value, { agentRoot: value.agentRoot, agentName: "vibe-requirements-worker",
      input: "Read scope", sessionless: startup });
    expect(requirements.json.code).toBe("MISSING_CAPABILITIES");
    expect(String(requirements.json.summary)).toContain("get_document");
    const ticket = launch(value, { agentRoot: value.agentRoot, agentName: "vibe-ticket-worker", input: "Create",
      mode: "record", recordAction: "create", exclusiveRecordTurn: true,
      capabilities: [...graph, { name: "mcp__live_workspace__create_document", service: "closedloop",
        operation: "create_document", access: "write" }] });
    expect(ticket.json.code).toBe("MISSING_CAPABILITIES");
    expect(proofCount(value)).toBe(0);
    const granted = launch(value, { agentRoot: value.agentRoot, agentName: "vibe-requirements-worker",
      input: "Read scope", capabilities: [...graph, ...liveReads] });
    expect(granted.status, JSON.stringify(granted.json)).toBe(0);
  }, 20000);
});

it("reads completed proof lines and ignores only the interrupted suffix", () => {
  const value = setup();
  const file = join(value.metadata, "fake-proof.jsonl");
  writeFileSync(file, '{"pid": 123}\n{"pid":');
  expect(readProof(value.metadata).map(row => row.pid)).toEqual([123]);
  writeFileSync(file, '{"pid":\n{"pid": 123}\n');
  expect(() => readProof(value.metadata)).toThrow(SyntaxError);
});
