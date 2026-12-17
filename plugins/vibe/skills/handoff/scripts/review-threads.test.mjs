import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readReviewHistory, suggestedReviewResult } from "../../vibe/scripts/pr-threads.mjs";
import { DEFERRED_REPLY, takeDeferredReview } from "../../../lib/handoff/scripts/deferred-review.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { checkThreads, deferReviewThread, resolveThreads } from "./review-threads.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "review-threads.mjs");
const SHA = "a".repeat(40);
const WRITER = "writer-123";
const verified = { by: "vibe-guardrails-reviewer", verdict: "verified", evidence: "apps/api/route.ts:42 now rejects it" };

function fixed(threadId, extra = {}) {
  return { threadId, commentId: 7, result: "fixed", fixingCommit: SHA, verification: verified, ...extra };
}

/** A temp folder with a fake gh that logs each call's arguments. */
function workspace(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "review-threads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gh = path.join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${dir}/calls.txt"\necho '{}'\n`);
  chmodSync(gh, 0o755);
  const run = (results, threads) => {
    writeFileSync(path.join(dir, "results.json"), JSON.stringify(results));
    writeFileSync(path.join(dir, "threads.json"), JSON.stringify(threads));
    const out = spawnSync(process.execPath, [SCRIPT, "resolve", "--results", path.join(dir, "results.json"),
      "--threads", path.join(dir, "threads.json"), "--gh", gh], { encoding: "utf8" });
    return { status: out.status, json: JSON.parse(out.stdout) };
  };
  const calls = () => (existsSync(path.join(dir, "calls.txt")) ? readFileSync(path.join(dir, "calls.txt"), "utf8") : "");
  return { dir, run, calls };
}

test("the CLI resolves a verified fix and human rationale in the same run", (t) => {
  const { run, calls } = workspace(t);
  const threads = [
    fixed("T1"),
    { threadId: "T3", commentId: 9, result: "reason", source: "human", reason: "the ticket keeps the old order",
      verification: { ...verified, evidence: "AC-2 and the decision table require this order" } },
  ];
  const { status, json } = run({ writer: WRITER, threads }, threads.map(({ threadId }) => ({ threadId })));
  assert.equal(status, 0);
  assert.deepEqual(json, { ok: true, resolved: ["T1", "T3"], problems: [] });
  assert.deepEqual(calls().split("\n").filter((line) => line.startsWith("id=")), ["id=T1", "id=T3"]);
});

test("malformed or failed rationale verification blocks every resolution in the CLI run", (t) => {
  const { run, calls } = workspace(t);
  const rationale = { threadId: "H1", commentId: 8, result: "reason", reason: "AC-2 requires this order", verification: verified };
  for (const [result, problem] of [
    [{ ...rationale, verification: { ...verified, by: WRITER } }, /other than the writer/],
    [{ ...rationale, verification: { ...verified, by: "vibe-change-worker" } }, /other than the writer/],
    [{ ...rationale, verification: { ...verified, verdict: "not-verified" } }, /verified.*evidence/],
    [{ ...rationale, verification: { ...verified, evidence: " " } }, /verified.*evidence/],
    [{ ...rationale, reason: " " }, /carries its reason/],
    [{ ...rationale, flagGated: true }, /flag-off-equals-main/],
  ]) {
    const { status, json } = run({ writer: WRITER, threads: [fixed("T1"), result] }, [{ threadId: "T1" }, { threadId: "H1" }]);
    assert.equal(status, 1);
    assert.deepEqual(json.resolved, []);
    assert.match(json.problems.join("\n"), problem);
  }
  assert.equal(calls(), "");
});

test("an unverified rationale and a partial fix report problems before any resolution", (t) => {
  const { run, calls } = workspace(t);
  const threads = [
    fixed("T1"),
    { threadId: "H1", commentId: 8, result: "reason", reason: "AC-2 requires this order" },
    { threadId: "T2", commentId: 9, result: "partial", remaining: "the Desktop path still skips the check" },
  ];
  const { status, json } = run({ writer: WRITER, threads }, threads.map(({ threadId }) => ({ threadId })));
  assert.equal(status, 1);
  assert.deepEqual(json, {
    ok: false,
    resolved: [],
    problems: [
      "H1: rationale not independently verified",
      "T2: partial fix is incomplete: the Desktop path still skips the check",
    ],
  });
  assert.equal(calls(), "");
});

test("a failed verification resolves nothing, not even the verified threads", (t) => {
  const { run, calls } = workspace(t);
  const threads = [fixed("T1"), fixed("T2", { verification: { ...verified, by: "vibe-change-worker" } })];
  const { status, json } = run({ writer: WRITER, threads }, [{ threadId: "T1" }, { threadId: "T2" }]);
  assert.equal(status, 1);
  assert.deepEqual(json.resolved, []);
  assert.equal(calls(), "");
});

test("the writer's own word, an unverified verdict, a short SHA or a missing result never resolves", () => {
  for (const [thread, pattern] of [
    [fixed("T1", { verification: { ...verified, by: WRITER } }), /other than the writer/],
    [fixed("T1", { verification: { ...verified, verdict: "not-verified" } }), /has not verified/],
    [fixed("T1", { verification: { ...verified, evidence: " " } }), /has not verified/],
    [fixed("T1", { fixingCommit: "abc123" }), /full fixing commit/],
    [fixed("T1", { flagGated: true }), /flag-off-equals-main/],
    [{ threadId: "T1", commentId: 7, result: "partial" }, /what remains/],
  ]) {
    const result = checkThreads({ writer: WRITER, threads: [thread] }, [{ threadId: "T1" }]);
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), pattern);
  }
  assert.deepEqual(checkThreads({ writer: WRITER, threads: [fixed("T1")] }, [{ threadId: "T1" }, { threadId: "T2" }]).problems,
    ["T2: unresolved thread has no result"]);
  assert.equal(checkThreads({ writer: WRITER, threads: [fixed("T1", { flagGated: true,
    flagOffEqualsMain: "missing-test:R12 flag off matches main" })] }, []).ok, true);
});

test("a later review thread uses the same verified fix as any other thread", () => {
  const thread = fixed("T9", { round: "later" });
  assert.deepEqual(checkThreads({ writer: WRITER, threads: [thread] }, [{ threadId: "T9" }]),
    { ok: true, resolve: ["T9"], problems: [] });
});

test("a bot finding answered with evidence resolves without the verification required for a human rationale", (t) => {
  const { run, calls } = workspace(t);
  const bot = { threadId: "B1", commentId: 9, result: "reason", source: "bot", reason: "does not reproduce",
    evidence: "the story renders the empty state at HEAD; the bot's own #9190 thread asked for the opposite" };
  const human = { threadId: "H1", commentId: 10, result: "reason", reason: "the ticket's AC-2 asks for it", verification: verified };
  const result = run({ writer: WRITER, threads: [bot, human] }, [{ threadId: "B1" }, { threadId: "H1" }]);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(result.json, { ok: true, resolved: ["B1", "H1"], problems: [] });
  assert.deepEqual(calls().split("\n").filter((line) => line.startsWith("id=")), ["id=B1", "id=H1"]);
  const unexplained = checkThreads({ writer: WRITER, threads: [{ ...bot, evidence: "" }] }, [{ threadId: "B1" }]);
  assert.match(unexplained.problems.join(), /evidence/);
  assert.match(checkThreads({ writer: WRITER, threads: [{ ...bot, source: "reviewer" }] }, [{ threadId: "B1" }]).problems.join(), /source must be bot or human/);
});

function historyFixture() {
  const next = "b".repeat(40);
  const time = (day) => `2026-01-0${day}T00:00:00Z`;
  const open = (id, author, head, day, isResolved = false) => ({
    id: `T${id}`, isResolved, comments: { nodes: [{ databaseId: id, author, originalCommit: { oid: head },
      publishedAt: time(day), url: `https://github.com/example/repo/pull/7#discussion_r${id}`, path: "src/example.mjs",
      originalLine: 10, body: "Check the result.\nAdditional context." }] },
  });
  const personal = { login: "fixture-person", __typename: "User" };
  const bot = { login: "fixture-bot", __typename: "Bot" };
  const first = open(1, personal, SHA, 1, true);
  const later = [open(2, personal, next, 2), open(3, bot, next, 2)];
  const page = (key, nodes, endCursor = null) => JSON.stringify({ data: { repository: { pullRequest: {
    [key]: { nodes, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } },
  } } } });
  return readReviewHistory("example/repo", 7, { run(_command, args) {
    if (args.some(arg => arg.includes("query=") && arg.includes("reviews(first:"))) {
      return page("reviews", [{ submittedAt: time(1), commit: { oid: SHA } }, { submittedAt: time(2), commit: { oid: next } }]);
    }
    return args.includes("cursor=after-first") ? page("reviewThreads", later) : page("reviewThreads", [first], "after-first");
  } });
}

