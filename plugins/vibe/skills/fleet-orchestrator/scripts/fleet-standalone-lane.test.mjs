import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("opaque heavy routes require a private display regardless of cwd, executable or wrapper", { timeout: 60_000 }, t => {
  const f = heavyFixture(t);
  const routes = [
    [f.repo, "pnpm", "test:e2e"],
    [join(f.repo, "apps/desktop"), f.pnpm, "test:e2e"],
    [f.repo, "sh", "-c", 'exec "$@"', "fixture-wrapper", f.pnpm, "test:e2e"],
  ];
  const run = (route, env) => f.run(["local", "slot", "heavy", "fixture-worker", ...route], env);
  for (const route of routes) {
    const refused = run(route, f.unsupported);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /displayless Linux Electron harness/);
    assert.equal(existsSync(f.started), false, refused.stdout + refused.stderr);
  }
  for (const route of routes) {
    const allowed = run(route, f.linux);
    assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
  }
  assert.deepEqual(readFileSync(f.started, "utf8").trim().split("\n"), routes.map(([directory]) =>
    `:99|${directory}|test:e2e 1 1`), "each payload sees its private display and one admission");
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
  const args = ["remote", "slot", "heavy", "fixture-worker", missing, f.pnpm, "test:e2e"];
  const refused = f.run(args, f.unsupported);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /displayless Linux Electron harness/);
  assert.equal(existsSync(f.started), false);
  const allowed = f.run(args, f.linux);
  assert.equal(allowed.status, 0, allowed.stderr + allowed.stdout);
  assert.equal(readFileSync(f.started, "utf8").trim(), `:99|${remote}|test:e2e 1 1`);
});

test("a typed recipe shares its coordinator admission across transport nonces", { timeout: 40_000 }, async t => {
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
  const args = nonce => ["local", "slot", "heavy", "fixture-worker", f.repo, "--lane-recipe", request(nonce)];
  const first = startFleet(f, args(0), f.linux);
  try {
    await waitFor(() => existsSync(started), 12_000);
    const duplicate = f.run(args(1), f.linux);
    assert.equal(duplicate.status, 75, duplicate.stderr + duplicate.stdout);
    assert.match(duplicate.stderr, /duplicate heavy work/);
    assert.equal(readFileSync(started, "utf8").trim(), "typed");
  } finally { writeFileSync(release, ""); }
  assert.equal((await first.exited).code, 0);
});
