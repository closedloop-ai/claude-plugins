// The cloud coding options of references/cloud.md (ISS-16226 AC-103 to AC-108), in a repository with no provider
// connected. Git, the session scripts, the board and the cloud worker are real; only the provider's cloud is a stand-in,
// which reads its brief the way a cloud session would and commits under an identity of its own.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloudPrProblem, cloudRules, completeFromCommit, dispatchResultBranch, importResult, importWitnessPath, readReceipt, receiptPath, requestDigest, runCloudDispatch, runCommand, saveReceipt, sha256, validateRequest } from "./cloud-worker.mjs";
import { cloudBranchPrefix } from "./cloud-branch.mjs";
import { BOARD, cloudWork, dispatch, FOOTER, job, OPERATOR, program, push, repository, REVIEWED, step, WORKER } from "./cloud-coding-test-fixture.mjs";
import { cleanImportedResultBranch } from "./cloud-import.mjs";
import { defaultBranchName } from "./fetched-default.mjs";

// A provider CLI stand-in on PATH: it runs `cloudWork` in this file's terms, from the brief it is given and nothing else.
const FAKE_CODEX = String.raw`#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("      --cloud  run in the cloud"); process.exit(0); }
const { root, origin, home, footer } = JSON.parse(fs.readFileSync(path.join(__dirname, "cloud.json"), "utf8"));
const brief = args.at(-1);
fs.appendFileSync(path.join(__dirname, "sent.jsonl"), JSON.stringify(args) + "\n");
const branch = /Cloud result branch: (\S+)\. /.exec(brief)[1], base = /Check out ([0-9a-f]{40})/.exec(brief)[1];
const [file] = /another job owns the rest: (.+)\./.exec(brief)[1].split(", ");
const clone = fs.mkdtempSync(path.join(root, "sandbox-"));
const env = Object.assign({}, process.env, { HOME: home, GIT_AUTHOR_NAME: "Cloud Sandbox", GIT_AUTHOR_EMAIL: "sandbox@cloud.example.test",
  GIT_COMMITTER_NAME: "Cloud Sandbox", GIT_COMMITTER_EMAIL: "sandbox@cloud.example.test" });
const git = (...argv) => execFileSync("git", argv, { cwd: clone, env, stdio: "pipe" });
git("clone", "--quiet", origin, ".");
git("fetch", "--quiet", "origin");
git("checkout", "--quiet", "-B", branch, base);
for (const word of ["first", "second", "third"]) {
  fs.appendFileSync(path.join(clone, file), word + "\n");
  git("commit", "--quiet", "-am", "Add the " + word + " step to " + file + footer);
}
git("push", "--quiet", "origin", branch);
const thread = "22222222-2222-4222-8222-" + String(process.pid).padStart(12, "0");
for (const event of [{ type: "thread.started", thread_id: thread }, { type: "turn.started" }, { type: "turn.completed" }]) console.log(JSON.stringify(event));
`;

