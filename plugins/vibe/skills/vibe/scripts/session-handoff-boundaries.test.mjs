import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { moveBranch } from "./vibe-session-worktrees.mjs";
import { execCommand } from "./ws3-exec.mjs";

const cli = fileURLToPath(new URL("./vibe-sessions.mjs", import.meta.url));
const flags = fileURLToPath(new URL("./flag-keys.mjs", import.meta.url));

test("a finished fleet writer rebinds to the checked-out branch and next ticket after a proven merge", t =>
  exerciseFleetRebind(t, { sameTicket: false }));

test("a finished fleet writer rebinds a same-ticket follow-up only after its previous PR merges", t =>
  exerciseFleetRebind(t, { sameTicket: true }));

async function exerciseFleetRebind(t, { sameTicket }) {
  const { parseCli, run, loadState, requireResumeSession, saveState } = await import("../../fleet-orchestrator/scripts/codex-session.mjs");
  const f = fixture(t, "main");
  const ticket = "ISS-13570";
  const next = sameTicket ? ticket : "ISS-13571";
  const stateDir = join(f.privateDir, "fleet");
  mkdirSync(stateDir);
  const saved = { cwd: f.worktree, threadId: "writer-thread", ticket, turns: [] };
  saveState(stateDir, "writer", saved);
  const session = { ...f.session, ticket, liveTicket: ticket, liveTicketCreatedBySession: true,
    livePlan: "PLN-10", livePlanStatus: "APPROVED", memberTickets: ["ISS-13569"], status: "handed-off", pullRequest: null };
  const sessionFile = join(f.privateDir, "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify(session));
  const writerFile = join(f.privateDir, "vibe-writer.json");
  const binding = { agentRoot: "/fixture/vibe", agentName: "vibe-change-worker", digest: "a".repeat(64), capabilities: [] };
  const writer = { version: 1, worktree: f.worktree, branch: f.branch, runtime: "codex", workerId: "delegated-worker",
    binding, started: true, pending: [], completed: ["old-request"], migrations: [] };
  writeFileSync(writerFile, JSON.stringify(writer));
  f.run("commit", "--allow-empty", "-qm", "Complete the first ticket");
  const previousHead = f.run("rev-parse", "HEAD");
  f.run("switch", "-q", "--detach", f.baseCommit);
  f.run("commit", "--allow-empty", "-qm", "Squash merge the first ticket");
  const newBase = f.run("rev-parse", "HEAD");
  f.run("push", "-q", "origin", "HEAD:refs/heads/main");
  f.run("switch", "-qc", "vibe/follow-up");
  const options = parseCli(["rebind", stateDir, "writer", "--ticket", next, "--merged-pr", "5"]);
  let prState = "OPEN";
  let priorPr = { repo: "example/handoff", number: 5, head: previousHead, branch: f.branch };
  let prReads = 0;
  const deps = { control: { identityOf: () => "fixture identity" }, rebindReadPr: (repo, number) => {
    assert.equal(repo, priorPr.repo);
    assert.equal(number, priorPr.number);
    prReads++;
    return { ...priorPr, state: prState };
  } };
  const client = { request: async (method) => {
    if (method === "thread/read") return { thread: { id: saved.threadId, status: { type: "idle" }, cwd: f.worktree } };
    if (method === "thread/turns/list") return { data: [{ id: "old-turn", status: "completed" }] };
    throw new Error(`unexpected ${method}`);
  } };
  await assert.rejects(run(client, options, deps), /merged pull request/);
  assert.deepEqual(loadState(stateDir, "writer"), saved);
  assert.deepEqual(JSON.parse(readFileSync(sessionFile, "utf8")), session);
  assert.deepEqual(JSON.parse(readFileSync(writerFile, "utf8")), writer);
  prState = "MERGED";
  writeFileSync(writerFile, JSON.stringify({ ...writer, pending: [{ id: "queued", input: "Finish the old ticket" }] }));
  await assert.rejects(run(client, options, deps), /Close the existing writer turn and queue/);
  assert.equal(loadState(stateDir, "writer").ticket, ticket);
  writeFileSync(writerFile, JSON.stringify(writer));
  await run(client, options, deps);
  assert.equal(loadState(stateDir, "writer").threadId, saved.threadId);
  assert.equal(loadState(stateDir, "writer").ticket, next);
  const moved = JSON.parse(readFileSync(join(f.privateDir, "vibe-session.json"), "utf8"));
  assert.equal(moved.ticket, next);
  assert.equal(moved.branch, "vibe/follow-up");
  assert.equal(moved.baseCommit, newBase);
  assert.equal(moved.status, "active");
  assert.equal(moved.pullRequest, null);
  assert.equal(moved.branchHistory.at(-1).previousTicket, ticket);
  assert.equal(moved.branchHistory.at(-1).nextTicket, next);
  assert.equal(moved.liveTicketCreatedBySession, sameTicket);
  assert.equal(moved.livePlan, sameTicket ? session.livePlan : null);
  assert.equal(moved.livePlanStatus, sameTicket ? session.livePlanStatus : null);
  assert.deepEqual(moved.memberTickets, sameTicket ? session.memberTickets : []);
  assert.deepEqual(moved.branchHistory.at(-1).pullRequest, { repo: "example/handoff", number: 5, head: previousHead });
  assert.deepEqual(JSON.parse(readFileSync(join(f.privateDir, `vibe-writer-5-${previousHead}.json`), "utf8")), writer);
  assert.deepEqual(JSON.parse(readFileSync(writerFile, "utf8")), { ...writer, branch: moved.branch, completed: [] });
  // A retry repairs the fleet ticket even if the session and writer records already moved.
  saveState(stateDir, "writer", saved);
  const readsBeforeRetry = prReads;
  await run(client, options, deps);
  assert.equal(prReads, readsBeforeRetry);
  assert.equal(loadState(stateDir, "writer").ticket, next);
  assert.equal(requireResumeSession(loadState(stateDir, "writer"), f.worktree, `$vibe ${next}`).branch, moved.branch);

  if (!sameTicket) return;
  f.run("commit", "--allow-empty", "-qm", "Complete the follow-up");
  priorPr = { repo: "example/handoff", number: 6, head: f.run("rev-parse", "HEAD"), branch: moved.branch };
  writeFileSync(sessionFile, JSON.stringify({ ...moved, pullRequest: { repo: priorPr.repo, number: priorPr.number, head: priorPr.head } }));
  f.run("switch", "-qc", "vibe/follow-up-rv2", newBase);
  const second = parseCli(["rebind", stateDir, "writer", "--ticket", ticket]);
  await run(client, second, deps);
  assert.equal(prReads, readsBeforeRetry + 1);
  const resumed = requireResumeSession(loadState(stateDir, "writer"), f.worktree, `$vibe ${ticket}`);
  assert.equal(resumed.branch, "vibe/follow-up-rv2");
  assert.deepEqual(resumed.branchHistory.map(entry => entry.pullRequest.number), [5, 6]);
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
  const run = (...args) => git(worktree, args, home.home);
  const privateDir = run("rev-parse", "--absolute-git-dir");
  const body = join(privateDir, "body.md");
  writeFileSync(body, "Delivery placement: unrelated: temporary branch lifecycle fixture\n");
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
  return { worktree, branch, baseCommit, session: created.json.session, privateDir, body, run, handoff, witnessProblem };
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
  await moveBranch(f.worktree, () => ({ ...pr, branch: f.branch, state: "MERGED" }));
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

test("a branch move refuses a Git-valid name outside the canonical session history format", async t => {
  const f = fixture(t, "main");
  const pr = { repo: "example/handoff", number: 5, head: f.baseCommit };
  const recordPath = join(f.privateDir, "vibe-session.json");
  const prior = JSON.stringify({ ...f.session, status: "handed-off", pullRequest: pr });
  writeFileSync(recordPath, prior);
  f.run("switch", "-qc", "vibe/Follow_Up");
  await assert.rejects(moveBranch(f.worktree, () => ({ ...pr, branch: f.branch, state: "MERGED" })),
    /canonical Vibe branch history/);
  assert.equal(readFileSync(recordPath, "utf8"), prior);
});
