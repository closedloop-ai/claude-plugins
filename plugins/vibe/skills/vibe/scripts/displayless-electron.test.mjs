// @vibe-test-reads plugins/vibe/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { electronLaunchRisk, hostPayloadLaunch, NATIVE_DESKTOP_SLOT, NOT_RUN_NO_DESKTOP_HARNESS } from "./displayless-electron.mjs";
import { makeHome } from "./test-fixtures.mjs";

// Shrink-only: the native recipe runs the repository's whole lane runner, whose Desktop legs its plan names (ISS-15294 follow-up).
const DIRECT_HARNESS_CALLERS = ["skills/vibe/scripts/native-fleet-witness.mjs"];

const witness = (command) => ["node", "/plugin/skills/vibe/scripts/lane-run-witness.mjs", "slot-run", "a".repeat(40), "b".repeat(64),
  "123e4567-e89b-42d3-a456-426614174000", Buffer.from(command).toString("base64url")];

test("ISS-15294 a payload that could start Electron is named by its words, shell payloads, witness command or directory", () => {
  const desktop = [
    [["pnpm", "--filter", "desktop", "test:e2e"]],
    [["pnpm", "--filter=@scope/desktop", "start"]],
    [["pnpm", "--dir", "apps/desktop", "test:e2e"]],
    [["pnpm", "test:e2e:desktop"]],
    [["sh", "-lc", "pnpm --filter desktop test:e2e"]],
    [["sh", "-c", "cd apps/desktop && pnpm test:e2e"]],
    [["sh", "-c", 'exec "$@"', "wrapper", "pnpm", "--dir", "apps/desktop", "test:e2e"]],
    [["npx", "electron", "."]],
    [["pnpm", "-r", "test:e2e"]],
    [["pnpm", "turbo", "run", "test:e2e"]],
    [witness("pnpm turbo run test:e2e --filter=desktop --force")],
    [["pnpm", "test:e2e"], "/repo/apps/desktop"],
    [["pnpm", "desktop:dev"]],
    [["pnpm", "-C", "apps/desktop", "dev:static"]],
    [["pnpm", "--filter", "desktop", "exec", "playwright", "test"]],
    [["pnpm", "exec", "playwright", "test", "--config=apps/desktop/playwright.config.ts"]],
    [["pnpm", "exec", "electron-vite", "preview"]],
    [["env", "-C", "apps/desktop", "pnpm", "test:e2e"]],
  ];
  for (const [argv, cwd = "/repo"] of desktop) assert.ok(electronLaunchRisk(argv, cwd), JSON.stringify(argv));
  const plain = [
    ["pnpm", "--filter", "api", "test"],
    ["sh", "-lc", "pnpm --filter api test"],
    ["pnpm", "test:e2e"],
    ["pnpm", "exec", "playwright", "test", "--config=playwright.config.ts"],
    ["node", "-e", "process.exit(0)"],
    ["bash", "-c", "node /Users/someone/Desktop/project/run.mjs"],
    witness("pnpm turbo run test --filter=api --force"),
    ["pnpm", "--filter", "desktop", "run", "build"],
    ["pnpm", "--filter=@scope/desktop", "typecheck"],
    ["pnpm", "--filter", "desktop", "test:node"],
    ["pnpm", "--filter", "desktop", "dev:prepare"],
    ["pnpm", "--filter", "desktop", "exec", "vitest", "run", "--config", "vitest.node.config.ts"],
    ["pnpm", "--dir", "apps/desktop", "test"],
    ["pnpm", "exec", "electron-vite", "build"],
    ["sh", "-c", "cd apps/desktop && pnpm run build && pnpm typecheck"],
    ["sh", "-c", "echo electron apps/desktop && pnpm test:e2e"],
  ];
  for (const argv of plain) assert.equal(electronLaunchRisk(argv, "/repo"), null, JSON.stringify(argv));
});

test("heavy-slot preflight allows the Desktop build and node Vitest but refuses Desktop E2E before launch", (t) => {
  const fixture = makeHome("vibe-desktop-preflight-");
  t.after(fixture.cleanup);
  const preload = path.join(fixture.root, "without-harness.cjs");
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
  const script = fileURLToPath(new URL("../../fleet-orchestrator/scripts/heavy-payload.mjs", import.meta.url));
  const preflight = (...argv) => spawnSync(process.execPath,
    ["--require", preload, script, "--preflight", "--cwd", fixture.root, ...argv], { encoding: "utf8" });
  for (const argv of [
    ["pnpm", "--filter", "desktop", "run", "build"],
    ["pnpm", "--filter", "desktop", "exec", "vitest", "run", "--config", "vitest.node.config.ts"],
  ]) {
    const result = preflight(...argv);
    assert.equal(result.status, 0, result.stderr);
  }
  const refused = preflight("pnpm", "--filter", "desktop", "run", "test:e2e");
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /no displayless Linux Electron harness/);
});

test("ISS-15294 without the harness a plain payload runs directly with its own environment", () => {
  const env = { PATH: "/bin", DISPLAY: ":0" };
  assert.deepEqual(hostPayloadLaunch("sh", ["-c", "pnpm --filter api test"], { cwd: "/repo", inheritedEnv: env, harness: false }),
    { bin: "sh", args: ["-c", "pnpm --filter api test"], env });
});

test("ISS-15803 Desktop Vitest runs without the display harness only for a non-Electron configuration", () => {
  const nodeLane = "cd apps/desktop && pnpm exec vitest run --config vitest.node.config.ts src/node.test.ts";
  const launch = hostPayloadLaunch("sh", ["-c", nodeLane], { cwd: "/repo", harness: false });
  assert.deepEqual(launch.args, ["-c", nodeLane]);
  assert.equal(electronLaunchRisk(witness(nodeLane), "/repo"), null);
  assert.equal(electronLaunchRisk(["pnpm", "exec", "vitest", "run"], "/repo/apps/desktop"), null);
  for (const payload of [
    "cd apps/desktop && pnpm exec vitest run --config=vitest.electron.config.ts",
    "pnpm exec vitest run -c configs/vitest.electron.config.ts",
    `${nodeLane} && pnpm test:e2e:desktop`,
    `${nodeLane} && electron .`,
    `${nodeLane} && pnpm test:e2e`,
  ]) assert.ok(electronLaunchRisk(["sh", "-c", payload], "/repo"), payload);
});

test("ISS-15294 launch code reaches the display harness only through hostPayloadLaunch, so a host without it still runs non-Electron work", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const callers = execFileSync("git", ["-C", root, "grep", "-l", "displaylessElectronLaunch(", "--", ".", ":!*.test.mjs", ":!skills/vibe/scripts/dist"],
    { encoding: "utf8" }).split("\n").filter(Boolean).sort();
  assert.deepEqual(callers, ["skills/vibe/scripts/displayless-electron.mjs", ...DIRECT_HARNESS_CALLERS],
    "launch a lane with hostPayloadLaunch; the direct-caller list only shrinks");
});

test("ISS-15294 without the harness a Desktop payload is refused before it starts and names the native Desktop slot", () => {
  assert.throws(() => hostPayloadLaunch("sh", ["-c", "pnpm --filter desktop test:e2e"], { cwd: "/repo", harness: false }),
    (error) => error.message.startsWith(NOT_RUN_NO_DESKTOP_HARNESS) && error.message.includes(NATIVE_DESKTOP_SLOT));
  assert.throws(() => hostPayloadLaunch("bash", ["-c", "wrapper", "vibe-heavy"], { words: ["pnpm", "test:e2e:desktop"], harness: false }),
    /could start Electron/, "the judged words can differ from the launched wrapper");
});
