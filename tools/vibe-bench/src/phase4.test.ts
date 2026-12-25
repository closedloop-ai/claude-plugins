// @vibe-test-reads .github/workflows/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const REPO = join(import.meta.dirname, "../../..");

test("CI contains only deterministic vibe checks and no model command", () => {
  const workflows = readdirSync(join(REPO, ".github/workflows"))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
  const paid = /claude\s+(?:plugin\s+eval|-p|--print)|codex\s+exec|eval-t[12]|vibe-bench[^\n]*(?:baseline|run-local|eval-local)/;
  for (const workflow of workflows) {
    assert.doesNotMatch(readFileSync(join(REPO, ".github/workflows", workflow), "utf8"), paid,
      `${workflow} must not launch a paid model command`);
  }
  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /tools\/vibe-bench/);
  assert.match(ci, /test_run\.py/);
  assert.equal(readdirSync(join(REPO, ".github/workflows"))
    .includes("vibe-benchmark-gate.yml"), false);
  const template = join(REPO, ".github/pull_request_template.md");
  if (existsSync(template)) assert.doesNotMatch(readFileSync(template, "utf8"), /^## Benchmark$/m);
});

test("the vibe-workers dist check fails on a stale bundle under lib/vibe/scripts as well as under dist", () => {
  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  const row = /- tool: vibe-workers\n((?: {12}\S.*\n)+)/.exec(ci)![1];
  const value = (name: string) => new RegExp(`^ +${name}: (.+)$`, "m").exec(row)?.[1] ?? "";
  const script = ci.slice(ci.indexOf("run: |", ci.indexOf("Verify committed dist bundles")) + "run: |".length);
  const root = mkdtempSync(join(tmpdir(), "vibe-ci-dist-"));
  try {
    const dist = "plugins/vibe/skills/vibe/scripts/dist";
    const bundles = [`${dist}/a.mjs`, `${dist}/b.mjs`, "plugins/vibe/lib/vibe/scripts/agent-frontmatter.mjs"];
    for (const file of bundles) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "built\n");
    }
    mkdirSync(join(root, "tools/vibe-workers"), { recursive: true });
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin/npm"), '#!/bin/sh\n[ -z "$STALE" ] || echo rebuilt > "../../$STALE"\n', { mode: 0o755 });
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=fixture",
      "-c", "user.email=fixture@invalid.local", ...args], { stdio: "ignore" });
    git("init", "-q"); git("add", "plugins"); git("commit", "-qm", "fixture");
    const check = (stale: string) => {
      git("checkout", "-q", "--", "plugins");
      return spawnSync("bash", ["-e", "-c", script], { cwd: join(root, "tools/vibe-workers"), encoding: "utf8",
        env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, STALE: stale, TOOL: "vibe-workers",
          DIST: value("dist"), MIN_BUNDLES: value("min_bundles") } }).status;
    };
    assert.equal(check(""), 0, "a current build passes");
    for (const file of bundles) assert.notEqual(check(file), 0, `${file} is checked`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("paid benchmark entry points refuse hosted automation before setup", () => {
  const cli = join(REPO, "tools/vibe-bench/src/cli.ts");
  for (const args of [
    ["run-local", "/missing", "/missing", "/missing", "/missing"],
    ["baseline", "/missing", "/missing", "a".repeat(40), "/missing", "/missing",
      "/missing", "/missing", "/missing"],
  ]) {
    const result = spawnSync(process.execPath,
      ["--experimental-strip-types", cli, ...args],
      { encoding: "utf8", env: { ...process.env, CI: "true" } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /eval-model-calls-forbidden-in-ci/);
  }
});
