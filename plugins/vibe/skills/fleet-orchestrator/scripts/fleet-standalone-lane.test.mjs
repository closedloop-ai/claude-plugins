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
