import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listPlugins, PLUGIN_LIST_TIMEOUT_MS } from "./plugin-cli.mjs";
import { listInstalled } from "./plugin-version.mjs";

function slowCli(t, seconds) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-plugin-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "codex");
  writeFileSync(file, `#!/bin/sh\nexec sleep ${seconds}\n`);
  chmodSync(file, 0o755);
  return file;
}

test("a plugin list of about 70 seconds fits the shared bound every caller uses", () => {
  assert.ok(PLUGIN_LIST_TIMEOUT_MS >= 90_000, `a 70 s list needs at least 90 s, got ${PLUGIN_LIST_TIMEOUT_MS}`);
  const here = path.dirname(new URL(import.meta.url).pathname);
  for (const file of ["plugin-version.mjs", "../../codex-fleet-monitor/scripts/hook-approval.mjs", "../../fleet-orchestrator/scripts/codex-session.mjs"]) {
    assert.doesNotMatch(readFileSync(path.join(here, file), "utf8"), /\[["']plugin["'], ["']list["']/, `${file} lists plugins through listPlugins`);
  }
});

test("a list past the bound is reported as that step and its bound, never as an installed or missing plugin", (t) => {
  const cli = slowCli(t, 20);
  assert.throws(() => listPlugins(cli, { timeoutMs: 100 }), /^Error: codex plugin list did not answer within 0\.1 s$/);
  assert.deepEqual(listInstalled("codex", cli, { timeoutMs: 100 }),
    { reason: "codex plugin list failed: codex plugin list did not answer within 0.1 s" });
});

test("fleet verification retries one timed-out inventory and preserves the named final timeout", (t) => {
  const cli = slowCli(t, 20);
  const marker = path.join(path.dirname(cli), "tried");
  writeFileSync(cli, `#!/bin/sh\nif [ ! -e "${marker}" ]; then touch "${marker}"; exec sleep 5; fi\nprintf '%s\\n' '{"installed":[]}'\n`);
  assert.deepEqual(JSON.parse(listPlugins(cli, { timeoutMs: 400, retryTimeout: true })), { installed: [] });
  writeFileSync(cli, "#!/bin/sh\nexec sleep 20\n");
  assert.throws(() => listPlugins(cli, { timeoutMs: 100, retryTimeout: true }), /codex plugin list did not answer within 0\.1 s/);
});
