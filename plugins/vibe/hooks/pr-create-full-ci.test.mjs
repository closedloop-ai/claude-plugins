// PR create refuses any head in scope, vibe or not, until every declared CI workflow job ran on it in full (full-ci-check.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { prCreateGuard } from "./pr-create-guard.mjs";
import { recordHookSkill } from "./hook-session-scope.mjs";
import { ciRepository, recordLanes } from "../lib/handoff/scripts/full-ci-fixture.mjs";
import { passingPnpmPath } from "../skills/vibe/scripts/test-fixtures.mjs";
import { REFUSING_CHECKS } from "../lib/handoff/scripts/refusing-checks.mjs";

const FULL_CI = fileURLToPath(new URL("../lib/handoff/scripts/full-ci-check.mjs", import.meta.url));
const LANES = fileURLToPath(new URL("../skills/vibe/scripts/pre-pr-lanes.mjs", import.meta.url));

test("class B: a plain worker's PR from a fleet conversation is refused until every CI job ran in full on its head", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "pr-full-ci-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  recordHookSkill("fleet-ci", "vibe:fleet-orchestrator", home);
  const r = ciRepository(t);
  const body = path.join(home, "body.md");
  writeFileSync(body, "Ran the focused test files.\n");
  const create = (command) => prCreateGuard({ cwd: r.worktree, session_id: "fleet-ci", transcript_path: null, tool_input: { command } }, home);
  r.record(["node --test plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs"]);
  const refused = create(`gh pr create --base main --body-file ${body}`);
  assert.equal(refused?.decision, "deny");
  assert.match(refused.reason, /gh pr create refused: every CI workflow job runs in full on the exact head before a pull request, and 2 have no witnessed passing run of [0-9a-f]{12}: plugin-version-bump, node-tests/);
  assert.match(create(`gh pr create --base main --head feat/cloud-scale --body-file ${body}`)?.reason ?? "", /plugin-version-bump, node-tests/, "a named head reads the same records");
  assert.equal(prCreateGuard({ cwd: r.worktree, session_id: "unscoped", transcript_path: null, tool_input: { command: "gh pr create --fill" } }, home), null,
    "a conversation with no vibe skill is not in the guard's scope");
  r.record(r.lanes.map(({ command }) => command));
  assert.equal(create(`gh pr create --base main --body-file ${body}`), null, "every job ran on the head's tree");
});