for (const { name, bound, ticket } of [
  { name: "no provider connected", bound: false, ticket: "ENG-123" },
  { name: "a tracker connected", bound: true, ticket: "ISS-123" },
]) {
  test(`with ${name}, two jobs of one ticket run side by side from a combined branch and keep their commits`, t => {
    const repo = repository(t, { bound });
    const combined = push(repo, "combined-eng-123", { "parser.txt": "one\ncombined\n" });
    repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "claude/ci-");
    const bin = path.join(repo.root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "codex"), FAKE_CODEX, { mode: 0o755 });
    writeFileSync(path.join(bin, "cloud.json"), JSON.stringify({ root: repo.root, origin: repo.origin, home: repo.home, footer: FOOTER }));
    repo.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const board = program(repo);

    const jobs = ["parser", "writer"].map(part => {
      const made = job(repo, `eng-123-${part}`, { ticket, provider: "codex", base: "combined-eng-123", branch: `claude/ci-eng-123-${part}`, files: [`${part}.txt`] });
      repo.run(BOARD, [board, "writer", part, "--tickets", ticket, "--where", "cloud", "--runtime", "codex", "--worktree", made.worktree, "--files", `${part}.txt`]);
      return { ...made, part };
    });
    for (const { file } of jobs) {
      const receipt = repo.run(WORKER, ["dispatch", "--request", file]);
      assert.deepEqual([receipt.status, receipt.baseBranch, receipt.baseCommit], ["completed", "combined-eng-123", combined]);
      assert.match(receipt.resultBranch, /^claude\/ci-eng-123-(?:parser|writer)-[0-9a-f]{32}$/);
    }
    // Someone moves the combined branch before either job is imported.
    push(repo, "combined-eng-123", { "parser.txt": "rewritten\n" }, "origin/combined-eng-123");

    for (const { worktree, file, part } of jobs) {
      const imported = repo.run(WORKER, ["import", "--request", file, "--keep-commits"]);
      assert.equal(imported.commits.length, 3);
      assert.match(imported.changed, new RegExp(`${part}\\.txt`));
      assert.deepEqual(repo.at(worktree, "log", "--reverse", "--format=%s", `${combined}..HEAD`).split("\n"),
        ["first", "second", "third"].map(word => `Add the ${word} step to ${part}.txt`));
      assert.equal(new Set(repo.at(worktree, "log", "--format=%an <%ae> %cn <%ce>", `${combined}..HEAD`).split("\n")).size, 1);
      assert.equal(repo.at(worktree, "log", "-1", "--format=%an <%ae> %cn <%ce>"), Array(2).fill(`${OPERATOR.name} <${OPERATOR.email}>`).join(" "));
      assert.doesNotMatch(repo.at(worktree, "log", "--format=%B", `${combined}..HEAD`), /claude|anthropic|co-authored|generated/i);
      assert.equal(repo.at(worktree, "status", "--porcelain"), "");
      assert.equal(cloudPrProblem(worktree, REVIEWED), null);
      assert.equal(defaultBranchName((...args) => repo.at(worktree, ...args)), "combined-eng-123", "later diffs compare with the combined branch");
    }
    const sent = readFileSync(path.join(bin, "sent.jsonl"), "utf8");
    assert.equal(sent.trim().split("\n").length, 2);
    assert.ok(!sent.toLowerCase().includes(OPERATOR.email) && !sent.includes(OPERATOR.name), "the cloud never receives the operator's identity");
  });
}

test("AC-103 one configured prefix names the branches, and a run already started keeps its own", async t => {
  const repo = repository(t);
  const made = job(repo, "prefix");
  const rules = cloudRules(null);
  const named = branch => validateRequest({ ...made.request(), branch }, rules).branch;
  assert.equal(cloudBranchPrefix(made.worktree), "cloud/");
  assert.equal(named("cloud/widget"), "cloud/widget");
  assert.equal(named("codex-cloud/widget"), "codex-cloud/widget");
  assert.throws(() => named("claude/ci-widget"), /a named cloud branch is required: cloud\//);
  const { receipt } = await dispatch(made, [step("parser.txt", "two")]);

  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "claude/ci-");
  assert.equal(named("claude/ci-ENG-123-parser"), "claude/ci-ENG-123-parser");
  for (const branch of ["codex-cloud/widget", "claude/widget", "claude/ci-", "claude/ci-a..b", "claude/ci-a/b", "claude/ci--a", "claude/ci-a b", "claude/ci-a.lock"]) {
    assert.throws(() => named(branch), /a named cloud branch is required: claude\/ci-/, branch);
  }
  assert.equal(made.request().branch, "cloud/prefix", "the started run still reads, polls and imports under its first name");
  importResult(made.request(), receipt);

  // A retry of a run that began under the old prefix is still that run's branch.
  const again = job(repo, "again", { branch: "claude/ci-again" });
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "team_ci-");
  assert.throws(() => again.request(), /a named cloud branch is required/);
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "claude/ci-");
  const first = await dispatch(again, [step("parser.txt", "two")]);
  saveReceipt(again.worktree, "ENG-123", { ...first.receipt, status: "failed" });
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "team_ci-");
  const retried = await dispatch(again, [step("parser.txt", "three")]);
  assert.match(retried.receipt.resultBranch, /^claude\/ci-again-retry-[0-9a-f]{12}-[0-9a-f]{32}$/);

  for (const prefix of ["refs/heads/", "claude", "../", "-x/", "a..b/", "a b/"]) {
    repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", prefix);
    assert.throws(() => cloudBranchPrefix(made.worktree), /vibe\.cloudBranchPrefix/, prefix);
  }
});

