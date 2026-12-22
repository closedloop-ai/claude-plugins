import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireRecordTurn, changeWriter, dropPendingWriter, readWriterSummary, registerWriter } from "./ledger.js";
import { digest } from "./main-sync-state.js";
import { CLAUDE_OPERATION_OWNER, RECORD_LAUNCHER, RECORD_TURN_LOCK, recordLaunchedWorker, recordLauncher } from "./record-lock.js";
import { bundleDirectory, fixture, graph, recordWrite } from "./test-fixtures.js";

const fixtures: ReturnType<typeof fixture>[] = [];
const groups: number[] = [];
/** A start time this test process does not have, so its id counts as reused. */
const PAST = "Thu Jan  1 00:00:00 2026";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const group of groups.splice(0)) {
    if (!(group > 1)) continue;
    try { process.kill(-group, "SIGKILL"); } catch { /* Already gone. */ }
  }
  for (const value of fixtures.splice(0)) value.cleanup();
});

/** A Claude writer with one queued request, its record lock path and a claim of that request. */
function queued() {
  const value = fixture();
  fixtures.push(value);
  const writer = registerWriter({ worktree: value.worktree, runtime: "claude", agentRoot: value.agentRoot,
    agentName: "vibe-change-worker", capabilities: graph });
  const input = { worktree: value.worktree, workerId: writer.workerId, requestId: "next" };
  changeWriter("enqueue", { ...input, input: "WAIT_FOR_CANCEL" });
  const lock = join(value.metadata, RECORD_TURN_LOCK);
  return { value, input, lock, claim: () => changeWriter("claim", input) };
}

/** A lock held by request "holder", with `launcher` as its launcher file or this process when `launcher` is omitted. */
function hold(lock: string, launcher?: unknown) {
  mkdirSync(lock);
  writeFileSync(join(lock, CLAUDE_OPERATION_OWNER), JSON.stringify({ context: { requestId: "holder" }, branch: "vibe/test" }));
  if (launcher === undefined) recordLauncher(lock);
  else if (launcher !== null) writeFileSync(join(lock, RECORD_LAUNCHER), typeof launcher === "string" ? launcher : JSON.stringify(launcher));
}

