import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { electronLaunchRisk, hostPayloadLaunch, NATIVE_DESKTOP_SLOT, NOT_RUN_NO_DESKTOP_HARNESS } from "./displayless-electron.mjs";

// Shrink-only: the native recipe runs the repository's whole lane runner, whose Desktop legs its plan names (ISS-15294 follow-up).
const DIRECT_HARNESS_CALLERS = ["skills/vibe/scripts/native-fleet-witness.mjs"];

const witness = (command) => ["node", "/plugin/skills/vibe/scripts/lane-run-witness.mjs", "slot-run", "a".repeat(40), "b".repeat(64),
  "123e4567-e89b-42d3-a456-426614174000", Buffer.from(command).toString("base64url")];

test("ISS-15294 a payload that could start Electron is named by its words, shell payloads, witness command or directory", () => {
  const desktop = [
    [["pnpm", "--filter", "desktop", "test:e2e"]],
    [["pnpm", "--filter=@scope/desktop", "test"]],
    [["pnpm", "--dir", "apps/desktop", "test:e2e"]],
    [["pnpm", "test:e2e:desktop"]],
    [["sh", "-lc", "pnpm --filter desktop test:e2e"]],
    [["sh", "-c", "cd apps/desktop && pnpm test:e2e"]],
    [["sh", "-c", 'exec "$@"', "wrapper", "pnpm", "--dir", "apps/desktop", "test:e2e"]],
    [["npx", "electron", "."]],
    [["pnpm", "-r", "test:e2e"]],
    [["pnpm", "turbo", "run", "test:e2e"]],
    [witness("pnpm turbo run test --filter=desktop --force")],
    [["pnpm", "test:e2e"], "/repo/apps/desktop"],
  ];
  for (const [argv, cwd = "/repo"] of desktop) assert.ok(electronLaunchRisk(argv, cwd), JSON.stringify(argv));
  const plain = [
    ["pnpm", "--filter", "api", "test"],
    ["sh", "-lc", "pnpm --filter api test"],
    ["pnpm", "test:e2e"],
    ["node", "-e", "process.exit(0)"],
    ["bash", "-c", "node /Users/someone/Desktop/project/run.mjs"],
    witness("pnpm turbo run test --filter=api --force"),
  ];
  for (const argv of plain) assert.equal(electronLaunchRisk(argv, "/repo"), null, JSON.stringify(argv));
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
