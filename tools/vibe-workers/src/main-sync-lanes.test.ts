import * as childProcess from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CHECK_MS, type MainSyncReceipt } from "./main-sync-contracts.js";
import { discoverRequiredE2eLanes } from "./main-sync-lanes.js";
import { captureMain, syncFixture } from "./main-sync-test-fixtures.js";
import { prepareMainSyncInputs } from "./main-sync.js";

const spawned = vi.hoisted(() => ({ calls: [] as { command: string; args: readonly string[]; timeout: unknown }[],
  addFields: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: (command: string, args: readonly string[], options: childProcess.SpawnSyncOptions) => {
    spawned.calls.push({ command, args, timeout: options?.timeout });
    const result = actual.spawnSync(command, args, options);
    if (spawned.addFields && command === "pnpm" && args.includes("--eval") && result.status === 0) {
      const reply = JSON.parse(String(result.stdout));
      reply.discoveryExtra = "discard";
      reply.desktopHarness.harnessExtra = "discard";
      return { ...result, stdout: JSON.stringify(reply) };
    }
    return result;
  } };
});

const fixtures: ReturnType<typeof syncFixture>[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  spawned.calls.length = 0;
  spawned.addFields = false;
  process.env.PATH = originalPath;
  for (const value of fixtures.splice(0)) value.cleanup();
});

describe("owning test-lane discovery", () => {
  it("bounds discovery by the fixed check budget and runs no selected lane locally", () => {
    // Measured on the ISS-12305 acceptance copy: 2,178 changed paths after a main import took 141 s to 8.5 min.
    const value = syncFixture(); fixtures.push(value);
    value.write("scripts/lint/owned-change.ts", "export {};\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Owned scripts change"]);
    process.env.PATH = `${value.bin}:${originalPath}`;
    const receipt = { validationSince: value.baseCommit, mainSha: value.baseCommit } as MainSyncReceipt;
    const limitations = discoverRequiredE2eLanes(value.worktree, receipt);
    const discovery = spawned.calls.find((call) => call.command === "pnpm" && call.args.includes("--eval"));
    expect(discovery?.timeout).toBe(MAX_CHECK_MS);
    // The scripts/ change selects the test:skills lane, which is not an e2e lane: CI runs it, nothing here does.
    expect(limitations).toEqual([]);
    expect(spawned.calls.some((call) => call.command === "pnpm" && call.args.includes("test:skills"))).toBe(false);
  }, 60000);

  it("selects lanes from the session's own changes, not the main import merged since the last deploy", () => {
    // ISS-12305 handoff: validationSince..HEAD held 2,585 paths, the captured main..HEAD 84; the owner greps once per path.
    const value = syncFixture(); fixtures.push(value);
    const imported = Array.from({ length: 300 }, (_, index) => `scripts/imported/main-module-${String(index).padStart(3, "0")}.ts`);
    for (const file of imported) value.write(file, "export {};\n");
    value.git(["add", "."]); value.git(["commit", "-q", "-m", "Main import"]);
    const mainSha = value.git(["rev-parse", "HEAD"]);
    value.write("apps/app/feature.ts", "export const feature = true;\n");
    value.git(["add", "."]); value.git(["commit", "-q", "-m", "Session change"]);
    process.env.PATH = `${value.bin}:${originalPath}`;
    const receipt = { validationSince: value.baseCommit, mainSha } as MainSyncReceipt;
    discoverRequiredE2eLanes(value.worktree, receipt);
    const discovery = spawned.calls.find((call) => call.command === "pnpm" && call.args.includes("--eval"));
    expect(discovery?.args.at(-1)).toBe(mainSha);
  }, 60000);

  it("discovers the current lane API and reports a missing laneCiCommand by name", () => {
    const value = syncFixture(); fixtures.push(value);
    value.write("scripts/lint/desktop-e2e-lane.ts",
      "export function desktopE2eLane() {return {ci:{script:'test:e2e',dir:'apps/desktop',e2e:true,surface:'desktop'}};}\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Current desktop lane shape"]);
    process.env.PATH = `${value.bin}:${originalPath}`;
    const receipt = { mainSha: value.baseCommit } as MainSyncReceipt;
    expect(discoverRequiredE2eLanes(value.worktree, receipt)).toEqual([expect.objectContaining({
      argv: ["pnpm", "--dir", "apps/desktop", "test:e2e"],
    })]);
    value.write("scripts/lint/report-test-lanes.ts", "export function renamed() {}\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Rename the lane producer"]);
    expect(() => discoverRequiredE2eLanes(value.worktree, receipt))
      .toThrow("requires the laneCiCommand export from scripts/lint/report-test-lanes.ts");
  });

  it("drops extra fields, names them in one advisory, and discovers the lane", () => {
    const value = syncFixture(); fixtures.push(value);
    value.write("scripts/lint/desktop-e2e-lane.ts",
      "export function desktopE2eLane() {return {ci:{script:'test:e2e',dir:'apps/desktop',e2e:true,surface:'desktop',newField:'private'}};}\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Unsupported desktop lane shape"]);
    process.env.PATH = `${value.bin}:${originalPath}`;
    spawned.addFields = true;
    const receipt = { mainSha: value.baseCommit } as MainSyncReceipt;
    expect(discoverRequiredE2eLanes(value.worktree, receipt)).toEqual([expect.objectContaining({
      argv: ["pnpm", "--dir", "apps/desktop", "test:e2e"],
    })]);
    const log = readFileSync(join(value.metadata, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n");
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toMatchObject({ code: "MAIN_SYNC_LANE_FIELDS_IGNORED",
      found: expect.stringMatching(/lane discovery.*discoveryExtra.*Desktop harness.*harnessExtra.*apps\/desktop test:e2e.*newField/) });
    expect(log[0]).not.toMatch(/discard|private/);
  });

  it("still rejects a known field with the wrong type", () => {
    const value = syncFixture(); fixtures.push(value);
    value.write("scripts/lint/desktop-e2e-lane.ts",
      "export function desktopE2eLane() {return {ci:{script:'test:e2e',dir:'apps/desktop',surface:123}};}\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Malformed known lane field"]);
    process.env.PATH = `${value.bin}:${originalPath}`;
    expect(() => discoverRequiredE2eLanes(value.worktree, { mainSha: value.baseCommit } as MainSyncReceipt))
      .toThrow(/surface/);
    expect(existsSync(join(value.metadata, "vibe-policy-advisories.jsonl"))).toBe(false);
  });

  it("prepares a handoff validation witness with the Desktop lane's surface", () => {
    const value = syncFixture(); fixtures.push(value);
    value.write("scripts/lint/desktop-e2e-lane.ts",
      "export function desktopE2eLane() {return {ci:{script:'test:e2e',dir:'apps/desktop',e2e:true,surface:'desktop',futureKey:true}};}\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Select the current desktop lane"]);
    captureMain(value, "handoff");
    process.env.PATH = `${value.bin}:${originalPath}`;
    const turn = value.sourceTurn("handoff");
    try {
      const result = prepareMainSyncInputs({ context: turn.context });
      expect(result.validationWitness).toMatchObject({
        operation: "main-sync-validate",
        headSha: value.git(["rev-parse", "HEAD"]),
      });
    } finally { turn.finish(); }
  }, 30000);
});
