import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeCheckout, makeHome, runNode } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "commit-worktree.mjs");
const PLAN_GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), "local-plans.mjs");

function setup(t) {
  const fixture = makeHome("commit-worktree-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.root, "symphony-alpha");
  const { origin } = makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: { "apps/app/page.tsx": "one\n" } });
  return { ...fixture, checkout, origin };
}

function write(checkout, file, content) {
  const absolute = path.join(checkout, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function commitCount(checkout, home) {
  return Number(git(checkout, ["rev-list", "--count", "HEAD"], home));
}

function writeRecord(checkout, home, record) {
  const gitDir = git(checkout, ["rev-parse", "--absolute-git-dir"], home);
  writeFileSync(path.join(gitDir, "vibe-session.json"), `${JSON.stringify(record)}\n`);
}

test("ISS-14116 prepare-main-sync names the missing stdin context and supported publisher turn", (t) => {
  const { home, checkout } = setup(t);
  const result = runNode(SCRIPT, ["--worktree", checkout, "--prepare-main-sync"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.status, "BLOCKED");
  assert.match(result.json.error, /operation context on stdin is missing/);
  assert.match(result.json.error, /owned vibe worker record turn.*pipes the granted context/);
  assert.match(result.json.error, /do not run a plain git merge/);
  assert.doesNotMatch(result.json.error, /malformed JSON/);
});

test("commits the session's changes but never its local fixes or files that never belong in a commit", (t) => {
  const { home, checkout } = setup(t);
  writeRecord(checkout, home, { localFixes: [{ ticket: "ISS-1", paths: ["scripts/fix.sh", "tools/patched"] }] });
  write(checkout, "apps/app/page.tsx", "two\n");
  write(checkout, "packages/app/new.tsx", "new\n");
  write(checkout, "scripts/fix.sh", "local fix\n");
  write(checkout, "tools/patched/a.ts", "local fix\n");
  write(checkout, ".env.local", "SECRET=1\n");
  write(checkout, "apps/app/.env", "SECRET=2\n");
  write(checkout, ".control/run.json", "{}\n");

  const result = runNode(
    SCRIPT,
    ["--worktree", checkout, "--subject", "ISS-7: Add the new panel", "--body", "Screens: projects"],
    home
  );

  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.committed, true);
  assert.deepEqual(result.json.files, ["apps/app/page.tsx", "packages/app/new.tsx"]);
  assert.deepEqual(
    [...result.json.excluded].sort(),
    [".control/run.json", ".env.local", "apps/app/.env", "scripts/fix.sh", "tools/patched/a.ts"]
  );
  assert.equal(git(checkout, ["log", "-1", "--format=%s"], home), "ISS-7: Add the new panel");
  assert.equal(git(checkout, ["log", "-1", "--format=%b"], home), "Screens: projects");
  assert.equal(result.json.commit, git(checkout, ["rev-parse", "HEAD"], home));
  assert.equal(result.json.amended, false);
  const leftOver = git(checkout, ["status", "--porcelain", "--untracked-files=all"], home).split("\n").map((line) => line.slice(3));
  assert.deepEqual(leftOver.sort(), [".control/run.json", ".env.local", "apps/app/.env", "scripts/fix.sh", "tools/patched/a.ts"]);
});

test("a local fix an old record holds as a plain path stays out of the commit", (t) => {
  const { home, checkout } = setup(t);
  writeRecord(checkout, home, { localFixes: ["scripts/fix.sh"] });
  write(checkout, "scripts/fix.sh", "local fix\n");
  write(checkout, "apps/app/page.tsx", "two\n");
  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Change the page"], home);
  assert.deepEqual([result.json.files, result.json.excluded], [["apps/app/page.tsx"], ["scripts/fix.sh"]], JSON.stringify(result.json));
});

test("reports nothing to commit without creating a commit", (t) => {
  const { home, checkout } = setup(t);
  writeRecord(checkout, home, { localFixes: [{ ticket: "ISS-1", paths: ["scripts/fix.sh"] }] });
  write(checkout, "scripts/fix.sh", "local fix only\n");
  const before = commitCount(checkout, home);

  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Nothing"], home);

  assert.equal(result.status, 0);
  assert.equal(result.json.committed, false);
  assert.deepEqual(result.json.excluded, ["scripts/fix.sh"]);
  assert.equal(commitCount(checkout, home), before);
});

test('amends one unpushed commit after a pre-push repair and refuses a published head', t => {
  const { home, checkout } = setup(t);
  write(checkout, 'apps/app/page.tsx', 'candidate\n');
  const first = runNode(SCRIPT, ['--worktree', checkout, '--subject', 'ISS-7: Prepare the candidate'], home);
  assert.equal(first.status, 0, JSON.stringify(first.json));
  const count = commitCount(checkout, home);
  const firstHead = git(checkout, ['rev-parse', 'HEAD'], home);
  write(checkout, 'apps/app/page.tsx', 'pre-push repair\n');
  const amended = runNode(SCRIPT, ['--worktree', checkout, '--amend'], home);
  assert.equal(amended.status, 0, JSON.stringify(amended.json));
  assert.equal(amended.json.amended, true);
  assert.equal(commitCount(checkout, home), count, 'repair keeps one local commit');
  assert.notEqual(git(checkout, ['rev-parse', 'HEAD'], home), firstHead);
  git(checkout, ['push', '--quiet', 'origin', 'HEAD:refs/heads/published'], home);
  write(checkout, 'apps/app/page.tsx', 'too late\n');
  const refused = runNode(SCRIPT, ['--worktree', checkout, '--amend'], home);
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /published|remote/i);
});

test('amend fetches its upstream and refuses a head published from elsewhere', t => {
  const { home, checkout } = setup(t);
  write(checkout, 'apps/app/page.tsx', 'first local commit\n');
  assert.equal(runNode(SCRIPT, ['--worktree', checkout, '--subject', 'ISS-7: First'], home).status, 0);
  git(checkout, ['push', '--quiet', '-u', 'origin', 'HEAD:published'], home);
  write(checkout, 'apps/app/page.tsx', 'second local commit\n');
  assert.equal(runNode(SCRIPT, ['--worktree', checkout, '--subject', 'ISS-7: Second'], home).status, 0);
  const current = git(checkout, ['rev-parse', 'HEAD'], home);
  const staleTracking = git(checkout, ['rev-parse', 'refs/remotes/origin/published'], home);
  assert.notEqual(staleTracking, current);
  const origin = git(checkout, ['remote', 'get-url', 'origin'], home);
  git(checkout, ['push', '--quiet', 'origin', `${current}:refs/heads/external-transfer`], home);
  git(origin, ['update-ref', 'refs/heads/published', current], home);
  git(origin, ['update-ref', '-d', 'refs/heads/external-transfer'], home);
  git(checkout, ['update-ref', '-d', 'refs/remotes/origin/external-transfer'], home);
  write(checkout, 'apps/app/page.tsx', 'repair after external push\n');
  const refused = runNode(SCRIPT, ['--worktree', checkout, '--amend'], home);
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /published|remote/i);
  assert.equal(git(checkout, ['rev-parse', 'HEAD'], home), current);
});

