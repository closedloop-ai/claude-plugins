import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindProvider, git, makeCheckout, makeHome, runNode } from "./test-fixtures.mjs";
import { assertVibeCreatedWorktree } from "../../../lib/vibe/scripts/session-record.mjs";
import { readMainSyncProvenance } from "./dist/main-sync.mjs";
import { baseBranch, followSessionWork, requireTicketBranch } from "./vibe-session-worktrees.mjs";

const cli = fileURLToPath(new URL("./vibe-sessions.mjs", import.meta.url));

test("sessions use the remote default and honor the explicit base override", t => {
  const fixture = makeHome("vibe-default-branch-");
  t.after(fixture.cleanup);
  git(fixture.root, ["init", "-q", "-b", "master"], fixture.home);
  git(fixture.root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"], fixture.home);
  assert.equal(baseBranch(fixture.root), "master");
  git(fixture.root, ["config", "vibe.baseRef", "release/stable"], fixture.home);
  assert.equal(baseBranch(fixture.root), "release/stable");
});

for (const [args, expected] of [
  [["new", "--adopt-branch", "vibe/example"], /requires.*ticket/i],
  [["repair-mode"], /worktree is required/i],
]) {
  test(`session CLI registers ${args[0]} ${args[1] ?? ""}`, t => {
    const fixture = makeHome("vibe-branch-command-");
    t.after(fixture.cleanup);
    const result = runNode(cli, args, fixture.home);
    assert.equal(result.status, 1);
    assert.match(result.json.error, expected);
  });
}

const savedOperator = { id: "test-operator", email: "test@example.com" };
const operatorArgs = ["--operator-id", savedOperator.id, "--operator-email", savedOperator.email];

function checkout(t, repoName) {
  const fixture = makeHome("vibe-session-branch-");
  t.after(fixture.cleanup);
  const repo = path.join(fixture.home, "repo");
  const { origin } = makeCheckout({ ...fixture, checkout: repo, remoteUrl: repoName });
  return { ...fixture, repo, origin };
}

test("a stale retained checkout uses the recipe in the fetched base and can repair a legacy record", t => {
  const { root, home, repo, origin } = checkout(t, "https://github.com/example/stale.git");
  const update = path.join(root, "upstream");
  const before = git(repo, ["rev-parse", "HEAD"], home);
  git(root, ["clone", repo, update], home);
  mkdirSync(path.join(update, ".closedloop-ai"));
  writeFileSync(path.join(update, ".closedloop-ai", "vibe-recipes.json"), JSON.stringify({ schema: 1, provider: "vibe-closedloop-provider" }));
  git(update, ["remote", "set-url", "origin", origin], home);
  git(update, ["add", "."], home);
  git(update, ["commit", "-qm", "Advertise recipes on the new base"], home);
  git(update, ["push", "origin", "main"], home);
  const stale = bindProvider(home, { conversation: "stale-checkout", capabilities: ["tickets", "plans", "graph", "memory"] });
  const begin = (slug, options = []) => runNode(cli, ["new", "--repo", repo, "--slug", slug, "--summary", "Work",
    ...operatorArgs, ...options], home, stale);
  const seeded = begin("seeded", ["--mode", "seeded"]);
  assert.equal(seeded.status, 0, seeded.json.error);
  assert.equal(seeded.json.session.mode, "seeded");
  assert.notEqual(seeded.json.session.baseCommit, before);
  const blank = begin("blank");
  assert.equal(blank.status, 0, blank.json.error);
  const record = blank.json.session;
  assert.equal(record.mode, "blank");
  assert.ok(record.vercel.appUrl);
  const worktree = record.worktree;
  const privateDir = git(worktree, ["rev-parse", "--absolute-git-dir"], home);
  const file = path.join(privateDir, "vibe-session.json");
  const resultFile = path.join(root, "environment-result.json");
  writeFileSync(resultFile, JSON.stringify({ requestId: "req-fixture", branch: record.branch, mode: "blank", headSha: record.baseCommit,
    appUrl: "https://app.example.test", apiUrl: "https://api.example.test", storybookUrl: "https://story.example.test",
    deploymentIds: { app: "app", api: "api", storybook: "sb" }, verifiedAt: "2026-12-08T12:00:00Z" }));
  const publish = () => runNode(cli, ["environment-result", "--worktree", worktree, "--file", resultFile, "--request-id", "req-fixture"], home);
  const published = publish();
  assert.equal(published.status, 0, published.json.error);
  assert.equal(published.json.session.mode, "blank");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mode: null }));
  assert.match(publish().json.error, /repair-mode/);
  const result = runNode(cli, ["repair-mode", "--worktree", worktree, "--mode", "blank"], home);
  assert.equal(result.status, 0, result.json.error);
  assert.equal(result.json.session.mode, "blank");
  assert.equal(result.json.session.vercel.appUrl, published.json.session.vercel.appUrl);
  assert.equal(readMainSyncProvenance(worktree), undefined, "main-sync can resolve the repaired owned checkout");
});

