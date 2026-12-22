import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { desktopHarnessFixture, git } from "../../vibe/scripts/test-fixtures.mjs";
import { fixture, remoteConfig, startFleet, waitFor } from "./fleet-test-support.mjs";

function heavyFixture(t) {
  const fleet = fixture("HEAVY_SLOTS=2\n");
  t.after(() => rmSync(fleet.root, { recursive: true, force: true }));
  const bin = join(fleet.root, "bin");
  const home = fleet.root;
  const started = join(home, "starts");
  const repo = join(home, "repo");
  const pnpm = join(bin, "pnpm");
  const slotParent = join(fleet.orch, ".fleet-admission");
  git(home, ["init", "--quiet", "--initial-branch=main", repo], home);
  git(repo, ["commit", "--quiet", "--allow-empty", "-m", "fixture"], home);
  mkdirSync(join(repo, "apps/desktop"), { recursive: true });
  const node = join(bin, "node");
  writeFileSync(node, readFileSync(node, "utf8").replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash
case "$1" in *heavy-payload.mjs|*native-fleet-witness.mjs) exec ${JSON.stringify(process.execPath)} "$@";; esac
`));
  writeFileSync(pnpm, `#!/bin/sh
set -- "$@" "${"$"}(find "$SLOT_LOCK_DIR" -mindepth 1 -maxdepth 1 -name 'heavy-*.lock' | wc -l | tr -d ' ')" "${"$"}(find '${slotParent}' -mindepth 1 -maxdepth 1 -name 'work-*.lock' | wc -l | tr -d ' ')"
printf '%s|%s|%s\n' "$DISPLAY" "${"$"}(pwd -P)" "$*" >> '${started}'
`, { mode: 0o700 });
  const linux = desktopHarnessFixture(home, { HOME: home, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "", DISPLAY: ":42",
    PATH: `${bin}:${process.env.PATH}` });
  const preload = join(home, "unsupported.cjs");
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
  const unsupported = { ...linux, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
  return { ...fleet, repo, pnpm, started, linux, unsupported, bin };
}

test("heavy routes that could start Electron need the private display; other routes run natively without it", { timeout: 90_000 }, t => {
  const f = heavyFixture(t);
  const desktop = [
    [join(f.repo, "apps/desktop"), f.pnpm, "test:e2e"],
    [f.repo, "pnpm", "--filter", "desktop", "test:e2e"],
    [f.repo, "sh", "-c", 'exec "$@"', "fixture-wrapper", f.pnpm, "--dir", "apps/desktop", "test:e2e"],
    [f.repo, "sh", "-c", `cd apps/desktop && ${f.pnpm} test:e2e`],
    [f.repo, "pnpm", "-r", "test:e2e"],
  ];
  const plain = [
    [f.repo, "pnpm", "--filter", "api", "test"],
    [f.repo, "sh", "-c", 'exec "$@"', "fixture-wrapper", f.pnpm, "test:e2e"],
  ];
  const run = (route, env) => f.run(["local", "slot", "heavy", "fixture-worker", ...route], env);
  for (const route of desktop) {
    const refused = run(route, f.unsupported);
    assert.equal(refused.status, 78, refused.stderr + refused.stdout);
    assert.match(refused.stderr, /displayless Linux Electron harness/);
    assert.match(refused.stderr, /native Desktop e2e slot/);
    assert.doesNotMatch(refused.stderr, /after slot grant|reserved exit/, "refused before the slot, not as a started lane");
    assert.equal(existsSync(f.started), false, refused.stdout + refused.stderr);
  }
  for (const route of plain) {
    const native = run(route, f.unsupported);
    assert.equal(native.status, 0, native.stderr + native.stdout);
  }
  const failing = run([f.repo, "sh", "-c", "exit 7"], f.unsupported);
  assert.equal(failing.status, 7, "a native payload returns its own exit code: " + failing.stderr);
  for (const route of [...desktop, ...plain]) {
    const allowed = run(route, f.linux);
    assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
  }
  const lines = readFileSync(f.started, "utf8").trim().split("\n");
  assert.deepEqual(lines.slice(0, plain.length).map(line => line.split("|").slice(0, 2).join("|")),
    plain.map(([directory]) => `:42|${directory}`), "a native payload keeps the host display and runs in its directory");
  assert.deepEqual(lines.slice(plain.length).map(line => line.split("|")[0]), [...desktop, ...plain].map(() => ":99"),
    "with the harness every payload sees its private display");
});

test("a caller cannot skip coordinator admission through a re-entry marker", { timeout: 25_000 }, t => {
  const f = heavyFixture(t);
  const refused = f.run(["local", "slot", "heavy", "fixture-worker", f.repo, "--fleet-admitted", f.pnpm, "test:e2e"], f.linux);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /re-entry requires the live coordinator admission/);
  assert.equal(existsSync(f.started), false);
});

test("a raw fleet command in a worker-only clone reaches the same display boundary", { timeout: 60_000 }, t => {
  const f = heavyFixture(t);
  const remote = join(f.root, "remote-checkout"), missing = join(f.root, "worker-only");
  git(f.root, ["clone", "--local", f.repo, remote], f.root);
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  writeFileSync(join(f.bin, "ssh"), `#!/usr/bin/env bash
command=\${@: -1}
command=\${command//'${missing}'/'${remote}'}
exec bash -c "$command"
`, { mode: 0o700 });
  const args = ["remote", "slot", "heavy", "fixture-worker", missing, f.pnpm, "--filter", "desktop", "test:e2e"];
  const refused = f.run(args, f.unsupported);
  assert.equal(refused.status, 78, refused.stderr + refused.stdout);
  assert.match(refused.stderr, /displayless Linux Electron harness/);
  assert.equal(existsSync(f.started), false);
  const plain = ["remote", "slot", "heavy", "fixture-worker", missing, f.pnpm, "--filter", "api", "test"];
  const native = f.run(plain, f.unsupported);
  assert.equal(native.status, 0, native.stderr + native.stdout);
  mkdirSync(join(remote, "apps/desktop"), { recursive: true });
  const nodeLane = [...args.slice(0, 5), "sh", "-c", "cd apps/desktop && pnpm exec vitest run --config vitest.node.config.ts"];
  const desktopNode = f.run(nodeLane, f.unsupported);
  assert.equal(desktopNode.status, 0, desktopNode.stderr + desktopNode.stdout);
  const allowed = f.run(args, f.linux);
  assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
  assert.deepEqual(readFileSync(f.started, "utf8").trim().split("\n"),
    [`:42|${remote}|--filter api test 1 1`,
      `:42|${join(remote, "apps/desktop")}|exec vitest run --config vitest.node.config.ts 1 1`,
      `:99|${remote}|--filter desktop test:e2e 1 1`]);
});

for (const tier of ["heavy", "medium"]) test(`a typed recipe runs through the ${tier} slot`, { timeout: 40_000 }, async t => {
  const f = heavyFixture(t);
  const node = join(f.bin, "node");
  const started = join(f.root, "typed-start"), release = join(f.root, "typed-release");
  writeFileSync(node, readFileSync(node, "utf8").replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash
if [[ "$1" == *native-fleet-witness.mjs && "$2" != identity ]]; then
  echo typed >> '${started}'
  until [ -e '${release}' ]; do sleep 0.1; done
  exit 0
fi
`));
  const request = nonce => Buffer.from(JSON.stringify({ recipe: "native:test-lanes", repository: "fixture/repo", selection: "planned",
    head: "a".repeat(40), tree: "b".repeat(64), base: "c".repeat(40), nonce: `123e4567-e89b-42d3-a456-42661417400${nonce}` })).toString("base64url");
  const args = nonce => ["local", "slot", tier, "fixture-worker", f.repo, "--lane-recipe", request(nonce)];
  const first = startFleet(f, args(0), f.linux);
  try {
    await waitFor(() => existsSync(started), 12_000);
    assert.ok(readdirSync(join(f.root, "locks")).some(name => name.startsWith(tier + "-") && name.endsWith(".lock")));
    if (tier === "heavy") {
      const duplicate = f.run(args(1), f.linux);
      assert.equal(duplicate.status, 75, duplicate.stderr + duplicate.stdout);
      assert.match(duplicate.stderr, /duplicate heavy work/);
    }
    assert.equal(readFileSync(started, "utf8").trim(), "typed");
  } finally { writeFileSync(release, ""); }
  assert.equal((await first.exited).code, 0);
});
