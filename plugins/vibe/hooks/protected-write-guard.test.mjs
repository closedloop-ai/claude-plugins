import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), "protected-write-guard.mjs");

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), "vibe-protected-write-"));
  const worktree = path.join(base, "worktree");
  mkdirSync(path.join(worktree, ".claude", "skills"), { recursive: true });
  mkdirSync(path.join(worktree, ".claude", "commands"), { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, worktree };
}

function run(worktree, hook_event_name, tool_name, tool_input) {
  return spawnSync(process.execPath, [hook, worktree], {
    input: JSON.stringify({ hook_event_name, tool_name, tool_input, cwd: worktree }),
    encoding: "utf8",
    timeout: 3000,
  });
}

function decision(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("PermissionRequest allows native Edit and Write only below the two canonical roots", (t) => {
  const { worktree } = fixture(t);
  for (const root of ["skills", "commands"]) {
    for (const tool of ["Edit", "Write"]) {
      const file_path = path.join(worktree, ".claude", root, "new.md");
      assert.equal(decision(run(worktree, "PermissionRequest", tool, { file_path }))?.decision?.behavior, "allow");
      assert.equal(decision(run(worktree, "PreToolUse", tool, { file_path })), null);
    }
  }
});

test("native protected writes deny other roots, traversal, siblings, and symlink escapes", (t) => {
  const { base, worktree } = fixture(t);
  symlinkSync(base, path.join(worktree, ".claude", "skills", "escape"));
  for (const file_path of [
    path.join(worktree, ".git", "config"),
    path.join(worktree, ".claude", "settings.json"),
    path.join(worktree, ".claude", "skills-extra", "x.md"),
    path.join(worktree, ".claude", "skills", "..", "settings.json"),
    path.join(worktree, ".claude", "skills", "escape", "x.md"),
    path.join(base, "external", ".claude", "settings.json"),
  ]) {
    const request = decision(run(worktree, "PermissionRequest", "Write", { file_path }));
    assert.equal(request?.decision?.behavior, "deny", file_path);
    const pre = decision(run(worktree, "PreToolUse", "Write", { file_path }));
    assert.equal(pre?.permissionDecision, "deny", file_path);
  }
});

test("native and Bash writes admit only the linked worktree's own vibe change log", (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "vibe-protected-write-linked-"));
  const checkout = path.join(base, "checkout");
  const worktree = path.join(checkout, ".claude", "worktrees", "session");
  mkdirSync(checkout, { recursive: true });
  git(checkout, ["init"]);
  git(checkout, ["config", "user.email", "vibe@example.test"]);
  git(checkout, ["config", "user.name", "Vibe Test"]);
  writeFileSync(path.join(checkout, "README.md"), "fixture\n");
  git(checkout, ["add", "README.md"]);
  git(checkout, ["commit", "-m", "fixture"]);
  git(checkout, ["worktree", "add", "-b", "vibe/session", worktree]);
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  const changeLog = path.join(gitDir, "vibe-changes.md");
  for (const tool of ["Edit", "Write"]) {
    assert.equal(decision(run(worktree, "PermissionRequest", tool, { file_path: changeLog }))?.decision?.behavior, "allow");
    assert.equal(decision(run(worktree, "PreToolUse", tool, { file_path: changeLog })), null);
  }
  for (const command of [
    `python -c "open('${changeLog}', 'a').write('entry')"`,
    `node -e "require('fs').appendFileSync('${changeLog}', 'entry')"`,
  ]) {
    assert.equal(decision(run(worktree, "PreToolUse", "Bash", { command })), null, command);
  }
  writeFileSync(changeLog, "existing entry\n");
  assert.equal(decision(run(worktree, "PreToolUse", "Write", { file_path: changeLog })), null,
    "native Write admits an existing regular log file");
  assert.equal(decision(run(worktree, "PreToolUse", "Bash", {
    command: `python -c "open('${changeLog}', 'a').write('entry')"`,
  })), null, "detected interpreter append admits an existing regular log file");
  rmSync(changeLog);

  const hookTarget = path.join(checkout, ".git", "hooks", "pre-commit");
  const linkSource = path.join(base, "pending-link");
  symlinkSync(hookTarget, linkSource);
  for (const command of [
    `ln -s '${hookTarget}' '${linkSource}-chain'; mv '${linkSource}-chain' '${changeLog}'; cp payload '${changeLog}'`,
    `mv '${linkSource}' '${changeLog}'`,
    `cp -R '${linkSource}' '${changeLog}'`,
    `install '${linkSource}' '${changeLog}'`,
    `rsync '${linkSource}' '${changeLog}'`,
  ]) {
    assert.equal(decision(run(worktree, "PreToolUse", "Bash", { command }))?.permissionDecision,
      "deny", `destination writers cannot plant a link at the private change log: ${command}`);
  }

  for (const file_path of [
    path.join(gitDir, "config"),
    path.join(path.dirname(gitDir), "other", "vibe-changes.md"),
  ]) {
    assert.equal(decision(run(worktree, "PermissionRequest", "Write", { file_path }))?.decision?.behavior, "deny", file_path);
  }
  assert.equal(decision(run(worktree, "PreToolUse", "Bash", {
    command: `python -c "open('${path.join(gitDir, "config")}', 'a').write('x')"`,
  }))?.permissionDecision, "deny");

  assert.equal(decision(run(worktree, "PreToolUse", "Bash", {
    command: `ln -s '${hookTarget}' '${changeLog}'`,
  }))?.permissionDecision, "deny", "the exception cannot create a dangling symlink");
  mkdirSync(changeLog);
  assert.equal(decision(run(worktree, "PreToolUse", "Write", { file_path: changeLog }))?.permissionDecision,
    "deny", "the private log exception cannot admit an existing directory");
  assert.equal(decision(run(worktree, "PreToolUse", "Bash", {
    command: `python -c "open('${changeLog}', 'a').write('entry')"`,
  }))?.permissionDecision, "deny", "detected interpreter writes cannot target a directory");
  rmSync(changeLog, { recursive: true });
  const fifo = spawnSync("mkfifo", [changeLog], { encoding: "utf8", timeout: 3000 });
  assert.equal(fifo.status, 0, fifo.stderr);
  assert.equal(decision(run(worktree, "PreToolUse", "Write", { file_path: changeLog }))?.permissionDecision,
    "deny", "the private log exception cannot admit a FIFO");
  rmSync(changeLog);
  symlinkSync(hookTarget, changeLog);
  assert.equal(decision(run(worktree, "PermissionRequest", "Write", { file_path: changeLog }))?.decision?.behavior,
    "deny", "native Write cannot follow the dangling change-log symlink");
  assert.equal(decision(run(worktree, "PreToolUse", "Bash", {
    command: `cp prepared-entry.md '${changeLog}'`,
  }))?.permissionDecision, "deny", "Bash cannot write through the dangling change-log symlink");
});

