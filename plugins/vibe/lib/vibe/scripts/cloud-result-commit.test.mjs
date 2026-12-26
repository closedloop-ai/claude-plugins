// ISS-16226 AC-130: the commit a cloud session makes of its result file, and the read of that commit afterwards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { skippedHooks } from "./cloud-result-commit.mjs";
import { aiAttribution } from "./cloud-identity.mjs";
import { readValidationArtifact, sha256, validationBrief } from "./cloud-worker.mjs";

const FOOTER = "Co-Authored-By: Claude <noreply@anthropic.com>";
const RESULT = "results.json";

/**
 * A checkout with a bare origin, and an application's hooks: its pre-commit hook rewrites JSON files as a formatter
 * does, its pre-push hook changes the working copy, and both hooks record that they ran.
 */
function hookedCheckout(t) {
  const { home, root, cleanup } = makeHome("cloud-result-commit-");
  t.after(cleanup);
  const origin = path.join(root, "origin.git"), worktree = path.join(root, "checkout"), ran = path.join(root, "hooks.txt");
  git(root, ["init", "--quiet", "--bare", origin], home);
  mkdirSync(worktree);
  const at = (...args) => git(worktree, args, home);
  at("init", "--quiet", "--initial-branch=main");
  at("config", "user.name", "Cloud Sandbox");
  at("config", "user.email", "sandbox@cloud.example.test");
  at("commit", "--quiet", "--allow-empty", "-m", "Base");
  at("remote", "add", "origin", origin);
  const hook = (name, body) => writeFileSync(path.join(worktree, ".git", "hooks", name), `#!/bin/sh\necho ${name} >> "${ran}"\n${body}\n`, { mode: 0o755 });
  hook("pre-commit", `for file in $(git diff --cached --name-only); do
  node -e 'const fs = require("fs"), file = process.argv[1]; fs.writeFileSync(file, JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")), null, 2) + "\\n")' "$file" && git add -- "$file"
done`);
  hook("pre-push", `cat > /dev/null; echo >> ${RESULT}`);
  return { home, root, worktree, at, base: at("rev-parse", "HEAD"), hooks: () => readFileSync(ran, "utf8").trim().split("\n") };
}

test("AC-130 the brief's own commands publish the result with the hooks on, and hash the bytes the formatter left", (t) => {
  const { home, worktree, at, base, hooks } = hookedCheckout(t);
  const artifact = { path: RESULT, branch: "proof/result" };
  const brief = validationBrief({ worktree, provider: "claude", model: "fixture-model", repository: "acme/widgets", branch: "main", commit: base,
    claudeEnvironment: "env_01Fixture", lanes: [{ name: "node", command: "node --check fixture.mjs" }], resultArtifact: artifact }, null, null, "c".repeat(64));
  const commands = [...brief.matchAll(/^`(git (?:add|push) .+)`$/gm)].map(([, command]) => command);
  assert.equal(commands.length, 2, brief);
  const written = JSON.stringify({ complete: true, checks: ["one", "two"] });
  writeFileSync(path.join(worktree, RESULT), written);
  let printed;
  for (const command of commands) {
    assert.equal(at("status", "--porcelain"), command === commands[0] ? `?? ${RESULT}` : "");
    const run = spawnSync("sh", ["-c", command], { cwd: worktree, encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(run.status, 0, run.stderr);
    printed = run.stdout;
  }
  assert.deepEqual(hooks(), ["pre-commit", "pre-push"]);
  at("checkout", "--", RESULT);
  assert.equal(at("log", "-1", "--format=%B"), `chore(vibe): record cloud eval result\n\nVibe-Publication: ${"c".repeat(64)}`);
  const committed = readFileSync(path.join(worktree, RESULT), "utf8");
  assert.notEqual(committed, written, "the formatter rewrote the file");
  const [commit, hash] = /^([0-9a-f]{40})\n([0-9a-f]{64})\b/m.exec(printed).slice(1);
  assert.deepEqual([commit, hash], [at("rev-parse", "HEAD"), sha256(committed)]);
  const read = readValidationArtifact({ worktree, commit: base }, { ...artifact, commit, sha256: hash });
  assert.deepEqual(read.result, JSON.parse(written));
});

test("AC-130 a result commit with an AI co-author line is still recovered", () => {
  const commit = "b".repeat(40), parent = "a".repeat(40), requestKey = "c".repeat(64);
  const artifact = { path: RESULT, branch: "proof/result" };
  const load = (message) => readValidationArtifact({ worktree: "/fixture", commit: parent, resultArtifact: artifact }, artifact, {
    requestKey, legacyRecovery: { branch: artifact.branch, keyed: true },
    run: (_git, args) => ({ status: 0, stdout: args.includes("show") ? '{"ready":true}' : "" }),
    gitRead: (_tree, [action, arg]) => ({ "rev-parse": arg.endsWith("^") ? parent : commit, "rev-list": `${commit} ${parent}`, "diff-tree": `A\0${RESULT}\0`,
      "ls-tree": `100644 blob ${"d".repeat(40)}\t${RESULT}\0`, show: message })[action],
  });
  const message = `chore(vibe): record cloud eval result\n\nVibe-Publication: ${requestKey}`;
  assert.deepEqual(load(`${message}\n${FOOTER}`).result, { ready: true });
  assert.throws(() => load(`Another job's commit\n\n${FOOTER}`), /recorded publication identity/);
});

test("AC-130 only an AI tool's credit counts as an attribution line", () => {
  assert.deepEqual(aiAttribution(`Fix it\n\nSigned-off-by: Ada Person <ada@example.com>\n${FOOTER}`), [FOOTER]);
  assert.deepEqual(aiAttribution("Fix the Codex login\n\nCo-authored-by: Ada Person <ada@example.com>"), []);
});

test("AC-130 a skipped hook is read from the session's own commands, never from text that mentions one", () => {
  const at = "[2026-12-25T21:10:00Z] ";
  const typed = (command) => `${at}tool_use Bash: ${JSON.stringify({ command })}`;
  for (const command of ["git commit --no-verify -m result", "git add r.json && git commit -nm result", "HUSKY=0 git push origin HEAD:refs/heads/x",
    "git -c core.hooksPath=/dev/null commit -m result", "git push --no-verify origin HEAD:refs/heads/x"]) {
    assert.equal(skippedHooks([typed("git status"), typed(command)].join("\n")), command);
  }
  const clipped = typed("git commit --no-verify -m 'record the result'").slice(0, -12);
  assert.match(skippedHooks(clipped), /^git commit --no-verify/);
  for (const log of [`${at}user: never run git commit --no-verify`, `${at}tool_result: Or skip every hook:\n  git commit --no-verify …`,
    typed("git push -n origin main"), typed("git commit -m 'explain --no-verify'"), ""]) assert.equal(skippedHooks(log), null, log);
});
