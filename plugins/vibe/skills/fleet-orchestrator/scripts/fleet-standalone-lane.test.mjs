import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, startFleet, waitFor } from "./fleet-test-support.mjs";

test("identical standalone fleet lanes share a lock across witness nonce changes", { timeout: 30_000 }, async t => {
  const fleet = fixture("HEAVY_SLOTS=2\n");
  t.after(() => rmSync(fleet.root, { recursive: true, force: true }));
  const bin = join(fleet.root, "bin"), shim = join(bin, "node");
  const started = join(fleet.root, "started"), release = join(fleet.root, "release");
  const firstNonce = "123e4567-e89b-42d3-a456-426614174000";
  const secondNonce = "123e4567-e89b-42d3-a456-426614174001";
  const command = Buffer.from("pnpm --dir apps/desktop test:e2e").toString("base64url");
  writeFileSync(shim, readFileSync(shim, "utf8").replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash
if [[ "$1" == *lane-run-witness.mjs ]]; then
  printf '%s\\n' "$5" >> '${started}'
  if [[ "$5" == '${firstNonce}' ]]; then
    until [ -e '${release}' ]; do sleep 0.1; done
  fi
  exit 0
fi
`));
  const argv = (nonce) => ["local", "slot", "heavy", "fixture-worker", fleet.root, "--installed-plugin-script",
    "skills/vibe/scripts/lane-run-witness.mjs", "slot-run", "a".repeat(40), "b".repeat(64), nonce, command];
  const env = { HOME: fleet.root, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "", CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  const first = startFleet(fleet, argv(firstNonce), env);
  let firstResult;
  try {
    await waitFor(() => existsSync(started), 12_000);
    const duplicate = fleet.run(argv(secondNonce), env);
    assert.equal(duplicate.status, 75, duplicate.stderr + duplicate.stdout);
    assert.match(duplicate.stderr, /duplicate heavy work/);
    assert.equal(readFileSync(started, "utf8").trim(), firstNonce, "only the admitted first nonce reached the payload");
  } finally {
    writeFileSync(release, "");
    firstResult = await first.exited;
  }
  assert.equal(firstResult.code, 0, firstResult.stderr);
});

test("direct fleet Desktop shorthand and selected specs never fall through to a bare runner", { timeout: 120_000 }, async t => {
  const { git } = await import("../../vibe/scripts/test-fixtures.mjs");
  const { recordedE2eEvidence } = await import("../../vibe/scripts/e2e-requirement.mjs");
  const fleet = fixture("");
  t.after(() => rmSync(fleet.root, { recursive: true, force: true }));
  const worktree = join(fleet.root, "checkout"), bin = join(fleet.root, "bin"), shim = join(bin, "node");
  git(fleet.root, ["init", "--quiet", "--initial-branch=main", worktree], fleet.root);
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "lane fixture"], fleet.root);
  writeFileSync(shim, readFileSync(shim, "utf8").replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash
case "$1" in *pre-pr-lanes.mjs|*lane-run-witness.mjs) exec ${JSON.stringify(process.execPath)} "$@";; esac
`));
  const started = join(fleet.root, "started"), preload = join(fleet.root, "platform.cjs");
  const install = (name, script) => writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  install("pnpm", `printf '%s|%s\\n' "$DISPLAY" "$*" >> '${started}'\n`);
  install("dbus-run-session", 'shift; exec "$@"\n');
  install("gnome-keyring-daemon", 'cat >/dev/null\n');
  install("xvfb-run", 'shift 2; DISPLAY=:99 exec "$@"\n');
  const local = (platform, argv) => {
    writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n`);
    return fleet.run(["local", "slot", "heavy", "fixture-worker", worktree, "pnpm", ...argv],
      { HOME: fleet.root, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "", DISPLAY: ":42", NODE_OPTIONS: `--require ${JSON.stringify(preload)}` });
  };
  const shorthand = ["-C", "apps/desktop", "test:e2e"];
  const namedSpec = ["--dir", "apps/desktop", "test:e2e", "test/e2e/branches-row-click.spec.ts"];
  const selected = ["--dir", "apps/desktop", "test:e2e", "branches-row-click"];
  for (const args of [shorthand, namedSpec, selected]) {
    const refused = local("darwin", args);
    assert.equal(existsSync(started), false, refused.stdout + refused.stderr);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /displayless Linux Electron harness/);
  }
  const unsupported = local("linux", ["--dir", "apps/desktop", "test:e2e", "selected test with spaces"]);
  assert.equal(existsSync(started), false);
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /Desktop lane arguments cannot be preserved/);
  for (const args of [shorthand, namedSpec, selected]) {
    const allowed = local("linux", args);
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  }
  assert.deepEqual(readFileSync(started, "utf8").trim().split("\n"), [shorthand, namedSpec, selected].map(args => `:99|${args.join(" ")}`));
  assert.deepEqual(recordedE2eEvidence(worktree).receipts.map(({ surface, full }) => [surface, full]),
    [["desktop", true], ["desktop", false], ["desktop", false]]);
});
