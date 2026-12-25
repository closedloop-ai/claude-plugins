// Operator ruling (2026-12-11): vibe never blocks work. A lane started outside a verified heavy slot warns,
// records the advisory and keeps going; the next failure it reaches is its own, not the admission's.
import { assertPolicyAdvisory } from "./policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bindProvider, makeHome } from "./test-fixtures.mjs";
import { LAUNCHED_AGENT_ENV } from "./agent-models.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const REFUSED_PART = /-slot admission \((?:slot-lock\.sh ancestors: |the slot records are unreadable ).+\)\. Suggested route/;

function repository(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "heavy-admission-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const head = git("rev-parse", "HEAD").stdout.trim();
  const gitDir = git("rev-parse", "--absolute-git-dir").stdout.trim();
  return { dir, head, gitDir, git };
}

const recorded = (gitDir) => readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("a fleet lane worker outside a heavy slot warns, records and continues to its own source check", (t) => {
  const repo = repository(t);
  const result = spawnSync(process.execPath, [path.join(HERE, "lane-run-witness.mjs"), "slot-run", repo.head, "f".repeat(64),
    "00000000-0000-4000-8000-000000000000", Buffer.from("true").toString("base64url")], { cwd: repo.dir, encoding: "utf8" });
  assert.match(result.stderr, /Warning \[FLEET_LANE_UNADMITTED\]: the fleet lane worker runs without a verified heavy-slot admission/);
  assert.match(result.stderr, REFUSED_PART);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY .*"code":"FLEET_LANE_UNADMITTED"/m);
  assert.match(result.stderr, /fleet lane source differs from the requested tree/, "the work went past the admission check");
  assert.deepEqual(recorded(repo.gitDir).map((event) => event.code), ["FLEET_LANE_UNADMITTED"]);
});

test("a native lane worker outside a heavy slot warns, records and continues to its own recipe check", (t) => {
  const repo = repository(t);
  const request = Buffer.from(JSON.stringify({ recipe: "native:test-lanes", repository: "example/repo", head: repo.head,
    tree: "f".repeat(64), base: repo.head, selection: "planned", nonce: "00000000-0000-4000-8000-000000000000" })).toString("base64url");
  const result = spawnSync(process.execPath, [path.join(HERE, "native-fleet-witness.mjs"), request], { cwd: repo.dir, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Warning \[NATIVE_LANE_UNADMITTED\]: the native worker runs without a verified heavy-slot admission/);
  assert.match(result.stderr, REFUSED_PART);
  assert.match(result.stderr, /fleet native lane: the fleet native recipe, base or repository differs/, "the work went past the admission check");
  assert.deepEqual(recorded(repo.gitDir).map((event) => event.code), ["NATIVE_LANE_UNADMITTED"]);
});

test("native lane record ownership advises the writer and continues to the exact source check", (t) => {
  const repo = repository(t);
  const fixture = makeHome("native-lane-advisory-");
  t.after(fixture.cleanup);
  assert.equal(repo.git("remote", "add", "origin", "https://github.com/closedloop-ai/symphony-alpha.git").status, 0);
  assert.equal(repo.git("update-ref", "refs/remotes/origin/main", repo.head).status, 0);
  const request = Buffer.from(JSON.stringify({ recipe: "native:test-lanes", repository: "closedloop-ai/symphony-alpha",
    head: repo.head, tree: "f".repeat(64), base: repo.head, selection: "planned",
    nonce: "00000000-0000-4000-8000-000000000000" })).toString("base64url");
  const result = spawnSync(process.execPath, [path.join(HERE, "native-fleet-witness.mjs"), request], {
    cwd: repo.dir, encoding: "utf8", env: { ...process.env, HOME: fixture.home, ...bindProvider(fixture.home),
      [LAUNCHED_AGENT_ENV]: "vibe-guardrails-reviewer" },
  });
  assertPolicyAdvisory(result.stderr, "NATIVE_LANE_RECORD_UNAVAILABLE", /cannot write lane records/, /writer can import the returned/);
  assert.match(result.stderr, /native source differs from the requested clean head/);
  assert.ok(recorded(repo.gitDir).some(({ code }) => code === "NATIVE_LANE_RECORD_UNAVAILABLE"));
});

test("ISS-16230 native handoff dispatches only a targeted plan to medium and pins its exact legs", t => {
  const repo = repository(t);
  const { root, home, cleanup } = makeHome("vibe-native-slot-");
  t.after(cleanup);
  assert.equal(repo.git("remote", "add", "origin", "https://github.com/example/repo.git").status, 0);
  assert.equal(repo.git("update-ref", "refs/remotes/origin/main", repo.head).status, 0);
  assert.equal(repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main").status, 0);

  const fleet = path.join(root, "fixture-fleet.sh");
  writeFileSync(fleet, 'printf "SLOT %s REQUEST %s\\n" "$4" "$8"\nexit 7\n');
  const native = new URL("./native-fleet-witness.mjs", import.meta.url).href;
  const tested = new URL("../../../lib/vibe/scripts/tested-head.mjs", import.meta.url).href;
  for (const mode of ["targeted", "full"]) {
    const planner = path.join(root, "planner.mjs");
    const leg = { id: "package", surface: "package", packages: ["app"], script: "test",
      selection: { mode, selectors: {}, specs: mode === "targeted" ? ["sample.test.ts"] : [], shard: null } };
    const plan = { schema: "vibe.lane-plan/1", head: repo.head, base: repo.head, planned: [leg], desktop: false };
    writeFileSync(planner, `
      if (process.argv.at(-1) !== "--plan-json") throw Error("Only planning belongs on the lead");
      console.log(JSON.stringify(${JSON.stringify(plan)}));
    `);
    const runner = `
      import { nativeFleetRun } from ${JSON.stringify(native)};
      import { testedSource } from ${JSON.stringify(tested)};
      const [worktree, program, fleet, node, planner] = process.argv.slice(1);
      const result = await nativeFleetRun({ worktree, "fleet-where": "remote", "fleet-orch": program,
        "fleet-owner": "fixture" }, testedSource(worktree), { argv: [node, planner, "--exec"], command: "fixture" }, fleet);
      process.exitCode = result.status;
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", runner,
      repo.dir, root, fleet, process.execPath, planner], { cwd: repo.dir, env: { ...process.env, HOME: home }, encoding: "utf8" });
    assert.equal(result.status, 7, result.stdout + result.stderr);
    const [, tier, encoded] = /^SLOT (\w+) REQUEST ([\w-]+)$/m.exec(result.stdout) ?? [];
    assert.equal(tier, mode === "targeted" ? "medium" : "heavy");
    const request = JSON.parse(Buffer.from(encoded, "base64url"));
    assert.equal(request.head, repo.head);
    if (mode === "targeted") assert.match(request.plannedSha256, /^[a-f0-9]{64}$/);
    else assert.equal(request.plannedSha256, undefined);
  }
});
