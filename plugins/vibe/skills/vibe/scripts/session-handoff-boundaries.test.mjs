import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { importWitnessPath, receiptPath } from "../../../lib/vibe/scripts/cloud-worker.mjs";
import { committedSourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { handoffGateProblem } from "../../../lib/handoff/scripts/handoff-gate-check.mjs";
import { recordHandoffGate } from "../../handoff/scripts/handoff-gate.mjs";
import { passingReviewReceipts } from "../../handoff/scripts/handoff-review-test-fixture.mjs";
import { createEnvCtl } from "./env-ctl.mjs";
import { git, makeCheckout, makeHome, runNode, seedAlignedDecisionTable } from "./test-fixtures.mjs";
import { followSessionWork } from "./vibe-session-worktrees.mjs";
import { execCommand } from "./ws3-exec.mjs";

const cli = fileURLToPath(new URL("./vibe-sessions.mjs", import.meta.url));
const flags = fileURLToPath(new URL("./flag-keys.mjs", import.meta.url));

test("a fleet turn follows a renamed branch behind main and preserves its work", async t => {
  const f = fixture(t, "main");
  const writerPath = join(f.privateDir, "vibe-writer.json");
  const writer = { branch: f.branch, workerId: "delegated-writer", pending: [{ id: "queued" }], completed: ["prior"] };
  writeFileSync(writerPath, JSON.stringify(writer));
  // Publish new main while the writer remains at its previous base.
  f.run("switch", "--detach", f.baseCommit);
  f.run("commit", "--allow-empty", "-qm", "Advance upstream");
  f.run("push", "origin", "HEAD:refs/heads/main");
  f.run("fetch", "origin", "main");
  f.run("switch", f.branch);
  f.run("branch", "-m", "Follow_Up");
  writeFileSync(join(f.worktree, "dirty.txt"), "retained local work");
  const turned = await resumeFleet(f, "$vibe Continue the existing work.");
  assert.equal(turned.record.branch, "Follow_Up");
  assert.deepEqual(turned.record.branchHistory.map(({ from, to }) => ({ from, to })), [{ from: f.branch, to: "Follow_Up" }]);
  assert.equal(turned.record.baseCommit, f.baseCommit);
  assert.equal(turned.state.branch, "Follow_Up");
  assert.equal(readFileSync(join(f.worktree, "dirty.txt"), "utf8"), "retained local work");
  assert.deepEqual(JSON.parse(readFileSync(writerPath, "utf8")).pending, writer.pending);
});

test("a fleet turn takes the ticket named by the brief and records both tickets", async t => {
  const f = fixture(t, "main");
  const result = await resumeFleet(f, "$vibe TASK-2 Continue with the next fix.", ["--ticket", "TASK-1"]);
  assert.equal(result.record.branch, f.branch);
  assert.equal(result.record.ticket, "TASK-2");
  assert.equal(result.state.ticket, "TASK-2");
  assert.deepEqual(result.record.ticketHistory.map(({ from, to }) => ({ from, to })), [{ from: "TASK-1", to: "TASK-2" }]);
});

test("a fleet turn records a branch change while publication still owns its files", async t => {
  const f = fixture(t, "main");
  const publication = join(f.privateDir, "vibe-record-turn.lock");
  mkdirSync(publication);
  t.after(() => { try { rmdirSync(publication); } catch (error) { if (error.code !== "ENOENT") throw error; } });
  const receipt = join(f.privateDir, "vibe-main-sync.json");
  writeFileSync(receipt, "publication data");
  f.run("branch", "-m", "follow-up");

  const result = await resumeFleet(f, "Continue work in this checkout.");
  assert.equal(result.record.branch, "follow-up");
  assert.equal(result.record.branchHistory[0].from, f.branch);
  assert.equal(readFileSync(receipt, "utf8"), "publication data");
});

async function resumeFleet(f, brief, args = []) {
  const { loadState, parseCli, requireResumeSession, run, saveState } = await import("../../fleet-orchestrator/scripts/codex-session.mjs");
  const stateDir = join(f.privateDir, "fleet");
  const sessionFile = join(f.privateDir, "vibe-session.json");
  const previous = { ...f.session, ticket: "TASK-1", status: "handed-off", pullRequest: null };
  writeFileSync(sessionFile, JSON.stringify(previous));
  const saved = { cwd: f.worktree, threadId: "writer-thread", ticket: previous.ticket, turns: [] };
  saveState(stateDir, "writer", saved);
  const promptFile = join(f.privateDir, "turn.md");
  writeFileSync(promptFile, brief);
  const options = parseCli(["turn", stateDir, "writer", "--prompt-file", promptFile, ...args]);
  assert.equal(requireResumeSession(saved, f.worktree, brief).slug, f.session.slug);
  const methods = [];
  const client = { request: async (method, params) => {
    methods.push(method);
    assert.equal(params.threadId, saved.threadId);
    assert.equal(params.cwd, f.worktree);
    return method === "turn/start" ? { turn: { id: "next-turn" } } : {};
  } };
  assert.equal(await run(client, options, { control: { identityOf: () => "fixture identity" } }), "writer turn writer-thread next-turn");
  assert.deepEqual(methods, ["thread/resume", "turn/start"]);
  return { record: JSON.parse(readFileSync(sessionFile, "utf8")), state: loadState(stateDir, "writer") };
}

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
  const deliveryPlacement = "Delivery placement: unrelated: temporary branch lifecycle fixture";
  const placement = runNode(cli, ["delivery-placement", "--worktree", worktree, "--delivery-placement", deliveryPlacement], home.home);
  assert.equal(placement.status, 0, placement.json.error);
  const run = (...args) => git(worktree, args, home.home);
  const privateDir = run("rev-parse", "--absolute-git-dir");
  const body = join(privateDir, "body.md");
  writeFileSync(body, "## Summary\nContinue the session.\n");
  seedAlignedDecisionTable(worktree);
  const keysFile = join(privateDir, "flags.json");
  writeFileSync(keysFile, JSON.stringify({ surfaces: [] }));
  const recorded = runNode(flags, ["record", "--worktree", worktree, "--file", keysFile], home.home);
  assert.equal(recorded.status, 0, recorded.json.error);
  const handoff = (ticket) => {
    const receipts = passingReviewReceipts(worktree);
    const audit = join(privateDir, "audit.md");
    const matrix = join(privateDir, "matrix.json");
    if (ticket) {
      writeFileSync(audit, "| AC-1 | MET | source-trace | follow-up.txt |\n");
      writeFileSync(matrix, JSON.stringify({ surfaces: ["none"], inputs: ["none"], flags: [],
        rows: [{ criterion: "AC-1", surface: "none", input: "none", evidence: "follow-up.txt" }] }));
    }
    return recordHandoffGate({ worktree, base: defaultBranch, body, runs: receipts[0], receipts,
      ...(ticket ? { ticket, audit, matrix } : {}) }, {
      runScript: (command, args, options) => args[0].endsWith("/criteria-audit.mjs") ? spawnSync(command, args, options)
        : { status: 0, stderr: "", stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }) },
    });
  };
  const witnessProblem = () => handoffGateProblem(worktree, { base: defaultBranch, bodyFile: body, creatingPullRequest: true });
  return { worktree, branch, baseCommit, session: { ...created.json.session, deliveryPlacement }, privateDir, body, run, handoff, witnessProblem };
}