test('amend without an upstream refuses a head retained by a local remote-tracking ref', t => {
  const { home, checkout, origin } = setup(t);
  write(checkout, 'apps/app/page.tsx', 'published without upstream\n');
  assert.equal(runNode(SCRIPT, ['--worktree', checkout, '--subject', 'ISS-7: Publish'], home).status, 0);
  const published = git(checkout, ['rev-parse', 'HEAD'], home);
  git(checkout, ['branch', '--unset-upstream'], home);
  git(checkout, ['push', '--quiet', 'origin', 'HEAD:refs/heads/published'], home);
  assert.equal(git(checkout, ['rev-parse', 'refs/remotes/origin/published'], home), published);
  git(origin, ['update-ref', '-d', 'refs/heads/published'], home);
  write(checkout, 'apps/app/page.tsx', 'unsafe rewrite\n');

  const refused = runNode(SCRIPT, ['--worktree', checkout, '--amend'], home);

  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /published|remote/i);
  assert.equal(git(checkout, ['rev-parse', 'HEAD'], home), published);
});

test('amend without an upstream fetches remote descendants before allowing a rewrite', t => {
  const { root, home, checkout, origin } = setup(t);
  write(checkout, 'apps/app/page.tsx', 'published ancestor\n');
  assert.equal(runNode(SCRIPT, ['--worktree', checkout, '--subject', 'ISS-7: Publish'], home).status, 0);
  const published = git(checkout, ['rev-parse', 'HEAD'], home);
  git(checkout, ['branch', '--unset-upstream'], home);
  git(checkout, ['push', '--quiet', 'origin', 'HEAD:refs/heads/published'], home);

  const other = path.join(root, 'other');
  git(root, ['clone', '--quiet', origin, other], home);
  git(other, ['checkout', '--quiet', '-b', 'published', 'origin/published'], home);
  write(other, 'apps/app/page.tsx', 'remote descendant\n');
  git(other, ['add', '-A'], home);
  git(other, ['commit', '--quiet', '-m', 'remote descendant'], home);
  git(other, ['push', '--quiet', 'origin', 'HEAD:refs/heads/published'], home);
  git(checkout, ['update-ref', '-d', 'refs/remotes/origin/published'], home);
  write(checkout, 'apps/app/page.tsx', 'unsafe ancestor rewrite\n');

  const refused = runNode(SCRIPT, ['--worktree', checkout, '--amend'], home);

  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /published|remote/i);
  assert.equal(git(checkout, ['rev-parse', 'HEAD'], home), published);
});

