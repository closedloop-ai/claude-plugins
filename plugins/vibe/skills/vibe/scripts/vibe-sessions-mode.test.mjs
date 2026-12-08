import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { bindProvider, git } from "./test-fixtures.mjs";
import { newSession, OPERATOR_ARGS, recordFile, runNode, SCRIPT, setup } from "./vibe-sessions-test-fixture.mjs";

// ISS-14767: the recipe a new session reads, and a session record whose mode and hosted fields disagree.
const OPT_IN = ".closedloop-ai/vibe-recipes.json";
// This chat's setup check ran in a checkout without the recipe opt-in, so its binding withholds recipes.
const staleChat = (home) => bindProvider(home, { capabilities: ["tickets", "plans", "graph", "memory"], conversation: "stale-chat" });
// Main-sync's mode rule (tools/vibe-workers/src/main-sync-state.ts syncLocation): a vibe session with no mode is
// refused once its record shows an environment was requested, deployed or verified.
const syncMode = (worktree, home) => {
  const session = JSON.parse(readFileSync(recordFile(worktree, home), "utf8"));
  const { vercel, lastRequestId } = session;
  const hosted = Boolean(lastRequestId || vercel?.lastDeployedCommit || vercel?.lastDeployedAt || vercel?.deploymentIds
    || vercel?.verifiedAt || vercel?.verifiedRequestId);
  return session.mode === null && hosted ? "refused" : "accepted";
};

test("ISS-14767 new --mode seeded reads the recipe from the fresh base, not a stale --repo checkout", (t) => {
  const { home, checkout } = setup(t);
  rmSync(path.join(checkout, OPT_IN));
  const created = runNode(SCRIPT, ["new", "--repo", checkout, "--slug", "stale-repo", "--summary", "x", "--mode", "seeded", ...OPERATOR_ARGS],
    home, staleChat(home));
  assert.equal(created.status, 0, JSON.stringify(created.json));
  assert.equal(created.json.session.mode, "seeded");
  assert.match(created.json.session.vercel.appUrl, /git-vibe-stale-repo/);
  const refused = runNode(SCRIPT, ["new", "--repo", checkout, "--slug", "no-mode", "--summary", "x", ...OPERATOR_ARGS], home, staleChat(home));
  assert.match(refused.json.error, /--mode is required/, "the fresh base's recipe needs a mode");
  assert.equal(git(checkout, ["branch", "--list", "vibe/no-mode"], home), "", "a refused start leaves no branch behind");
});

test("ISS-14767 a session with no mode never receives hosted-environment fields, and main-sync accepts it", (t) => {
  const fixture = newSession(t, "no-mode");
  const { home, worktree, root } = fixture;
  const file = recordFile(worktree, home);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mode: null }));
  const result = path.join(root, "result.json");
  writeFileSync(result, JSON.stringify({ requestId: "req-12345678", branch: "vibe/no-mode", mode: "blank",
    headSha: git(worktree, ["rev-parse", "HEAD"], home), appUrl: "https://app.example.test", apiUrl: "https://api.example.test",
    storybookUrl: "https://storybook.example.test/storybook/", deploymentIds: { app: "a", api: "b", storybook: "c" }, verifiedAt: "2026-12-07T03:00:00Z" }));
  const write = runNode(SCRIPT, ["environment-result", "--worktree", worktree, "--file", result, "--request-id", "req-12345678"], home);
  assert.equal(write.status, 1);
  assert.match(write.json.error, /environment-result records a hosted environment, and this session has no data mode; .*touch --worktree .* --mode seeded\|blank/);
  const dispatch = runNode(SCRIPT, ["dispatch-inputs", "--worktree", worktree, "--out", path.join(root, "inputs.json")], home);
  assert.match(dispatch.json.error, /dispatch-inputs records a hosted environment/);
  const record = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(record.mode, null);
  assert.equal(record.lastRequestId, undefined);
  assert.equal(record.vercel?.lastDeployedCommit ?? null, null, "the record stays consistent");
  assert.equal(syncMode(worktree, home), "accepted");
});

test("ISS-14767 an existing record with hosted fields and no mode is refused by name and repaired by touch --mode", (t) => {
  const { home, worktree } = newSession(t, "broken-mode");
  const file = recordFile(worktree, home);
  const broken = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...broken, mode: null, lastRequestId: "req-1",
    vercel: { ...broken.vercel, lastDeployedCommit: git(worktree, ["rev-parse", "HEAD"], home) } }));
  assert.equal(syncMode(worktree, home), "refused");
  const touched = runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "again"], home);
  assert.equal(touched.status, 1);
  assert.match(touched.json.error, /hosted environment but no data mode.*touch --worktree .* --mode seeded\|blank/);
  const repaired = runNode(SCRIPT, ["touch", "--worktree", worktree, "--mode", "blank"], home);
  assert.equal(repaired.status, 0, JSON.stringify(repaired.json));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).mode, "blank");
  assert.equal(syncMode(worktree, home), "accepted");
});