test("AC-103 dispatch refuses the default, the base and another run's branch, and starts nothing", async t => {
  const repo = repository(t);
  push(repo, "work/base", { "parser.txt": "base\n" });
  push(repo, "work/taken", { "parser.txt": "taken\n" });
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "work/");
  const made = job(repo, "refusals", { base: "work/base", branch: "work/mine" });
  const start = () => assert.fail("nothing starts");
  const attempt = branch => runCloudDispatch("dispatch", { ...made.request(), branch }, { start, poll: start });
  await assert.rejects(attempt("work/base"), /is the default or base branch/);
  await assert.rejects(attempt("main"), /is the default or base branch/);
  await assert.rejects(attempt("work/taken"), /already exists on origin and this run did not create it/);
  assert.equal(existsSync(receiptPath(made.worktree, "ENG-123")), false);
});

test("AC-103 a result branch is deleted only with this run's nonce, witness and commit, whatever its prefix", async t => {
  const repo = repository(t);
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "team_ci-");
  const made = job(repo, "cleanup", { branch: "team_ci-cleanup" });
  const { receipt, request } = await dispatch(made, [step("parser.txt", "two")]);
  importResult(request, receipt);
  const calls = [];
  const run = (_command, args) => {
    calls.push(args.slice(2));
    return args[2] === "ls-remote" ? { status: 0, stdout: `${repo.at(made.worktree, "rev-parse", `origin/${receipt.resultBranch}`)}\trefs/heads/${receipt.resultBranch}\n` } : { status: 0 };
  };
  // Every other proof matches these receipts, so only the branch name is left to refuse them.
  const witness = JSON.parse(readFileSync(importWitnessPath(made.worktree), "utf8"));
  const recorded = changed => {
    const next = { ...receipt, ...changed };
    saveReceipt(made.worktree, "ENG-123", next);
    writeFileSync(importWitnessPath(made.worktree), JSON.stringify({ ...witness, receiptSha256: sha256(readFileSync(receiptPath(made.worktree, "ENG-123"))) }));
    return readReceipt(made.worktree, "ENG-123");
  };
  assert.equal(cleanImportedResultBranch(request, recorded({ resultNonce: null, resultBranch: request.branch }), { run }), null, "a name without the run's nonce is not proof");
  assert.equal(cleanImportedResultBranch(request, recorded({ resultBranch: `${request.branch}-${"b".repeat(32)}` }), { run }), null, "another run's nonce is not proof");
  assert.deepEqual(calls, []);
  recorded({});
  assert.equal(cleanImportedResultBranch(request, receipt, { run }).status, "removed");
  assert.match(calls.at(-1)[1], new RegExp(`^--force-with-lease=refs/heads/${receipt.resultBranch}:[0-9a-f]{40}$`));
});

test("AC-104 a job imports any number of commits as one uncommitted change, and only from its own branch and base", async t => {
  const repo = repository(t);
  const base = repo.at(repo.checkout, "rev-parse", "HEAD");
  const made = job(repo, "many");
  const { receipt, sent, request } = await dispatch(made, ["two", "three", "four", "five"].map(word => step("parser.txt", word)));
  assert.match(sent[0], /Make as many commits as the work needs/);
  assert.match(sent[0], /every commit SHA/);
  assert.doesNotMatch(sent[0], /exactly one commit|single commit/);

  const other = `cloud/many-${"c".repeat(32)}`;
  repo.at(repo.origin, "branch", other, receipt.resultBranch);
  saveReceipt(made.worktree, "ENG-123", { ...receipt, resultBranch: other });
  assert.throws(() => importResult(request, readReceipt(made.worktree, "ENG-123")), /is not the one this run was given/);
  const unrelated = push(repo, "later", { "writer.txt": "later\n" });
  repo.at(made.worktree, "fetch", "--quiet", "origin");
  saveReceipt(made.worktree, "ENG-123", { ...receipt, baseCommit: unrelated });
  assert.throws(() => importResult(request, readReceipt(made.worktree, "ENG-123")), /did not start at the requested commit/);
  saveReceipt(made.worktree, "ENG-123", receipt);
  assert.throws(() => importResult(request, receipt, { run: (command, args, options) => args.some(arg => arg.startsWith("+refs/heads/main:"))
    ? { status: 128, stdout: "", stderr: "fatal: could not read from remote repository" } : runCommand(command, args, options) }), /could not read base branch main from origin/);

  importResult(request, receipt);
  assert.equal(repo.at(made.worktree, "rev-parse", "HEAD"), base, "one uncommitted change stays the default");
  assert.equal(repo.at(made.worktree, "diff", "--cached", "--name-only"), "parser.txt");
  assert.equal(readFileSync(path.join(made.worktree, "parser.txt"), "utf8"), "five\n");
});

