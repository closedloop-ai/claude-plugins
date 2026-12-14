import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { committedLocalPlans, knownLocalPlanPrefixes, localPlanPaths, localPlanPrefix } from "./local-plans.mjs";
import { copyVibe, isolatedVibeEnvironment, PROVIDER_BINDING } from "./test-fixtures.mjs";
import { recordWorkerScope } from "../../../lib/vibe/scripts/worker-scope.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "local-plans.mjs");

function repo(t) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-local-plans-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "vibe/plans");
  writeFileSync(path.join(root, "README.md"), "x\n");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "base");
  return { root, git };
}

test("plans live in the private git directory without a provider recipe, and in its folder with one", (t) => {
  const { root } = repo(t);
  assert.equal(localPlanPrefix(null), null);
  const generic = localPlanPaths(root, { requestId: "first", binding: null });
  assert.equal(generic.inWorktree, false);
  assert.equal(generic.plan, path.join(realpathSync(root), ".git", "vibe", path.basename(root), "plans", "first.md"));
  const session = path.join(root, ".claude", "worktrees", "vibe-one");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "vibe/one", session]);
  const fromWorktree = localPlanPaths(session, { requestId: "first", binding: null });
  assert.equal(fromWorktree.root, path.join(realpathSync(root), ".git", "vibe", "vibe-one"),
    "a session worktree's plans are in the common git dir, so removing the worktree keeps them");
  assert.equal(localPlanPrefix(PROVIDER_BINDING), ".closedloop-ai/vibe-plans/");
  assert.equal(localPlanPaths(root, { binding: PROVIDER_BINDING }).inWorktree, true);
});

test("the plan folder of the provider vibe carries is known, bound or not, and a committed plan there blocks publication", (t) => {
  const { root, git } = repo(t);
  // This checkout's plugins/vibe carries no provider, but the ClosedLoop build beside it does: its folder is known unbound.
  assert.deepEqual(knownLocalPlanPrefixes(null), [".closedloop-ai/vibe-plans/"]);
  assert.deepEqual(knownLocalPlanPrefixes({ state: "none" }), [".closedloop-ai/vibe-plans/"]);
  assert.deepEqual(knownLocalPlanPrefixes(PROVIDER_BINDING), [".closedloop-ai/vibe-plans/"]);
  const built = copyVibe(path.join(root, ".git", "built"), { provider: true });
  mkdirSync(path.join(root, ".closedloop-ai", "vibe-plans"), { recursive: true });
  writeFileSync(path.join(root, ".closedloop-ai", "vibe-plans", "plan.md"), "plan\n");
  git("add", "-f", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "plan");
  assert.deepEqual(committedLocalPlans((args) => git(...args), ".closedloop-ai/vibe-plans/"), [".closedloop-ai/vibe-plans/plan.md"]);
  const check = (() => {
    try {
      return { status: 0, out: execFileSync(process.execPath, [path.join(built, "skills", "vibe", "scripts", "local-plans.mjs"), "--worktree", root], { encoding: "utf8",
        env: { ...process.env, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } }) };
    } catch (error) { return { status: error.status, out: error.stdout }; }
  })();
  assert.equal(check.status, 1, "a session with nothing bound still refuses the committed plan");
  assert.deepEqual(JSON.parse(check.out).committedLocalPlans, [".closedloop-ai/vibe-plans/plan.md"]);
});

test("the script stops with exit 4 and the reason and fix when its session's bound provider is gone", (t) => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "local-plans-broken-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = path.join(home, "wt");
  execFileSync("git", ["init", "-q", worktree]);
  writeFileSync(path.join(worktree, ".git", "vibe-session.json"), JSON.stringify({ worktree, branch: "vibe/broken",
    provider: { state: "bound", name: "acme-provider", root: path.join(home, "gone"), capabilities: ["plans", "tickets", "recipes"] } }));
  const env = { ...process.env, HOME: home };
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) Reflect.deleteProperty(env, key);
  const run = spawnSync(process.execPath, [SCRIPT, "--worktree", worktree], { encoding: "utf8", env });
  assert.equal(run.status, 4, run.stdout + run.stderr);
  assert.match(JSON.parse(run.stdout).error, /acme-provider this session is bound to is no longer installed.*Fix: reinstall or update the acme-provider plugin/);
});

