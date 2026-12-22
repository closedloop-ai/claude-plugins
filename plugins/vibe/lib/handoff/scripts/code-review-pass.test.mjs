import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