/** Run the bundled launcher until its worker is running and recorded, then end it without its own cleanup. */
async function killedLauncher(value: ReturnType<typeof fixture>, lock: string, request: Record<string, unknown>) {
  const launcher = spawn(process.execPath, [join(bundleDirectory, "claude-worker.mjs")], {
    stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}` } });
  launcher.stdin.end(JSON.stringify({ worktree: value.worktree, agentRoot: value.agentRoot, input: "WAIT_FOR_CANCEL",
    mode: "record", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite], ...request }));
  const file = join(lock, RECORD_LAUNCHER);
  const proof = join(value.metadata, "fake-proof.jsonl");
  await vi.waitFor(() => {
    expect(existsSync(proof)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).worker).toBeGreaterThan(1);
  }, { timeout: 4000, interval: 50 });
  const { worker, ...identity } = JSON.parse(readFileSync(file, "utf8"));
  groups.push(worker);
  // A writer bound to an earlier release reads this file with exactly these keys.
  const owner = JSON.parse(readFileSync(join(lock, CLAUDE_OPERATION_OWNER), "utf8"));
  expect(Object.keys(owner).filter(key => key !== "primaryOwner")).toEqual(["context", "branch"]);
  expect(identity).toEqual({ pid: launcher.pid, startedAt: expect.any(String) });
  const exited = once(launcher, "exit");
  launcher.kill("SIGKILL");
  await exited;
  expect(existsSync(lock)).toBe(true);
  return { owner, stopWorker: async () => {
    if (!(worker > 1)) throw new Error("The launcher recorded no worker group");
    process.kill(-worker, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(-worker, 0)).toThrow(/ESRCH/), { timeout: 2000, interval: 25 });
  } };
}

describe("a record lock whose launcher ended without its cleanup", () => {
  it("ISS-16226 AC-7 AC-8 AC-9 holds while the launcher's worker runs and is released at the next claim once it stops", async () => {
    const { value, lock, claim } = queued();
    const { stopWorker } = await killedLauncher(value, lock, { agentName: "vibe-prototype-worker", recordAction: "share", requestId: "share-1" });
    expect(claim).toThrow(/A record turn is already running; .*Request "share-1" holds it and its worker is still running/);
    await stopWorker();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(claim()).toMatchObject({ releasedRecordLock: { requestId: "share-1" }, activeRequestId: "next", running: true });
    expect(stderr.mock.calls.join("")).toContain('Released the record lock of request "share-1"');
    expect(existsSync(lock)).toBe(false);
  });

  it("ISS-16226 AC-11 is released when the stopped writer turn is closed, so the next writer turn starts", async () => {
    const { value, input, lock } = queued();
    const { owner, stopWorker } = await killedLauncher(value, lock, { agentName: "vibe-change-worker", recordAction: "progress",
      requestId: input.requestId, capabilities: graph });
    await stopWorker();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(changeWriter("finish", { ...input, lease: owner.primaryOwner.lease, status: "FAILED" }))
      .toMatchObject({ running: false, releasedRecordLock: { requestId: input.requestId } });
    expect(existsSync(lock)).toBe(false);
    const next = { ...input, requestId: "after" };
    expect(changeWriter("start", { ...next, input: "The turn after the stopped one" })).toMatchObject({ activeRequestId: "after", running: true });
    expect(readWriterSummary(value.worktree)?.running).toBe(true);
  });
});

describe("releasing a record lock from its launcher file", () => {
  it("ISS-16226 AC-9 AC-10 keeps a lock whose launcher runs, for every operation that needs it", () => {
    const { value, input, lock, claim } = queued();
    hold(lock);
    const kept = /Request "holder" holds it and its worker is still running\. Wait for that turn to end/;
    expect(claim).toThrow(kept);
    expect(() => acquireRecordTurn(value.worktree)).toThrow(kept);
    expect(() => dropPendingWriter({ ...input, evidence: { inputSha256: digest("WAIT_FOR_CANCEL"), source: "parent", reason: "obsolete" } })).toThrow(kept);
    expect(existsSync(lock)).toBe(true);
  });

  it.each([
    ["no launcher file, as an earlier release or Codex leaves it", null],
    ["an unreadable launcher file", "{"],
    ["a launcher without a start time", { pid: 999999 }],
    ["a launcher whose start time is no time", { pid: process.pid, startedAt: "unknown" }],
    ["a stopped launcher that had just started a worker", { pid: process.pid, startedAt: PAST, worker: "starting" }],
  ])("ISS-16226 AC-9 AC-10 keeps a lock with %s", (_name, launcher) => {
    const { lock, claim } = queued();
    hold(lock, launcher);
    expect(claim).toThrow(/A record turn is already running; .*Request "holder" holds it/);
    expect(existsSync(lock)).toBe(true);
  });

  it.each([1, 0, -1, -5, 2.5])("ISS-16226 AC-9 never signals recorded worker group %s and keeps its lock", (worker) => {
    const { lock, claim } = queued();
    hold(lock, { pid: process.pid, startedAt: PAST, worker });
    const signal = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(claim).toThrow(/Request "holder" holds it and its worker cannot be checked/);
    expect(signal.mock.calls.filter(([target]) => target !== process.pid)).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it("ISS-16226 AC-9 keeps a lock whose process cannot be checked", () => {
    const { value, lock, claim } = queued();
    hold(lock, { pid: process.pid, startedAt: PAST });
    // Only `ps` is hidden: the ledger still needs git.
    writeFileSync(join(value.bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${value.bin}:${process.env.PATH}`);
    expect(claim).toThrow(/Request "holder" holds it and its worker cannot be checked/);
    expect(existsSync(lock)).toBe(true);
  });

  it("ISS-16226 AC-9 replaces the worker of an earlier attempt before starting the next one", () => {
    const { lock, claim } = queued();
    hold(lock);
    recordLaunchedWorker(lock, 999999);
    recordLaunchedWorker(lock, "starting");
    expect(JSON.parse(readFileSync(join(lock, RECORD_LAUNCHER), "utf8"))).toMatchObject({ pid: process.pid, worker: "starting" });
    expect(claim).toThrow(/its worker is still running/);
  });

  it("ISS-16226 AC-8 releases a lock whose process id now belongs to another process", () => {
    const { value, lock, claim } = queued();
    hold(lock, { pid: process.pid, startedAt: PAST });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const acquired = acquireRecordTurn(value.worktree);
    expect(existsSync(join(acquired, RECORD_LAUNCHER))).toBe(false);
    expect(claim).toThrow(/A record turn is already running/);
    rmSync(lock, { recursive: true });
    expect(claim()).toMatchObject({ running: true });
  });
});