test("AC-3 AC-4: the write command stores exactly the session's own table and plan at the reported paths and refuses anything else", (t) => {
  const { root } = repo(t);
  const session = path.join(root, ".claude", "worktrees", "vibe-one");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "vibe/one", session]);
  const source = path.join(root, "draft.md");
  writeFileSync(source, "# table\n");
  const write = (...args) => spawnSync(process.execPath, [SCRIPT, "--worktree", session, "write", "--from", source, ...args],
    { cwd: session, encoding: "utf8", env: isolatedVibeEnvironment(root) });
  const foreign = spawnSync(process.execPath, [SCRIPT, "--worktree", session, "write", "--from", source, "--kind", "decision-table"],
    { cwd: root, encoding: "utf8" });
  assert.match(JSON.parse(foreign.stdout).error, /must name this session's own worktree/);
  const paths = localPlanPaths(session, { requestId: "req-1", binding: null });
  const table = write("--kind", "decision-table");
  assert.equal(table.status, 0, table.stdout + table.stderr);
  assert.deepEqual(JSON.parse(table.stdout), { ok: true, written: paths.decisionTable });
  assert.equal(readFileSync(paths.decisionTable, "utf8"), "# table\n");
  writeFileSync(source, "# plan\n");
  const plan = write("--kind", "plan", "--request-id", "req-1");
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  assert.equal(readFileSync(paths.plan, "utf8"), "# plan\n");
  writeFileSync(source, "# plan v2\n");
  assert.equal(write("--kind", "plan", "--request-id", "req-1").status, 0, "an existing own plan is replaced");
  assert.equal(readFileSync(paths.plan, "utf8"), "# plan v2\n");
  const refused = (args, pattern) => {
    const result = write(...args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(JSON.parse(result.stdout).error, pattern);
  };
  refused(["--kind", "config"], /--kind must be decision-table or plan/);
  refused(["--kind", "plan"], /a plan needs --request-id/);
  refused(["--kind", "plan", "--request-id", "../hooks/pre-commit"], /is not a request id/);
  refused(["--kind", "plan", "--request-id", "req-1", "--path", path.join(root, ".git", "config")], /Unknown option/);
  // A symlink at the plan path never redirects the write outside the session's own files.
  rmSync(paths.plan);
  symlinkSync(path.join(root, ".git", "config"), paths.plan);
  refused(["--kind", "plan", "--request-id", "req-1"], /is not a regular file/);
  assert.doesNotMatch(readFileSync(path.join(root, ".git", "config"), "utf8"), /plan v2/);
});

test("the append command adds a section for the session to its change log and refuses a worktree with no session", (t) => {
  const { root } = repo(t);
  const session = path.join(root, ".claude", "worktrees", "vibe-one");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "vibe/one", session]);
  const gitDir = execFileSync("git", ["-C", session, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const changeLog = path.join(gitDir, "vibe-changes.md");
  const source = path.join(root, "entry.md");
  writeFileSync(source, "Control: first\n");
  const append = () => spawnSync(process.execPath, [SCRIPT, "append", "--worktree", session, "--from", source],
    { cwd: session, encoding: "utf8", env: isolatedVibeEnvironment(root) });
  const missing = append();
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(JSON.parse(missing.stdout).error, /has no vibe session/);
  assert.equal(existsSync(changeLog), false, "nothing is written for a worktree with no session");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ worktree: session, branch: "vibe/one", slug: "vibe-one" }));
  writeFileSync(changeLog, "Earlier line");
  const first = append();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, written: changeLog });
  writeFileSync(source, "Feature map: none\n");
  assert.equal(append().status, 0);
  assert.match(readFileSync(changeLog, "utf8"),
    /^Earlier line\n\n## vibe-one \d{4}-\d\d-\d\dT[\d:.]+Z\n\nControl: first\n\n## vibe-one \d{4}-\d\d-\d\dT[\d:.]+Z\n\nFeature map: none\n$/);
  const foreign = spawnSync(process.execPath, [SCRIPT, "append", "--worktree", session, "--from", source], { cwd: root, encoding: "utf8" });
  assert.match(JSON.parse(foreign.stdout).error, /local-plans.mjs append must name this session's own worktree/);
});