test("AC-104 a merge commit imports as one change and is refused only when commits are kept", async t => {
  const repo = repository(t);
  const made = job(repo, "merge");
  const { receipt, request } = await dispatch(made, [step("parser.txt", "two"), clone => {
    repo.at(clone, "checkout", "--quiet", "-b", "side", "HEAD~1");
    writeFileSync(path.join(clone, "writer.txt"), "side\n");
    repo.at(clone, "commit", "--quiet", "-am", "side");
    repo.at(clone, "checkout", "--quiet", "-");
    repo.at(clone, "merge", "--quiet", "--no-edit", "side");
  }]);
  assert.throws(() => importResult(request, receipt, { keep: true }), /is a merge, which cannot be kept as one commit; import without --keep-commits/);
  assert.equal(repo.at(made.worktree, "status", "--porcelain"), "");
  importResult(request, receipt);
  assert.equal(repo.at(made.worktree, "diff", "--cached", "--name-only"), "parser.txt\nwriter.txt");
});

test("a dispatch saved by 1.1.241 to 1.1.244 still polls and imports", async t => {
  const repo = repository(t);
  const made = job(repo, "old-receipt");
  const late = job(repo, "old-late");
  const request = made.request();
  assert.deepEqual(Object.keys(request), ["worktree", "ticket", "provider", "model", "reservedVersion", "branch", "repository", "connectorAllowlist", "placement", "evidenceSha256",
    "criteria", "graph", "validationCommands"], "a new field here would change the digest of every saved request");
  const nonce = "a".repeat(32);
  const resultBranch = dispatchResultBranch(request.branch, requestDigest(request), null, nonce);
  // The receipt as those releases wrote it: no base branch, no base commit.
  const saved = { provider: "claude", taskId: "cse_old", runId: "cse_old", sessionId: "cse_old", routineId: "trig_old", environment: { id: "env_old", source: "request" },
    startedAt: new Date().toISOString(), model: request.model, requestDigest: requestDigest(request), resultBranch, resultRepository: "acme/widgets", reservedVersion: "1.2.3", followups: 0, resultNonce: nonce };
  writeFileSync(receiptPath(made.worktree, "ENG-123"), JSON.stringify(saved));
  const base = repo.at(made.worktree, "rev-parse", "HEAD");
  cloudWork(repo, `Cloud result branch: ${resultBranch}. `, [step("parser.txt", "two")], { start: base });
  push(repo, "main", { "writer.txt": "main moved\n" });
  const lateDigest = requestDigest(late.request());
  // The operator turns the new options on before the old run comes back.
  repo.at(repo.checkout, "config", "vibe.cloudBranchPrefix", "claude/ci-");
  const tip = repo.at(repo.origin, "rev-parse", resultBranch);
  assert.equal(completeFromCommit(request, { commit: tip }).wouldChange.completedFrom.base, base);
  const polled = await runCloudDispatch("poll", made.request(), { start: () => assert.fail("the saved run is reused"), poll: receipt => ({ ...receipt, status: "completed" }) });
  assert.equal(polled.taskId, "cse_old");
  importResult(made.request(), polled);
  assert.equal(readFileSync(path.join(made.worktree, "parser.txt"), "utf8"), "two\n");
  assert.deepEqual(readdirSync(made.repo.root).filter(name => name.startsWith("person-")).length, 1);

  // Those briefs named only the branch, so a run could start at a newer main; its diff would carry other people's commits.
  const lateBranch = dispatchResultBranch(late.raw.branch, lateDigest, null, nonce);
  cloudWork(repo, `Cloud result branch: ${lateBranch}. `, [step("parser.txt", "two")], { start: repo.at(repo.origin, "rev-parse", "main") });
  const lateReceipt = { ...saved, status: "completed", requestDigest: lateDigest, resultBranch: lateBranch };
  writeFileSync(receiptPath(late.worktree, "ENG-123"), JSON.stringify(lateReceipt));
  assert.throws(() => importResult(late.request(), lateReceipt), /cloud branch started at [0-9a-f]{40} of main, not the requested commit/);
});