test("the first reviewed head includes resolved threads and both author types defer on a later head", (t) => {
  const { dir } = workspace(t);
  git(dir, ["init", "-q"]);
  const [first, ...later] = historyFixture();
  assert.equal(first.round, 1);
  assert.equal(first.resolved, true);
  const replies = [], resolutions = [];
  const decisions = later.map(thread => {
    assert.equal(thread.round, 2);
    return { threadId: thread.threadId, commentId: thread.commentId, result: suggestedReviewResult(thread) };
  });
  const result = resolveThreads({ writer: WRITER, threads: decisions }, later, undefined, id => resolutions.push(id),
    (decision, resolve) => deferReviewThread({ worktree: dir, ticket: "TASK-5", repo: "example/repo", pr: 7,
      thread: later.find(thread => thread.threadId === decision.threadId), result: decision,
      reply: (...args) => replies.push(args), resolve }));
  const receipts = result.deferred;
  assert.deepEqual(result.resolved, ["T2", "T3"]);
  assert.deepEqual(replies, [[2, "Deferred to the next PR."], [3, "Deferred to the next PR."]]);
  assert.deepEqual(resolutions, ["T2", "T3"]);
  for (const row of receipts) assert.deepEqual({ ...row, link: row.link.replace(/discussion_r[23]/, "discussion_rX") }, {
    ticket: "TASK-5", pr: "example/repo#7", link: "https://github.com/example/repo/pull/7#discussion_rX",
    path: "src/example.mjs", line: 10, summary: "Check the result. Additional context.",
  });
  git(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  const next = path.join(dir, "next");
  git(dir, ["worktree", "add", "-qb", "next", next]);
  assert.deepEqual(takeDeferredReview(next, "TASK-6"), []);
  assert.deepEqual(takeDeferredReview(next, "TASK-5").sort((a, b) => a.link.localeCompare(b.link)), receipts);
  assert.deepEqual(takeDeferredReview(next, "TASK-5"), []);
});

test("a confirmed prior deferral is safe to retry", (t) => {
  const { dir } = workspace(t);
  git(dir, ["init", "-q"]);
  const [, row] = historyFixture();
  const thread = { ...row, resolved: true, ownReply: DEFERRED_REPLY };
  const args = { worktree: dir, ticket: "TASK-5", repo: "example/repo", pr: 7, thread,
    result: { threadId: thread.threadId, commentId: thread.commentId },
    reply: () => assert.fail("a prior reply already exists"), resolve: () => assert.fail("the thread is already resolved") };
  assert.deepEqual(deferReviewThread(args), deferReviewThread(args));
  assert.equal(takeDeferredReview(dir, "TASK-5").length, 1);
});

test("a passing later-round fix already in the worktree can ship and be resolved as fixed", (t) => {
  const { dir } = workspace(t);
  git(dir, ["init", "-q"]);
  const commit = (...args) => git(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", ...args]);
  const file = path.join(dir, "result.mjs");
  writeFileSync(file, 'throw new Error("wrong result");\n');
  git(dir, ["add", "result.mjs"]);
  commit("-m", "base");
  const parent = git(dir, ["rev-parse", "HEAD"]);
  writeFileSync(file, 'process.exitCode = 0;\n');
  const row = historyFixture()[1];
  const evidence = { alreadyFixed: true, targetedTestsPassed: spawnSync(process.execPath, [file]).status === 0 };
  assert.equal(git(dir, ["rev-parse", "HEAD"]), parent);
  assert.equal(suggestedReviewResult(row, { ...evidence, targetedTestsPassed: false }), "deferred");
  assert.equal(suggestedReviewResult(row, evidence), "fixed");
  git(dir, ["add", "result.mjs"]);
  commit("-m", "tested fix");
  const repo = path.join(dir, "remote.git");
  git(dir, ["init", "--bare", "-q", repo]);
  git(dir, ["push", repo, "HEAD:refs/heads/review-fixes"]);
  const resolved = [];
  const thread = fixed(row.threadId, { commentId: row.commentId, fixingCommit: git(dir, ["rev-parse", "HEAD"]) });
  assert.equal(git(repo, ["rev-parse", "refs/heads/review-fixes"]), thread.fixingCommit);
  const result = resolveThreads({ writer: WRITER, threads: [thread] }, [row], undefined, id => resolved.push(id));
  assert.deepEqual(result.resolved, [row.threadId]);
  assert.deepEqual(resolved, [row.threadId]);
  assert.notEqual(thread.fixingCommit, parent);
});

test("the three review entry points prescribe the same author-independent round rule", () => {
  const paths = [
    "../references/handoff-pr.md",
    "../../pr-takeover/SKILL.md",
    "../../../agents/vibe-environment-worker.md",
  ];
  for (const file of paths) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(text.split("Fix review threads from the first reviewed head. Defer later rounds unless the fix already passes targeted tests, with or without a commit.").length, 2, file);
  }
  assert.equal(DEFERRED_REPLY, "Deferred to the next PR.");
});
