import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bindChat } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { commitAt } from "./fixtures/e2e-lock-args.mjs";
import "./test-slot-isolation.mjs";

// The isolated CLI entry reserves a private machine slot beside the fixture's own lock dir.
const CLI = fileURLToPath(new URL("./fixtures/e2e-lock-cli.mjs", import.meta.url));

/** A repository, a fleet home whose config.env is `config`, and a run of the real e2e-lock CLI in that repository. */
function fixture(t, config) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "e2e-lock-heavy-bar-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const head = commitAt(repo);
  const home = path.join(root, "fleet");
  mkdirSync(path.join(home, "programs", "p1"), { recursive: true });
  writeFileSync(path.join(home, "current"), "p1\n");
  if (config !== undefined) writeFileSync(path.join(home, "config.env"), config);
  const ran = path.join(root, "ran");
  const run = (env = {}) => spawnSync(process.execPath, [CLI, "run", "--head", head, "--lock-dir", path.join(root, "lock"), "--wait-seconds", "5",
    process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran')`], {
    cwd: repo, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, FLEET_HOME: home, LOCAL_HEAVY_BARRED: "", VIBE_E2E_DOCKER: path.join(root, "no-docker"), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", ...env },
  });
  return { root, repo, run, ran, home };
}

test("AC-1 a writer whose own chat is bound to nothing is barred by the program whose board registers its worktree", (t) => {
  const { root, repo, run, ran, home } = fixture(t, "LOCAL_HEAVY_BARRED=1\n");
  bindChat("orchestrator-chat", home, "p1", { HOME: root });
  const writer = { HOME: root, FLEET_HOME: undefined, CODEX_THREAD_ID: "writer-chat" };
  const board = path.join(home, "programs", "p1", "board.json");
  writeFileSync(board, JSON.stringify({ writers: { w1: { worktree: repo } } }));
  const barred = run(writer);
  assert.equal(barred.status, 78, barred.stderr);
  assert.equal(existsSync(ran), false);
  writeFileSync(board, JSON.stringify({ writers: { w1: { worktree: path.join(root, "elsewhere") } } }));
  const unknown = run(writer);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(existsSync(ran), true, "a worktree no program registers is not barred");
});

test("AC-1 AC-2 e2e-lock.mjs run refuses on a host whose fleet config bars heavy work, with 78 and the remote route", (t) => {
  const { run, ran } = fixture(t, "LOCAL_HEAVY_BARRED=1\n");
  const barred = run();
  assert.equal(barred.status, 78, barred.stderr);
  assert.match(barred.stderr, /LOCAL_HEAVY_BARRED=1 in config\.env bars heavy work on this machine; run it with fleet\.sh <orchDir> remote slot heavy/);
  assert.equal(existsSync(ran), false, "the command never started");
});

test("AC-1 AC-2 e2e-lock.mjs run reads the bar as fleet.sh does: the environment fills a key config.env leaves out", (t) => {
  const { run, ran } = fixture(t, "HEAVY_SLOTS=2\n");
  const barred = run({ LOCAL_HEAVY_BARRED: "1" });
  assert.equal(barred.status, 78, barred.stderr);
  assert.equal(existsSync(ran), false);
  // config.env is sourced over the environment, so its own value wins.
  const unbarred = fixture(t, "LOCAL_HEAVY_BARRED=0\n");
  const ran2 = unbarred.run({ LOCAL_HEAVY_BARRED: "1" });
  assert.equal(ran2.status, 0, ran2.stderr);
  assert.equal(existsSync(unbarred.ran), true);
});

test("AC-2 e2e-lock.mjs run runs normally on an unbarred host", (t) => {
  for (const config of [undefined, "LOCAL_HEAVY_BARRED=0\n", "LOCAL_HEAVY_BARRED=yes\n"]) {
    const { run, ran } = fixture(t, config);
    const result = run();
    assert.equal(result.status, 0, `${config}: ${result.stderr}`);
    assert.equal(existsSync(ran), true, String(config));
  }
});

test("AC-1 like fleet.sh, a fleet home with no active program stops e2e-lock.mjs run with exit 2 and its reason, starting nothing", (t) => {
  for (const config of ["LOCAL_HEAVY_BARRED=1\n", "HEAVY_SLOTS=2\n"]) {
    const { run, ran, home } = fixture(t, config);
    rmSync(path.join(home, "current"));
    const result = run();
    assert.equal(result.status, 2, `${config}: ${result.stderr}`);
    assert.match(result.stderr, /no active program in .*: start one with fleet-home\.mjs start <slug>/);
    assert.doesNotMatch(result.stderr, /^\s+at /m, "a reason, not a stack trace");
    assert.equal(existsSync(ran), false, config);
  }
});