test("AC-4: the write command refuses a recorded conversation of another session, however the script is reached", (t) => {
  const { root } = repo(t);
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe-local-plans-home-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session = (slug, record) => {
    const worktree = path.join(root, ".claude", "worktrees", `vibe-${slug}`);
    execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", `vibe/${slug}`, worktree]);
    const gitDir = path.join(root, ".git", "worktrees", `vibe-${slug}`);
    writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ slug, ...record }));
    return { worktree, gitDir, table: localPlanPaths(worktree, { binding: null }).decisionTable };
  };
  const own = session("own", { pluginVersion: { conversation: "own-lead" }, codexSessions: { orchestrators: [{ id: "shared-lead" }], subagents: [{ id: "own-subagent" }] } });
  const other = session("other", { pluginVersion: { conversation: "other-lead" }, codexSessions: { orchestrators: [{ id: "shared-lead" }], subagents: [] },
    claudeSessions: { orchestrators: [{ id: "other-claude-lead" }] } });
  writeFileSync(path.join(own.gitDir, "vibe-writer.json"), JSON.stringify({ workerId: "own-native-writer" }));
  writeFileSync(path.join(other.gitDir, "vibe-writer.json"), JSON.stringify({ workerId: "other-native-writer" }));
  recordWorkerScope("own-launched", own.worktree, home);
  recordWorkerScope("other-launched", other.worktree, home);
  recordWorkerScope("gone-launched", path.join(root, "gone"), home);
  // A fleet thread starts in the owning checkout, before its session's worktree exists.
  recordWorkerScope("checkout-launched", root, home);
  const source = path.join(home, "draft.md");
  writeFileSync(source, "# table\n");
  const write = (conversation, { script = SCRIPT, cwd = own.worktree, worktree = own.worktree } = {}) =>
    spawnSync(process.execPath, [script, "write", "--worktree", worktree, "--kind", "decision-table", "--from", source],
      { cwd, encoding: "utf8", env: { ...isolatedVibeEnvironment(home), CLAUDE_CODE_SESSION_ID: conversation } });
  const linked = path.join(home, "linked.mjs");
  symlinkSync(SCRIPT, linked);
  const copy = copyVibe(path.join(home, "copy"));
  const copied = path.join(copy, "skills", "vibe", "scripts", "renamed.mjs");
  copyFileSync(SCRIPT, copied);
  const routes = { direct: {}, cd: { worktree: "." }, symlink: { script: linked }, "copied name": { script: copied } };
  // Only a case-insensitive disk runs the script under another spelling.
  const spelled = path.join(path.dirname(SCRIPT), "LOCAL-PLANS.mjs");
  if (existsSync(spelled)) routes.case = { script: spelled };
  for (const [name, route] of Object.entries(routes)) {
    for (const conversation of ["other-launched", "other-native-writer", "other-lead", "other-claude-lead", "gone-launched"]) {
      const refused = write(conversation, route);
      assert.notEqual(refused.status, 0, `${name} ${conversation}`);
      assert.match(refused.stdout, /conversation .* belongs to another session/, `${name} ${conversation}`);
      assert.equal(existsSync(own.table), false, `${name} ${conversation}`);
    }
  }
  for (const conversation of ["own-launched", "own-native-writer", "own-lead", "own-subagent", "shared-lead", "checkout-launched", "unrecorded", ""]) {
    const admitted = write(conversation);
    assert.equal(admitted.status, 0, conversation + admitted.stdout + admitted.stderr);
    rmSync(own.table);
  }
  assert.equal(write("", { cwd: root }).status, 1, "with no conversation the working directory still decides");
});
