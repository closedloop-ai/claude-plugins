import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { beginReviewPass, branchReviewPasses, claimReviewMember, recordReviewRegistration, reviewApprovalQuestion } from "./code-review-pass.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";

function fixture(t) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "code-review-pass-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = path.join(home, "source");
  const program = path.join(home, "fleet", "programs", "test");
  const chat = "1f76663b-713d-46cc-a006-c9b26b823291";
  const transcript = path.join(home, ".codex", "sessions", `rollout-test-${chat}.jsonl`);
  mkdirSync(worktree);
  mkdirSync(path.dirname(transcript), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], { encoding: "utf8" }).trim();
  git("init", "-qb", "feature/review");
  writeFileSync(path.join(worktree, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, "file.txt"), "review me\n");
  git("commit", "-qam", "feature");
  writeFileSync(path.join(worktree, ".git", "vibe-session.json"), JSON.stringify({ codexSessions: { orchestrators: [{ id: chat }] } }));
  const reply = (text, prompt = reviewApprovalQuestion("feature/review", 2).slice("Ask the operator: ".length)) => {
    writeFileSync(transcript, [
      { type: "session_meta", payload: { id: chat, source: "cli" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: prompt }] } },
      { timestamp: new Date(2_000).toISOString(), type: "event_msg", payload: { type: "user_message", message: text } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  };
  const dependencies = {
    now: () => 1_000,
    verifyReply: (_program, text, since, options) => recordedOperatorReply(null, text, since, { ...options, home }),
  };
  return { worktree, input: { worktree, base, program }, reply, dependencies, git };
}

test("ISS-15839 a first pass started by helper registration is admitted without a team or matching owner", t => {
  const { worktree } = fixture(t);
  const warnings = [];
  const diagnostics = { warn: message => warnings.push(message) };
  const pass = recordReviewRegistration({ worktree, role: "vibe-database-reviewer", owner: "native-helper" }, diagnostics);
  assert.equal(pass.number, 1);
  assert.match(warnings.join("\n"), /No matching launcher owner/);
  assert.equal(recordReviewRegistration({ worktree, role: "vibe-guardrails-reviewer", owner: "another-helper" }, diagnostics).file, pass.file);
  assert.equal(recordReviewRegistration({ worktree, file: "different-pass-file", role: "vibe-database-reviewer", owner: "other-owner" }, diagnostics).file, pass.file);
  assert.equal(branchReviewPasses(worktree).length, 1);
  assert.throws(() => claimReviewMember(worktree, undefined, "vibe-guardrails-reviewer", "new-launch"),
    { message: reviewApprovalQuestion("feature/review", 2) });
  assert.match(warnings.join("\n"), /pass file differs/);
  assert.match(warnings.join("\n"), /already has a register record/);
});

for (const approval of ["1", "Yes, go ahead.", "Do it", '"I authorize another review for feature/review."', '"Go ahead on ISS-15839."']) {
  test(`ISS-15839 records the operator's plain approval verbatim — ${approval}`, t => {
    const { input, reply, dependencies } = fixture(t);
    assert.equal(beginReviewPass(input, dependencies).number, 1);
    assert.throws(() => beginReviewPass(input, dependencies), { message: reviewApprovalQuestion("feature/review", 2) });
    reply(approval, "Do you approve another run on another branch?");
    assert.throws(() => beginReviewPass({ ...input, approval }, dependencies), /Do you explicitly approve code review pass 2/);
    for (const decline of ["2", "No, don’t run it."]) {
      reply(decline);
      assert.throws(() => beginReviewPass({ ...input, approval: decline }, dependencies), /Do you explicitly approve code review pass 2/);
    }
    reply(approval);
    const approved = beginReviewPass({ ...input, approval }, dependencies);
    assert.equal(approved.number, 2);
    assert.ok(approved.decision);
    assert.throws(() => beginReviewPass({ ...input, approval }, dependencies), /code review pass 3/);
  });
}

test("ISS-15839 source drift, unavailable database evidence and stale member ownership are warnings", t => {
  const { worktree, input } = fixture(t);
  writeFileSync(path.join(worktree, "file.txt"), "dirty\n");
  const warnings = [];
  const dependencies = { warn: message => warnings.push(message),
    check: () => ({ changes: [{ file: "src/schema.ts" }], problems: ["cost evidence missing"], reviewFinding: "unclear-evidence" }) };
  const pass = beginReviewPass(input, dependencies);
  assert.equal(pass.number, 1);
  assert.equal(pass.databaseEvidence, null);
  writeFileSync(path.join(worktree, "file.txt"), "later source\n");
  claimReviewMember(worktree, pass.file, "custom-review", "new-owner", "register", {}, dependencies);
  assert.match(warnings.join("\n"), /uncommitted changes[\s\S]*cost evidence missing[\s\S]*outside the recorded review team[\s\S]*source differs[\s\S]*No matching launcher owner/);
});