test("local plans stay in the worktree even when staged, without excluding other artifacts", (t) => {
  const { home, checkout } = setup(t);
  const plan = ".closedloop-ai/vibe-plans/request-1.md";
  const other = ".closedloop-ai/published-evidence.md";
  write(checkout, plan, "private implementation plan\n");
  write(checkout, other, "ordinary deliverable\n");
  write(checkout, "apps/app/page.tsx", "changed\n");
  git(checkout, ["add", plan], home);
  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Finish the feature"], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(result.json.excluded, [plan]);
  assert.deepEqual(result.json.files, [other, "apps/app/page.tsx"]);
  assert.equal(git(checkout, ["ls-tree", "-r", "--name-only", "HEAD", "--", plan], home), "");
  assert.equal(git(checkout, ["status", "--porcelain", "--", plan], home), `?? ${plan}`);
});

test("a plan already in HEAD warns on another commit and still blocks the publication guard", (t) => {
  const { home, checkout } = setup(t);
  const plan = ".closedloop-ai/vibe-plans/request-1.md";
  write(checkout, plan, "private plan\n");
  git(checkout, ["add", plan], home);
  git(checkout, ["commit", "-m", "Fixture: accidentally committed local plan"], home);
  write(checkout, "apps/app/page.tsx", "changed\n");
  const before = commitCount(checkout, home);
  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Finish the feature"], home);
  // Deliberate expectation change (operator ruling 2026-12-11, vibe never blocks work): the commit warns, records and proceeds.
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning \[LOCAL_PLANS_COMMITTED\]: local technical plans are already committed: \.closedloop-ai\/vibe-plans\/request-1\.md/);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY .*"code":"LOCAL_PLANS_COMMITTED"/m);
  const gitDir = git(checkout, ["rev-parse", "--absolute-git-dir"], home);
  assert.equal(JSON.parse(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8")).code, "LOCAL_PLANS_COMMITTED");
  assert.equal(commitCount(checkout, home), before + 1);
  assert.equal(git(checkout, ["diff", "--cached", "--name-only"], home), "");
  const guard = runNode(PLAN_GUARD, ["--worktree", checkout], home);
  assert.equal(guard.status, 1);
  assert.deepEqual(guard.json.committedLocalPlans, [plan]);
});