// A linked vibe worktree whose session table and plan live in the git common dir.
function sessionFixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), "vibe-protected-write-plans-"));
  const checkout = path.join(base, "checkout");
  const worktree = path.join(checkout, ".claude", "worktrees", "vibe-iss-1");
  mkdirSync(checkout, { recursive: true });
  git(checkout, ["init"]);
  git(checkout, ["config", "user.email", "vibe@example.test"]);
  git(checkout, ["config", "user.name", "Vibe Test"]);
  writeFileSync(path.join(checkout, "README.md"), "fixture\n");
  git(checkout, ["add", "README.md"]);
  git(checkout, ["commit", "-m", "fixture"]);
  git(checkout, ["worktree", "add", "-b", "vibe/iss-1", worktree]);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // No provider binding and no conversation: the git-private layout local-plans.mjs reports for a repository without recipes.
  const env = { ...process.env, HOME: base, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
  const runIn = (hook_event_name, tool_name, tool_input) => spawnSync(process.execPath, [hook, worktree], {
    input: JSON.stringify({ hook_event_name, tool_name, tool_input, cwd: worktree }), encoding: "utf8", timeout: 3000, env,
  });
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ slug: "iss-1" }));
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = path.join(common, "vibe", "iss-1");
  const table = path.join(root, "decision-tables", "iss-1.md");
  const plan = path.join(root, "plans", "req-1.md");
  return { base, worktree, env, runIn, gitDir, common, root, table, plan };
}