function packagePr(t) {
  const home = mkdtempSync(path.join(tmpdir(), "pr-package-lanes-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  recordHookSkill("fleet-lanes", "vibe:fleet-orchestrator", home);
  const r = ciRepository(t, { declared: false });
  mkdirSync(path.join(r.worktree, "apps/api"), { recursive: true });
  writeFileSync(path.join(r.worktree, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  writeFileSync(path.join(r.worktree, "turbo.json"), '{"tasks":{"test":{}}}\n');
  writeFileSync(path.join(r.worktree, "apps/api/package.json"), JSON.stringify({ name: "api", scripts: {
    test: "vitest run", "test:compatibility": "vitest run --config vitest.config.compatibility.mts",
  } }));
  r.git("add", ".");
  r.git("commit", "-qm", "declare workspace");
  const base = r.git("rev-parse", "HEAD");
  r.git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(path.join(r.worktree, "apps/api/api.ts"), "export const changed = 1;\n");
  r.git("add", ".");
  r.git("commit", "-qm", "change API");
  const head = () => r.git("rev-parse", "HEAD");
  const record = (commands, extra) => recordLanes(r.worktree, head(), commands, extra);
  const guard = (command) => prCreateGuard({ cwd: r.worktree, session_id: "fleet-lanes", transcript_path: null,
    tool_input: { command } }, home);
  const env = { ...process.env, HOME: home, PATH: passingPnpmPath(home), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
  const run = (script, ...args) => spawnSync(process.execPath, [script, ...args, "--worktree", r.worktree], { encoding: "utf8", env });
  const report = run(FULL_CI, "report");
  const runWhole = (...commands) => {
    assert.equal(report.status, 1, report.stderr);
    const file = /^REPORT (.+)$/m.exec(report.stdout)[1];
    for (const command of commands) {
      const result = run(LANES, "run", "--report", file, "--head", head(), "--command", command);
      assert.equal(result.status, 0, result.stderr + result.stdout);
    }
  };
  return { ...r, base, head, record, guard, run, runWhole };
}

const FULL_TEST = "pnpm turbo run test --filter=api --force";
const COMPATIBILITY = "pnpm --filter=api test:compatibility";

test("a new PR needs the full Turbo task and compatibility command for a touched package", (t) => {
  const r = packagePr(t);
  r.record(["pnpm --filter api exec vitest run changed.test.ts"]);
  assert.match(r.guard("gh pr create --fill")?.reason ?? "", /pnpm turbo run test --filter=api.*pnpm --filter=api test:compatibility/);
  r.runWhole(FULL_TEST);
  assert.match(r.guard("gh pr create --fill")?.reason ?? "", /test:compatibility/);
  r.runWhole(COMPATIBILITY);
  assert.equal(r.guard("gh pr create --fill"), null);
  const file = path.join(r.git("rev-parse", "--absolute-git-dir"), "vibe-lane-results.json");
  const records = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(records.map((record) => record.command === FULL_TEST
    ? { ...record, targeted: { specs: ["changed.test.ts"] } } : record)));
  assert.match(r.guard("gh pr create --fill")?.reason ?? "", /pnpm turbo run test --filter=api/);
});

test("a later origin/main invalidates lane evidence even when the merged head has the same tree", (t) => {
  const r = packagePr(t);
  r.runWhole(FULL_TEST, COMPATIBILITY);
  const oldHead = r.head();
  const main = r.git("commit-tree", r.git("rev-parse", `${r.base}^{tree}`), "-p", r.base, "-m", "later main");
  r.git("update-ref", "refs/remotes/origin/main", main);
  assert.match(r.guard("gh pr create --fill")?.reason ?? "", /origin\/main/);
  assert.equal(r.guard("git push origin HEAD"), null);
  r.git("merge", "--no-edit", main);
  assert.equal(r.git("rev-parse", "HEAD^{tree}"), r.git("rev-parse", `${oldHead}^{tree}`));
  assert.match(r.guard("gh pr create --fill")?.reason ?? "", /pnpm turbo run test --filter=api/);
  r.runWhole(FULL_TEST, COMPATIBILITY);
  assert.equal(r.guard("gh pr create --fill"), null);
});

test("in-flight lane checks warn without changing the focused check verdict", (t) => {
  const r = packagePr(t);
  // Keep the report outside the worktree so it cannot affect the witnessed source.
  const focused = "pnpm --filter api exec vitest run changed.test.ts";
  const file = path.join(r.git("rev-parse", "--absolute-git-dir"), "focused.txt");
  writeFileSync(file, `    ${focused}\n`);
  const run = r.run(LANES, "run", "--command", focused, "--head", r.head(), "--report", file);
  assert.equal(run.status, 0, run.stderr);
  const check = r.run(LANES, "check", "--report", file);
  assert.equal(check.status, 0, check.stderr + check.stdout);
  assert.match(check.stdout, /^CI-NOT-RUN .*needs witnessed whole package lanes:/m);
  const input = { worktree: r.worktree, head: r.head() };
  assert.deepEqual(REFUSING_CHECKS.fullCiProblem.replay({ ...input, pushed: [r.head()] }), []);
  assert.match(REFUSING_CHECKS.fullCiProblem.replay(input)[0], /needs witnessed whole package lanes/);
});

test("a fetched remote-only head cannot bypass new-PR checks from a plain fleet checkout", (t) => {
  const r = packagePr(t);
  r.git("update-ref", "refs/remotes/origin/remote-only-topic", r.head());
  assert.match(r.guard("gh pr create --head remote-only-topic --fill")?.reason ?? "", /needs witnessed whole package lanes/);
});