test("the publication guard executes through a symlink instead of silently succeeding", (t) => {
  const { root, home, checkout } = setup(t);
  const link = path.join(root, "linked-plan-guard.mjs");
  symlinkSync(PLAN_GUARD, link);
  const clean = runNode(link, ["--worktree", checkout], home);
  assert.equal(clean.status, 0);
  assert.deepEqual(clean.json, { ok: true, committedLocalPlans: [] });
  const plan = ".closedloop-ai/vibe-plans/request-1.md";
  write(checkout, plan, "private plan\n");
  git(checkout, ["add", plan], home);
  git(checkout, ["commit", "-m", "Fixture: tracked plan"], home);
  const unsafe = runNode(link, ["--worktree", checkout], home);
  assert.equal(unsafe.status, 1);
  assert.deepEqual(unsafe.json, { ok: false, committedLocalPlans: [plan] });
});

test("refuses a missing, multi-line, or over-long subject and commits nothing", (t) => {
  const { home, checkout } = setup(t);
  write(checkout, "apps/app/page.tsx", "changed\n");
  const before = commitCount(checkout, home);

  const cases = [
    [[], /--subject is required/],
    [["--subject", "ISS-7: One\nTwo"], /must be one line/],
    [["--subject", `ISS-7: ${"x".repeat(70)}`], /at most 72 characters/],
  ];
  for (const [args, message] of cases) {
    const result = runNode(SCRIPT, ["--worktree", checkout, ...args], home);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.json.ok, false);
    assert.match(result.json.error, message);
  }
  assert.equal(commitCount(checkout, home), before);
});

test("runs the repository's commit hook and reports its output when it refuses", (t) => {
  const { root, home, checkout } = setup(t);
  const hooks = path.join(root, "hooks");
  mkdirSync(hooks);
  const hook = path.join(hooks, "pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho 'typecheck failed: apps/app/page.tsx'\nexit 1\n");
  chmodSync(hook, 0o755);
  git(checkout, ["config", "core.hooksPath", hooks], home);
  write(checkout, "apps/app/page.tsx", "broken\n");
  const before = commitCount(checkout, home);

  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Break it"], home);

  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false);
  assert.match(result.json.error, /refused \(exit 1\); nothing was committed/);
  assert.match(result.json.error, /typecheck failed: apps\/app\/page\.tsx/);
  assert.equal(commitCount(checkout, home), before);
});

test("concludes a merge a worker staged without committing", (t) => {
  const { home, checkout } = setup(t);
  git(checkout, ["checkout", "-q", "-b", "fix/seed"], home);
  write(checkout, "apps/api/seed.ts", "seed\n");
  git(checkout, ["add", "-A"], home);
  git(checkout, ["commit", "-q", "-m", "Seed change"], home);
  git(checkout, ["checkout", "-q", "main"], home);
  write(checkout, "README.md", "main moved\n");
  git(checkout, ["commit", "-q", "-am", "Main change"], home);
  git(checkout, ["checkout", "-q", "fix/seed"], home);
  git(checkout, ["merge", "--no-commit", "--no-ff", "main"], home);

  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "Merge main into fix/seed"], home);

  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.committed, true);
  assert.equal(result.json.merge, true);
  assert.equal(git(checkout, ["rev-list", "--parents", "-n", "1", "HEAD"], home).split(" ").length, 3);
});

test("concludes an origin/main merge staged by the no-grant fallback", (t) => {
  const { home, checkout } = setup(t);
  git(checkout, ["checkout", "-q", "-b", "fix/fallback"], home);
  write(checkout, "apps/api/fallback.ts", "fallback\n");
  git(checkout, ["add", "-A"], home);
  git(checkout, ["commit", "-q", "-m", "Fallback change"], home);
  git(checkout, ["checkout", "-q", "main"], home);
  write(checkout, "README.md", "origin moved\n");
  git(checkout, ["commit", "-q", "-am", "Origin change"], home);
  git(checkout, ["branch", "-f", "origin/main", "main"], home);
  git(checkout, ["checkout", "-q", "fix/fallback"], home);
  git(checkout, ["merge", "--no-commit", "--no-ff", "origin/main"], home);

  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "Merge origin/main into fix/fallback"], home);

  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.committed, true);
  assert.equal(result.json.merge, true);
  assert.equal(git(checkout, ["rev-list", "--parents", "-n", "1", "HEAD"], home).split(" ").length, 3);
});