test("session bookkeeping archives the previous PR after a branch change", async t => {
  const { home, repo } = checkout(t);
  const result = runNode(cli, ["new", "--repo", repo, "--slug", "old", "--summary", "Work", ...operatorArgs], home);
  assert.equal(result.status, 0, result.json.error);
  const { worktree, branch, baseCommit } = result.json.session;
  const privateDir = git(worktree, ["rev-parse", "--absolute-git-dir"], home);
  const pr = { repo: "example/project", number: 5, head: baseCommit };
  const file = path.join(privateDir, "vibe-session.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), status: "handed-off", pullRequest: pr }));
  git(worktree, ["switch", "-qc", "follow-up"], home);
  writeFileSync(path.join(privateDir, "vibe-main-sync.json"), "{}");

  const current = await followSessionWork(worktree);
  assert.equal(current.status, "active");
  assert.equal(current.branch, "follow-up");
  assert.deepEqual(current.branchHistory.map(({ from, to, pullRequest }) => ({ from, to, pullRequest })),
    [{ from: branch, to: current.branch, pullRequest: pr }]);
  assert.equal(readFileSync(path.join(privateDir, `vibe-main-sync-5-${baseCommit}.json`), "utf8"), "{}");
  assert.doesNotThrow(() => assertVibeCreatedWorktree(worktree));
  const listed = runNode(cli, ["list", "--repo", repo], home);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.json.sessions.some(session => session.branch === current.branch && session.worktree === worktree));
});

test("adoption verifies the exact linked ticket, repository and branch without a PR", async () => {
  const tracker = {
    ticket: async slug => ({ slug, id: "ticket-id" }),
    linkedBranches: async () => ({ results: [{ artifactId: "ticket-id", branches: [{ branchArtifactId: "branch-id", pullRequest: null }] }] }),
    branch: async () => ({ repoFullName: "example/project", branchName: "vibe/adopt", prNumber: null }),
  };
  await requireTicketBranch(null, null, "#3", "vibe/adopt", "example/project", tracker);
  await assert.rejects(requireTicketBranch(null, null, "#3", "vibe/unrelated", "example/project", tracker), /no verified handoff link/);
});

test("new adopts the linked existing branch at its merge base and refuses an unrelated branch", t => {
  const { root, home, repo } = checkout(t, "https://github.com/example/adopt.git");
  const base = git(repo, ["rev-parse", "HEAD"], home);
  git(repo, ["switch", "-qc", "vibe/adopt"], home);
  writeFileSync(path.join(repo, "feature.txt"), "existing handoff work\n");
  git(repo, ["add", "."], home);
  git(repo, ["commit", "-qm", "Existing handoff work"], home);
  const tip = git(repo, ["rev-parse", "HEAD"], home);
  git(repo, ["branch", "vibe/unrelated"], home);
  git(repo, ["switch", "-q", "main"], home);
  const mock = path.join(root, "tracker.mjs");
  writeFileSync(mock, `globalThis.fetch = async input => {
    const url = new URL(input);
    const replies = {
      "/documents/ISS-14666": { id: "ticket-id", slug: "ISS-14666" },
      "/artifact-links/linked-branches": { results: [{ artifactId: "ticket-id", branches: [{ branchArtifactId: "branch-id", pullRequest: null }] }] },
      "/branches/branch-id": { branchName: "vibe/adopt", repoFullName: "example/adopt", prNumber: null },
    };
    const data = replies[url.pathname];
    return { ok: Boolean(data), json: async () => ({ data }) };
  };`);
  const adopt = slug => runNode(cli, ["new", "--repo", repo, "--slug", slug, "--summary", "Take over the handoff",
    "--ticket", "ISS-14666", "--adopt-branch", `vibe/${slug}`, ...operatorArgs], home,
  { NODE_OPTIONS: `--import=${mock}`, CLOSEDLOOP_API_KEY: "fixture" });
  const unrelated = adopt("unrelated");
  assert.equal(unrelated.status, 1);
  assert.match(unrelated.json.error, /no verified handoff link/);
  const adopted = adopt("adopt");
  assert.equal(adopted.status, 0, adopted.json.error);
  assert.equal(adopted.json.session.baseCommit, base);
  assert.equal(git(adopted.json.session.worktree, ["rev-parse", "HEAD"], home), tip);
});


test("new reports required options together and explains adoption before inspecting the checkout", t => {
  const { home, repo } = checkout(t, "https://github.com/example/adoption.git");
  const missing = runNode(cli, ["new", "--recover", "--operator-name", "Example"], home);
  assert.match(missing.json.error, /--slug, --summary, --worktree, --operator-id, --operator-email/);
  const missingAdopt = runNode(cli, ["new", "--slug", "sample", "--adopt-branch", "handoff/sample"], home);
  assert.doesNotMatch(missingAdopt.json.error, /Missing required options/);
  assert.match(missingAdopt.json.error, /--summary 'Describe the handoff'.*--operator-id '<tracker-user-id>'/);
  git(repo, ["branch", "handoff/sample"], home);
  const tip = git(repo, ["rev-parse", "handoff/sample"], home);
  const adopt = runNode(cli, ["new", "--slug", "sample", "--summary", "Take over handoff",
    "--adopt-branch", "handoff/sample", ...operatorArgs], home);
  assert.match(adopt.json.error, /match the session slug: vibe\/sample/);
  assert.match(adopt.json.error, /pr-takeover.*pull request/);
  const [, add, recover] = adopt.json.error.split("\n");
  assert.match(add, /^git worktree add -- /);
  assert.match(recover, /^vibe-sessions\.mjs new --recover /);
  const words = command => {
    const result = spawnSync("bash", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split("\0").slice(0, -1);
  };
  git(repo, words(add).slice(1), home);
  const resumed = runNode(cli, words(recover).slice(1), home, {}, undefined, { cwd: repo });
  assert.equal(resumed.status, 0, resumed.json.error);
  assert.equal(resumed.json.session.branch, "handoff/sample");
  assert.equal(git(resumed.json.session.worktree, ["rev-parse", "HEAD"], home), tip);
});