test("a review pass keeps its database evidence only when every finding is non-blocking", t => {
  const evidenceFor = advisories => {
    const { input } = fixture(t);
    return beginReviewPass(input, { warn: () => {}, check: () => ({ changes: [{ file: "src/read.ts" }],
      problems: ["account-read: 2% slower"], advisories, reviewFinding: "current-evidence" }) }).databaseEvidence;
  };
  assert.equal(evidenceFor(["account-read: 2% slower"]), "current-evidence");
  assert.equal(evidenceFor(undefined), null);
});

test("a role that has not run joins the latest pass on an unchanged source without its pass file", t => {
  const { worktree, dependencies } = fixture(t);
  const claim = (role, owner) => claimReviewMember(worktree, undefined, role, owner, "launch", {}, dependencies);
  const asks = { message: reviewApprovalQuestion("feature/review", 2) };
  const first = claim("vibe-adversarial-reviewer", "one");
  assert.equal(first.number, 1);
  assert.equal(claim("vibe-verify-worker", "two").file, first.file);
  assert.equal(claim("vibe-guardrails-reviewer", "three").file, first.file);
  assert.equal(branchReviewPasses(worktree).length, 1);
  assert.throws(() => claim("vibe-adversarial-reviewer", "four"), asks, "the role that started the pass ran already");
  assert.throws(() => claim("vibe-guardrails-reviewer", "five"), asks, "a role that joined ran already");
  writeFileSync(path.join(worktree, "file.txt"), "changed since\n");
  assert.throws(() => claim("vibe-storybook-decomposer", "six"), asks, "another source is another pass");
  assert.equal(branchReviewPasses(worktree).length, 1);
});

/** Each launch claims a pass in a process of its own, all at once; the answers are pass files or approval questions. */
async function racingLaunches(worktree, roles) {
  const script = `const { claimReviewMember } = await import(process.argv[1]);
    try { console.log(claimReviewMember(process.argv[2], undefined, process.argv[3], process.argv[4]).file); }
    catch (error) { console.log(error.message); }`;
  const launch = (role, index) => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, new URL("./code-review-pass.mjs", import.meta.url).href, worktree, role, "owner-" + index]);
  return (await Promise.all(roles.map(launch))).map(({ stdout }) => stdout.trim());
}

test("different roles launched together on a branch without a pass share the one that the first of them starts", async t => {
  const { worktree } = fixture(t);
  const answers = await racingLaunches(worktree, ["vibe-adversarial-reviewer", "vibe-guardrails-reviewer", "vibe-verify-worker"]);
  assert.deepEqual(answers, Array(3).fill(branchReviewPasses(worktree)[0].file));
  assert.equal(branchReviewPasses(worktree).length, 1);
});

test("a role whose look came before another role started the pass joins it", t => {
  const { worktree, dependencies } = fixture(t);
  let other;
  // The other role starts the pass between this launch's first look and its own reservation.
  const start = role => claimReviewMember(worktree, undefined, role, role, "launch", {}, dependencies);
  const options = { get base() { other ??= start("vibe-adversarial-reviewer"); return undefined; } };
  const joined = claimReviewMember(worktree, undefined, "vibe-guardrails-reviewer", "late", "launch", options, dependencies);
  assert.equal(joined.file, other.file);
  assert.equal(branchReviewPasses(worktree).length, 1);
});

test("the role that starts a pass cannot join it before its own launch record is written", t => {
  const { worktree, dependencies } = fixture(t);
  beginReviewPass({ worktree, starter: "vibe-guardrails-reviewer" }, dependencies);
  assert.throws(() => claimReviewMember(worktree, undefined, "vibe-guardrails-reviewer", "second", "launch", {}, dependencies),
    { message: reviewApprovalQuestion("feature/review", 2) });
});

test("only one of two launches of a role that race for the open pass joins it", async t => {
  const { worktree, dependencies } = fixture(t);
  const pass = beginReviewPass({ worktree }, dependencies);
  const answers = await racingLaunches(worktree, Array(2).fill("vibe-guardrails-reviewer"));
  assert.equal(answers.filter(answer => answer === pass.file).length, 1, answers.join("\n"));
  assert.equal(answers.filter(answer => answer === reviewApprovalQuestion("feature/review", 2)).length, 1, answers.join("\n"));
});