/** A branch merging a main that changed `files`, staged and not committed, with `localFixes` on the session record. */
function mergeOver(t, { branch, main, localFixes }) {
  const { home, checkout } = setup(t);
  const save = (files, message) => {
    for (const [file, content] of Object.entries(files)) write(checkout, file, content);
    git(checkout, ["add", "-A"], home);
    git(checkout, ["commit", "-q", "-m", message], home);
  };
  save({ "tools/patched/a.ts": "one\n", "scripts/fix.sh": "one\n" }, "Start");
  git(checkout, ["checkout", "-q", "-b", "fix/merge"], home);
  save(branch, "Branch change");
  git(checkout, ["checkout", "-q", "main"], home);
  save(main, "Main change");
  git(checkout, ["checkout", "-q", "fix/merge"], home);
  writeRecord(checkout, home, { localFixes });
  const merge = () => git(checkout, ["merge", "--no-commit", "--no-ff", "main"], home);
  const commit = () => runNode(SCRIPT, ["--worktree", checkout, "--subject", "Merge main into fix/merge"], home);
  return { home, checkout, merge, commit, committed: (file) => git(checkout, ["show", `HEAD:${file}`], home) };
}

test("a merge keeps main's change to a recorded local fix and leaves out only what the fix adds", (t) => {
  const f = mergeOver(t, { branch: { "apps/api/new.ts": "new\n" }, main: { "tools/patched/a.ts": "main\n", "tools/patched/b.ts": "main\n", "scripts/fix.sh": "main\n" },
    localFixes: [{ ticket: "ISS-1", paths: ["tools/patched", "scripts/fix.sh"] }] });
  f.merge();
  write(f.checkout, "scripts/fix.sh", "local fix\n");
  write(f.checkout, "tools/patched/c.ts", "local fix\n");
  const result = f.commit();
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(["tools/patched/a.ts", "tools/patched/b.ts", "scripts/fix.sh"].map(f.committed), ["main", "main", "main"]);
  assert.deepEqual(result.json.excluded, ["scripts/fix.sh", "tools/patched/c.ts"], "main's own changes are not reported as left out");
  assert.equal(readFileSync(path.join(f.checkout, "scripts/fix.sh"), "utf8"), "local fix\n", "the fix stays on disk");
});

test("a merge conflict in a recorded local fix keeps the resolution", (t) => {
  const f = mergeOver(t, { branch: { "scripts/fix.sh": "branch\n" }, main: { "scripts/fix.sh": "main\n" }, localFixes: [{ ticket: "ISS-1", paths: ["scripts/fix.sh"] }] });
  assert.throws(f.merge);
  write(f.checkout, "scripts/fix.sh", "branch and main\n");
  const result = f.commit();
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(f.committed("scripts/fix.sh"), "branch and main", "neither side's change is dropped");
});

test("a recorded local fix moved to another name keeps its committed file", (t) => {
  const { home, checkout } = setup(t);
  writeRecord(checkout, home, { localFixes: [{ ticket: "ISS-1", paths: ["apps/app/page.tsx"] }] });
  git(checkout, ["mv", "apps/app/page.tsx", "apps/app/moved.tsx"], home);
  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Move the page"], home);
  assert.deepEqual([result.json.files, result.json.excluded], [["apps/app/moved.tsx"], ["apps/app/page.tsx"]], JSON.stringify(result.json));
  assert.equal(git(checkout, ["show", "HEAD:apps/app/page.tsx"], home), "one");
});