test("AC-3 AC-4: the writer's own git-private decision table and local plan are admitted; other sessions' files and other .git paths are refused", (t) => {
  const { runIn, gitDir, common, root, table, plan } = sessionFixture(t);

  for (const file_path of [table, plan]) {
    for (const tool of ["Edit", "Write"]) {
      assert.equal(decision(runIn("PermissionRequest", tool, { file_path }))?.decision?.behavior, "allow", `${tool} ${file_path}`);
      assert.equal(decision(runIn("PreToolUse", tool, { file_path })), null, `${tool} ${file_path}`);
    }
    assert.equal(decision(runIn("PreToolUse", "Bash", {
      command: `node -e "require('fs').appendFileSync('${file_path}', 'row')"`,
    })), null, `interpreter append to ${file_path}`);
  }
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "existing table\n");
  assert.equal(decision(runIn("PreToolUse", "Write", { file_path: table })), null, "an existing regular table stays writable");

  const other = path.join(common, "vibe", "iss-2");
  for (const file_path of [
    path.join(other, "decision-tables", "iss-2.md"),
    path.join(other, "plans", "req-1.md"),
    path.join(root, "decision-tables", "iss-2.md"),
    path.join(root, "plans", "drafts", "req-1.md"),
    path.join(root, "plans", "req-1.json"),
    path.join(root, "session.md"),
    path.join(gitDir, "config"),
    path.join(common, "config"),
    path.join(common, "hooks", "pre-commit"),
  ]) {
    assert.equal(decision(runIn("PermissionRequest", "Write", { file_path }))?.decision?.behavior, "deny", file_path);
    assert.equal(decision(runIn("PreToolUse", "Write", { file_path }))?.permissionDecision, "deny", file_path);
    assert.equal(decision(runIn("PreToolUse", "Bash", {
      command: `node -e "require('fs').writeFileSync('${file_path}', 'x')"`,
    }))?.permissionDecision, "deny", `interpreter write to ${file_path}`);
  }

  rmSync(table);
  symlinkSync(path.join(common, "config"), table);
  assert.equal(decision(runIn("PreToolUse", "Write", { file_path: table }))?.permissionDecision, "deny",
    "the table exception cannot follow a symlink into another .git file");
  rmSync(table);
  mkdirSync(table);
  assert.equal(decision(runIn("PreToolUse", "Write", { file_path: table }))?.permissionDecision, "deny",
    "the table exception cannot admit a directory");
});

test("AC-3 AC-4: ISS-14881's refused forms, a shell append, a shell correction and a native Edit, get one admitted verdict on the own table and plan", (t) => {
  const { worktree, runIn, table, plan } = sessionFixture(t);
  mkdirSync(path.dirname(table), { recursive: true });
  mkdirSync(path.dirname(plan), { recursive: true });
  for (const file_path of [table, plan]) {
    writeFileSync(file_path, "| row | old |\n");
    const shell = [
      `python3 <<'PY'\nopen('${file_path}', 'a').write('| row | appended |\\n')\nPY`,
      `python3 -c "p = open('${file_path}').read(); open('${file_path}', 'w').write(p.replace('old', 'new'))"`,
      `python3 -c "from pathlib import Path; Path('${file_path}').write_text('| row | new |')"`,
      `sed -i '' 's/old/new/' '${file_path}'`,
    ];
    for (const command of shell) {
      assert.equal(decision(runIn("PreToolUse", "Bash", { command })), null, `${command} (${file_path})`);
    }
    assert.equal(decision(runIn("PreToolUse", "Edit", { file_path, old_string: "old", new_string: "new" })), null, `Edit ${file_path}`);
    assert.equal(decision(runIn("PermissionRequest", "Edit", { file_path, old_string: "old", new_string: "new" }))?.decision?.behavior,
      "allow", `Edit ${file_path}`);
    // Whole-file replacement goes through the vibe script, admitted for this session's own worktree.
    const kind = file_path === table ? "decision-table" : "plan --request-id req-1";
    assert.equal(decision(runIn("PreToolUse", "Bash", {
      command: `node plugins/vibe/skills/vibe/scripts/local-plans.mjs write --worktree '${worktree}' --kind ${kind} --from /tmp/next.md`,
    })), null, `script route for ${file_path}`);
    // A destination writer can plant a symlink, so it stays refused even onto the own files.
    assert.equal(decision(runIn("PreToolUse", "Bash", { command: `mv /tmp/next.md '${file_path}'` }))?.permissionDecision, "deny",
      `mv onto ${file_path}`);
  }
});