test("a merged cloud-backed session can record a handoff witness for a local follow-up", async t => {
  const f = fixture(t, "main");
  const pr = { repo: "example/handoff", number: 5, head: f.baseCommit };
  const ticket = "ISS-13570";
  const receipt = { status: "completed", provider: "claude", taskId: "task", requestDigest: "digest" };
  const receiptBytes = JSON.stringify(receipt);
  const previousSource = committedSourceIdentity(f.worktree, pr.head);
  const witness = { schema: "vibe.cloud-import/1", ticket, provider: receipt.provider, taskId: receipt.taskId,
    requestDigest: receipt.requestDigest, runId: null, sessionId: null,
    receiptSha256: createHash("sha256").update(receiptBytes).digest("hex"),
    result: { commit: pr.head, diffSha256: previousSource.diffSha256 }, importedSource: previousSource, reviewedSource: previousSource };
  writeFileSync(receiptPath(f.worktree, ticket), receiptBytes);
  writeFileSync(importWitnessPath(f.worktree), JSON.stringify(witness));
  writeFileSync(join(f.privateDir, "vibe-session.json"), JSON.stringify({ ...f.session, ticket, liveTicket: ticket,
    operator: { ...f.session.operator, name: "Test Operator" }, flagKeys: { surfaces: [] }, status: "handed-off", pullRequest: pr }));
  f.run("switch", "-qc", "vibe/follow-up");
  await followSessionWork(f.worktree);
  writeFileSync(join(f.worktree, "follow-up.txt"), "follow-up changes\n");
  f.run("add", "follow-up.txt");
  f.run("commit", "-qm", "Continue after merge");
  f.run("push", "-qu", "origin", "vibe/follow-up");
  const ticketBody = join(f.privateDir, "ticket.md");
  writeFileSync(ticketBody, "## Acceptance criteria\n\n- [ ] Continue the session on its follow-up branch.\n");
  f.handoff(ticketBody);
  assert.equal(f.witnessProblem(), null);
  const suffix = `-${pr.number}-${pr.head}.json`;
  assert.equal(readFileSync(join(f.privateDir, `branch-cloud-worker-iss-13570${suffix}`), "utf8"), receiptBytes);
  assert.deepEqual(JSON.parse(readFileSync(join(f.privateDir, `branch-vibe-cloud-import${suffix}`), "utf8")), witness);
});

test("a checkout with master as its only base passes handoff and publishes the PR", t => {
  const f = fixture(t, "master");
  assert.match(f.run("ls-remote", "--heads", "origin"), /^[a-f0-9]+\s+refs\/heads\/master$/);
  writeFileSync(join(f.worktree, "change.txt"), "Changes for master\n");
  f.run("add", "change.txt");
  f.run("commit", "-qm", "Change the fixture");
  f.run("push", "-qu", "origin", f.branch);
  f.handoff();
  assert.equal(f.witnessProblem(), null);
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

test("branch bookkeeping accepts Git-valid branch names", async t => {
  const f = fixture(t, "main");
  f.run("switch", "-qc", "vibe/Follow_Up");
  const moved = await followSessionWork(f.worktree);
  assert.equal(moved.branch, "vibe/Follow_Up");
  assert.equal(moved.branchHistory[0].pullRequest, null);
});