// A person's own untracked files (17 `.agents` skill files) once held a
// session's commit for 1 h 37 min, because the script staged everything and
// had no way to leave them out (2026-10-26).
test("--exclude leaves a person's own untracked files out of the commit and in the worktree", (t) => {
  const { home, checkout } = setup(t);
  write(checkout, "apps/app/page.tsx", "two\n");
  write(checkout, ".agents/skills/mine/SKILL.md", "theirs\n");
  write(checkout, ".agents/skills/other/SKILL.md", "theirs\n");
  write(checkout, "notes.md", "theirs\n");
  const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Change the page", "--exclude", ".agents/skills", "--exclude", "notes.md"], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(result.json.files, ["apps/app/page.tsx"]);
  assert.deepEqual([...result.json.excluded].sort(), [".agents/skills/mine/SKILL.md", ".agents/skills/other/SKILL.md", "notes.md"]);
  const leftOver = git(checkout, ["status", "--porcelain", "--untracked-files=all"], home).split("\n").map((line) => line.slice(3)).sort();
  assert.deepEqual(leftOver, [".agents/skills/mine/SKILL.md", ".agents/skills/other/SKILL.md", "notes.md"]);
});

test("--exclude never drops the session's tracked changes and refuses a path that names no untracked file", (t) => {
  const { home, checkout } = setup(t);
  write(checkout, "apps/app/page.tsx", "two\n");
  for (const exclude of ["apps/app/page.tsx", "missing/dir"]) {
    const before = commitCount(checkout, home);
    const result = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-7: Change the page", "--exclude", exclude], home);
    assert.equal(result.status, 1, exclude);
    assert.match(result.json.error, /--exclude .* names no untracked file/, exclude);
    assert.equal(commitCount(checkout, home), before, exclude);
    assert.equal(git(checkout, ["diff", "--cached", "--name-only"], home), "", `${exclude}: nothing is left staged`);
  }
});

test("on a seed refresh branch the commit runs the seed walk guard and refuses a product file before committing", (t) => {
  const { home, checkout } = setup(t);
  git(checkout, ["checkout", "-q", "-b", "fix/iss-123-vibe-seed"], home);
  write(checkout, "apps/app/page.tsx", "two\n");
  const before = commitCount(checkout, home);
  const refused = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-123: Refresh the seed"], home);
  assert.notEqual(refused.status, 0);
  assert.match(JSON.stringify(refused.json), /seed refresh cannot edit product, FEATURE_MAP or unrelated paths: apps\/app\/page\.tsx/);
  assert.equal(commitCount(checkout, home), before, "nothing was committed");
  git(checkout, ["checkout", "-q", "-b", "fix/other-work"], home);
  const ordinary = runNode(SCRIPT, ["--worktree", checkout, "--subject", "ISS-124: Ordinary change"], home);
  assert.equal(ordinary.status, 0, JSON.stringify(ordinary.json));
});

test("a message-only amend runs the normal hooks on the same unpushed session tree", t => {
  const { home, checkout } = setup(t);
  const branch = git(checkout, ["branch", "--show-current"], home);
  writeRecord(checkout, home, { slug: "message-amend", branch });
  write(checkout, "apps/app/page.tsx", "new page\n");
  assert.equal(runNode(SCRIPT, ["--worktree", checkout, "--subject", "First message"], home).status, 0);
  const tree = git(checkout, ["rev-parse", "HEAD^{tree}"], home);
  const gd = git(checkout, ["rev-parse", "--absolute-git-dir"], home);
  const hook = path.join(gd, "hooks", "commit-msg");
  writeFileSync(hook, "#!/bin/sh\ncp \"$1\" \"$(git rev-parse --absolute-git-dir)/hook-message\"\n", { mode: 0o755 });
  const result = runNode(SCRIPT, ["--worktree", checkout, "--amend", "--subject", "Better message", "--body", "Reason"], home);
  assert.equal(result.json.amended, true, JSON.stringify(result.json));
  assert.equal(git(checkout, ["rev-parse", "HEAD^{tree}"], home), tree);
  assert.equal(git(checkout, ["log", "-1", "--format=%B"], home).trim(), "Better message\n\nReason");
  assert.match(readFileSync(path.join(gd, "hook-message"), "utf8"), /Better message/);
});