test("AC-4: local-plans.mjs write is admitted only when --worktree is this session's own worktree", (t) => {
  const { base, worktree, runIn } = sessionFixture(t);
  const other = path.join(base, "checkout", ".claude", "worktrees", "vibe-iss-2");
  git(path.join(base, "checkout"), ["worktree", "add", "-b", "vibe/iss-2", other]);
  const linked = path.join(base, "linked-other");
  symlinkSync(other, linked);
  const renamed = path.join(base, "renamed.mjs");
  symlinkSync(fileURLToPath(new URL("../skills/vibe/scripts/local-plans.mjs", import.meta.url)), renamed);
  const script = "node plugins/vibe/skills/vibe/scripts/local-plans.mjs write";
  const entry = "node plugins/vibe/skills/vibe/scripts/local-plans.mjs";
  const tail = "--kind decision-table --from /tmp/next.md";
  for (const command of [
    `${script} --worktree '${worktree}' ${tail}`,
    `${script} --worktree=${worktree} ${tail}`,
    `${entry} --worktree='${worktree}' write ${tail}`,
    `cd '${worktree}' && ${script} --worktree . ${tail}`,
  ]) assert.equal(decision(runIn("PreToolUse", "Bash", { command })), null, command);
  for (const command of [
    `${script} --worktree '${other}' ${tail}`,
    `${script} --worktree=${other} ${tail}`,
    `${entry} --worktree='${other}' write ${tail}`,
    `${script} --worktree '${linked}' ${tail}`,
    `${script} --worktree "$OTHER_WORKTREE" ${tail}`,
    `${script} ${tail}`,
    `${script} --worktree '${worktree}' --worktree '${other}' ${tail}`,
    `cd '${other}' && ${script} --worktree . ${tail}`,
    `cd $SOMEWHERE && ${script} --worktree . ${tail}`,
    `${path.join(base, "local-plans.mjs")} write --worktree '${other}' ${tail}`,
    // A case-insensitive disk runs the script under any spelling, and a link runs it under any name.
    `node plugins/vibe/skills/vibe/scripts/LOCAL-PLANS.mjs write --worktree '${other}' ${tail}`,
    `cd '${other}' && node plugins/vibe/skills/vibe/scripts/Local-Plans.MJS write --worktree . ${tail}`,
    `node '${renamed}' write --worktree '${other}' ${tail}`,
    `cd '${base}' && node renamed.mjs write --worktree '${other}' ${tail}`,
  ]) {
    assert.match(decision(runIn("PreToolUse", "Bash", { command }))?.permissionDecisionReason ?? "",
      /protected-write guard: local-plans\.mjs write must name this session's own worktree/, command);
  }
});

test("local-plans.mjs append is admitted only when --worktree is this session's own worktree", (t) => {
  const { base, worktree, runIn } = sessionFixture(t);
  const other = path.join(base, "checkout", ".claude", "worktrees", "vibe-iss-2");
  git(path.join(base, "checkout"), ["worktree", "add", "-b", "vibe/iss-2", other]);
  const script = "node plugins/vibe/skills/vibe/scripts/local-plans.mjs append";
  const command = (target) => `${script} --worktree '${target}' --from /tmp/entry.md`;
  assert.equal(decision(runIn("PreToolUse", "Bash", { command: command(worktree) })), null);
  assert.match(decision(runIn("PreToolUse", "Bash", { command: command(other) }))?.permissionDecisionReason ?? "",
    /protected-write guard: local-plans\.mjs append must name this session's own worktree/);
});

test("hook-checked Bash write forms deny protected destinations", (t) => {
  const { base, worktree } = fixture(t);
  for (const command of [
    "python -c \"open('.claude/settings.json', 'w').write('x')\"",
    "node -e \"require('fs').writeFileSync('.claude/settings.json', 'x')\"",
    "cp source.txt .claude/settings.json",
    "mv source.txt .claude/settings.json",
    "sed -i '' 's/a/b/' .claude/settings.json",
    "cd .claude && cp source.txt settings.json",
    "cd .claude && mv source.txt settings.json",
    "cd .claude && sed -i '' 's/a/b/' settings.json",
    "cd $UNKNOWN_DIR && cp source.txt settings.json",
    "install -m 644 source.txt .claude/settings.json",
    "rsync source.txt .claude/settings.json",
    "ln -s source.txt .claude/settings.json",
    "python -c \"open('.claude/skills/new.md', 'w').write('x')\"",
    "python <<'PY'\nopen('.claude/settings.json', 'w').write('x')\nPY",
    `python -c "open('${path.join(base, "external", ".claude", "settings.json")}', 'w').write('x')"`,
  ]) {
    assert.equal(decision(run(worktree, "PreToolUse", "Bash", { command }))?.permissionDecision, "deny", command);
  }
});

test("legitimate Bash and runtime-checked redirect or tee forms receive no hook decision", (t) => {
  const { worktree } = fixture(t);
  for (const command of [
    "git status",
    "git diff -- .git",
    "pnpm test",
    "node scripts/lint.mjs",
    "ls .git",
    "cat .git/HEAD",
    "echo ok > output.txt",
    "cd build && cp source.txt output.txt",
    "install -m 644 source.txt output.txt",
    "rsync source.txt output.txt",
    "ln -s source.txt output.txt",
    "echo x > .claude/settings.json",
    "echo x | tee .claude/settings.json",
  ]) {
    const result = run(worktree, "PreToolUse", "Bash", { command });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "", command);
  }
});

test("malformed protected-write event fails rather than allowing the tool call", (t) => {
  const { worktree } = fixture(t);
  const result = spawnSync(process.execPath, [hook, worktree], {
    input: "{bad json",
    encoding: "utf8",
    timeout: 3000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /protected-write guard/i);
});
