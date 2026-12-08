import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prCreateGuard } from "../../../hooks/pr-create-guard.mjs";
import { handoffGateProblem } from "../../../lib/handoff/scripts/handoff-gate-check.mjs";
import { recordHandoffGate } from "../../handoff/scripts/handoff-gate.mjs";
import { passingReviewReceipts } from "../../handoff/scripts/handoff-review-test-fixture.mjs";
import { createEnvCtl } from "./env-ctl.mjs";
import { git, makeCheckout, makeHome, runNode, seedAlignedDecisionTable } from "./test-fixtures.mjs";
import { moveBranch } from "./vibe-session-worktrees.mjs";
import { execCommand } from "./ws3-exec.mjs";

const cli = fileURLToPath(new URL("./vibe-sessions.mjs", import.meta.url));
const flags = fileURLToPath(new URL("./flag-keys.mjs", import.meta.url));

function fixture(t, defaultBranch) {
  const home = makeHome("vibe-session-handoff-");
  t.after(home.cleanup);
  const previousFleet = process.env.FLEET_HOME;
  const fleet = join(home.root, "fleet");
  mkdirSync(fleet);
  process.env.FLEET_HOME = fleet;
  t.after(() => {
    if (previousFleet === undefined) delete process.env.FLEET_HOME;
    else process.env.FLEET_HOME = previousFleet;
  });
  const checkout = join(home.home, "repo");
  const { origin } = makeCheckout({ ...home, checkout, remoteUrl: "https://github.com/example/handoff.git" });
  if (defaultBranch !== "main") {
    const base = git(origin, ["rev-parse", "refs/heads/main"], home.home);
    git(origin, ["update-ref", `refs/heads/${defaultBranch}`, base], home.home);
    git(origin, ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], home.home);
    git(origin, ["update-ref", "-d", "refs/heads/main"], home.home);
    git(checkout, ["fetch", "--prune", "origin"], home.home);
    git(checkout, ["remote", "set-head", "origin", "-a"], home.home);
  }
  const created = runNode(cli, ["new", "--repo", checkout, "--slug", "handoff", "--summary", "Handoff fixture",
    "--operator-id", "test-operator", "--operator-email", "test@example.com"], home.home);
  assert.equal(created.status, 0, created.json.error);
  const { worktree, branch, baseCommit } = created.json.session;
  const run = (...args) => git(worktree, args, home.home);
  const privateDir = run("rev-parse", "--absolute-git-dir");
  const body = join(privateDir, "body.md");
  writeFileSync(body, "Delivery placement: unrelated: temporary branch lifecycle fixture\n");
  seedAlignedDecisionTable(worktree);
  const keysFile = join(privateDir, "flags.json");
  writeFileSync(keysFile, JSON.stringify({ surfaces: [] }));
  const recorded = runNode(flags, ["record", "--worktree", worktree, "--file", keysFile], home.home);
  assert.equal(recorded.status, 0, recorded.json.error);
  const handoff = () => {
    const receipts = passingReviewReceipts(worktree);
    return recordHandoffGate({ worktree, base: defaultBranch, body, runs: receipts[0], receipts }, {
      runScript: () => ({ status: 0, stderr: "", stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }) }),
    });
  };
  const guard = () => prCreateGuard({ cwd: worktree, tool_input: { command: `gh pr create --base ${defaultBranch} --body-file ${body}` } });
  const witnessProblem = () => handoffGateProblem(worktree, { base: defaultBranch, bodyFile: body, creatingPullRequest: true });
  return { worktree, branch, baseCommit, session: created.json.session, privateDir, body, run, handoff, guard, witnessProblem };
}

test("a moved session can record a handoff witness accepted by the PR guard", async t => {
  const f = fixture(t, "main");
  const pr = { repo: "example/handoff", number: 5, head: f.baseCommit };
  writeFileSync(join(f.privateDir, "vibe-session.json"), JSON.stringify({ ...f.session, flagKeys: { surfaces: [] }, status: "handed-off", pullRequest: pr }));
  f.run("switch", "-qc", "vibe/follow-up");
  await moveBranch(f.worktree, () => ({ ...pr, branch: f.branch, state: "MERGED" }));
  writeFileSync(join(f.worktree, "follow-up.txt"), "follow-up changes\n");
  f.run("add", "follow-up.txt");
  f.run("commit", "-qm", "Continue after merge");
  f.run("push", "-qu", "origin", "vibe/follow-up");
  assert.equal(f.guard()?.decision, "deny");
  f.handoff();
  assert.equal(f.witnessProblem(), null);
  assert.equal(f.guard(), null);
});

test("a checkout with master as its only base passes handoff and PR admission", t => {
  const f = fixture(t, "master");
  assert.match(f.run("ls-remote", "--heads", "origin"), /^[a-f0-9]+\s+refs\/heads\/master$/);
  writeFileSync(join(f.worktree, "change.txt"), "Changes for master\n");
  f.run("add", "change.txt");
  f.run("commit", "-qm", "Change the fixture");
  f.run("push", "-qu", "origin", f.branch);
  assert.equal(f.guard()?.decision, "deny");
  f.handoff();
  assert.equal(f.witnessProblem(), null);
  assert.equal(f.guard(), null);
  const calls = [];
  const url = "https://github.com/example/handoff/pull/42";
  const controller = createEnvCtl({ run(command, args, options) {
    if (command !== "gh") return execCommand(command, args, options);
    calls.push(args);
    if (args[1] === "list") return { status: 0, stdout: "[]" };
    assert.equal(args[1], "create");
    return { status: 0, stdout: url };
  } });
  const result = controller.openPullRequest({ worktree: f.worktree, branch: f.branch, commit: f.run("rev-parse", "HEAD"),
    title: "Change the fixture", bodyFile: f.body, base: f.baseCommit });
  assert.equal(result.created, true, JSON.stringify(result));
  assert.equal(result.url, url);
  assert.equal(calls[1][calls[1].indexOf("--base") + 1], "master");
});
