import { approvedRulingSkillIds } from "../../../lib/fleet-orchestrator/scripts/ruling-skill-ids.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { askQuestion, asksLeaveForInScopeWork, checkQuestionRulings, waitsForPerson } from "./session-questions.mjs";
import { makeCheckout, makeHome, mainSyncRecipeFiles, nativeHomeFixture, runNode } from "./test-fixtures.mjs";
import { bindChat } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { writeSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";
import { recordHookSkill } from "../../../hooks/hook-session-scope.mjs";
import { resumedCodexReply } from "../../../hooks/codex-reply-test-fixtures.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const QUESTIONS = path.join(DIR, "session-questions.mjs");
const SESSIONS = path.join(DIR, "vibe-sessions.mjs");
const OPERATOR_ARGS = ["--operator-id", "user-operator", "--operator-email", "operator@example.com"];
const WORDING = "What should the page say?";

function setup(t) {
  const fixture = makeHome("vibe-questions-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "Source", "symphony-alpha");
  makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: mainSyncRecipeFiles() });
  const dir = path.join(fixture.home, ".codex", "vibe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "config.json"), `${JSON.stringify({ repo: checkout })}\n`);
  return { ...fixture, checkout };
}

function questions(home, args) {
  return runNode(QUESTIONS, args, home);
}

test("a question already asked is never asked again, answered or still waiting", (t) => {
  const { home } = setup(t);
  const first = questions(home, ["ask", "--key", "page-wording", "--question", WORDING]);
  assert.equal(first.json.ask, true);
  const repeat = questions(home, ["ask", "--key", "page-wording", "--question", "Keep today's words, or new text?"]);
  assert.equal(repeat.json.ask, false);
  assert.equal(repeat.json.question, WORDING);
  assert.equal(repeat.json.answer, null);
  const answered = questions(home, ["answer", "--key", "page-wording", "--answer", "Use the words from the screenshot"]);
  assert.equal(answered.json.ok, true);
  const later = questions(home, ["ask", "--key", "page-wording", "--question", WORDING]);
  assert.equal(later.json.ask, false);
  assert.equal(later.json.answer, "Use the words from the screenshot");
  assert.equal(questions(home, ["list"]).json.questions.length, 1);
});

test("questions asked before the session exists move onto the new session and survive a relaunch", (t) => {
  const { home } = setup(t);
  questions(home, ["ask", "--key", "page-wording", "--question", WORDING]);
  questions(home, ["answer", "--key", "page-wording", "--answer", "Docker's words"]);
  const created = runNode(SESSIONS, ["new", "--slug", "handoff-page", "--summary", "Redesign the page", "--mode", "seeded",
    ...OPERATOR_ARGS], home);
  assert.equal(created.json.ok, true, created.json.error);
  const worktree = created.json.session.worktree;
  assert.equal(created.json.session.questions[0].answer, "Docker's words");
  assert.equal(existsSync(path.join(home, ".codex", "vibe", "startup-questions.json")), false);
  // A fresh process, as after a relaunch or a resumed conversation, still knows the answer.
  const again = questions(home, ["ask", "--worktree", worktree, "--key", "page-wording", "--question", WORDING]);
  assert.equal(again.json.ask, false);
  assert.equal(again.json.answer, "Docker's words");
  const shown = runNode(SESSIONS, ["show", "--worktree", worktree], home);
  assert.equal(shown.json.session.questions.length, 1);
  const newOne = questions(home, ["ask", "--worktree", worktree, "--key", "button-label", "--question", "What should the button say?"]);
  assert.equal(newOne.json.ask, true);
});

test("reset clears only the questions kept before a session exists", (t) => {
  const { home } = setup(t);
  const sample = ["ask", "--key", "sample-data", "--question", "Start with example data?", "--default", "start with example data", "--deadline-minutes", "30"];
  questions(home, sample);
  assert.equal(questions(home, ["reset"]).json.ok, true);
  assert.equal(questions(home, sample).json.ask, true);
  const refused = questions(home, ["reset", "--worktree", home]);
  assert.equal(refused.status, 1);
});

test("an answer needs a recorded question and keys stay plain identifiers", () => {
  assert.throws(() => askQuestion([], { key: "Page Wording", question: WORDING }), /--key/);
  assert.throws(() => askQuestion([], { key: "page-wording", question: " " }), /--question/);
  const { questions: recorded } = askQuestion([], { key: "page-wording", question: WORDING, now: "2026-10-15T00:00:00.000Z" });
  assert.deepEqual(recorded, [{ key: "page-wording", question: WORDING, waitsForPerson: true, askedAt: "2026-10-15T00:00:00.000Z",
    answer: null, answeredAt: null }]);
});

test("a product question without cited code or data model is asked and marked, and one with the citation keeps it", () => {
  const fallback = { fallback: "allow it, as the schema does", deadlineMinutes: "30" };
  const uncited = askQuestion([], { key: "bulk-owner", question: "Can owners change in bulk?", product: true, ...fallback });
  assert.equal(uncited.result.ask, true);
  assert.deepEqual([uncited.result.codeEvidence, uncited.result.codeEvidenceMissing], [null, true]);
  const { questions } = askQuestion([], {
    key: "bulk-owner", question: "Can owners change in bulk?", product: true, codeEvidence: "packages/branches/schema.ts:42", ...fallback,
  });
  assert.equal(questions[0].product, true);
  assert.equal(questions[0].codeEvidence, "packages/branches/schema.ts:42");
});

test("answering an unrecorded question is refused", (t) => {
  const { home } = setup(t);
  const result = questions(home, ["answer", "--key", "button-label", "--answer", "Proceed"]);
  assert.equal(result.status, 1);
  assert.match(result.json.error, /record it with ask first/);
});

test("permission to do in-scope engineering work is refused; flags, product calls, destruction and credentials still wait", () => {
  const goAhead = [
    "May I update the two other test files my change broke?",
    "Pending authorization to repair five stale Desktop tests; OK to proceed?",
    "Should I merge main now or hold the push for the other PR?",
    "Do I have approval to rerun the failing check?",
  ];
  for (const question of goAhead) {
    assert.equal(asksLeaveForInScopeWork(question), true, question);
    assert.throws(() => askQuestion([], { key: "go-ahead", question }), /in-scope work never waits for authorization/);
  }
  const waits = [
    "May I add the new feature flag key for this screen?",
    "Should I delete the old branch and discard its stash?",
    "Can owners change in bulk?",
    "Which wording should the empty state use?",
    "May I sign in to the preview with your account?",
    "Should I skip the tests for the two tickets the plan calls out of scope?",
  ];
  for (const question of waits) assert.equal(asksLeaveForInScopeWork(question), false, question);
  assert.equal(askQuestion([], { key: "flag-key", question: waits[0] }).result.ask, true);
});

test("a question carries a default and a deadline, except flag, copy, destructive, credential and scope questions (7 quiet hours)", (t) => {
  const sort = "Sort the board by rank or by updated time?";
  assert.equal(waitsForPerson(sort), false);
  assert.throws(() => askQuestion([], { key: "board-sort", question: sort }), /--default .* --deadline-minutes/);
  assert.throws(() => askQuestion([], { key: "board-sort", question: sort, fallback: "rank", deadlineMinutes: "0" }), /--deadline-minutes/);
  assert.throws(() => askQuestion([], { key: "board-sort", question: sort, fallback: "rank", deadlineMinutes: "31" }), /--deadline-minutes <1 to 30>/, "a default applies within 30 minutes");
  const { result } = askQuestion([], { key: "board-sort", question: sort, fallback: "sort by rank, as the shipped list does", deadlineMinutes: "30", now: "2026-10-22T05:45:00.000Z" });
  assert.equal(result.deadlineAt, "2026-10-22T06:15:00.000Z");
  assert.equal(result.ifNoAnswer, "If no answer by 2026-10-22T06:15:00.000Z: sort by rank, as the shipped list does");
  for (const question of ["May I add the new feature flag key for this screen?", "Add the new feature switch `branches-list-v2`?", "Which wording should the empty state use?", "Should I delete the old branch?", "Should I skip the two tickets?"]) {
    assert.equal(waitsForPerson(question), true, question);
    const waiting = askQuestion([], { key: "waits", question }).result;
    assert.equal(waiting.waitsForPerson, true);
    assert.equal(waiting.ifNoAnswer, undefined, "no default is applied without the person");
  }
  const { home } = setup(t);
  const cli = questions(home, ["ask", "--key", "board-sort", "--question", sort, "--default", "rank", "--deadline-minutes", "20"]);
  assert.equal(cli.json.ok, true);
  assert.match(cli.json.ifNoAnswer, /^If no answer by \S+Z: rank$/);
  assert.equal(questions(home, ["ask", "--key", "other", "--question", sort]).status, 1);
});

test("a question never holds a pull request (#9118)", () => {
  const fallback = { fallback: "rank", deadlineMinutes: "30" };
  for (const question of [
    "Sort by rank or updated? Holding auto-merge on #9118 pending your answer.",
    "Rank or updated? I'm keeping the PR on hold until you answer.",
    "Rank or updated? We should hold the PR until you pick the sort.",
  ]) {
    assert.throws(() => askQuestion([], { key: "board-sort", question, ...fallback }), /never holds a pull request/, question);
  }
  assert.equal(askQuestion([], { key: "board-sort", question: "Sort by rank or updated? The PR ships with rank; the other order is a follow-up.", ...fallback }).result.ask, true);
});


test("question lookup finds a prior answer quoted under a heading in this chat's program", (t) => {
  const fixture = makeHome("ruling-question-");
  t.after(fixture.cleanup);
  const { home } = fixture;
  const chat = "sample-ruling-chat";
  const fleet = path.join(home, "fleet");
  const program = path.join(fleet, "programs", "delivery");
  const entry = "## 2031-03-04, operator (chat): Labels\n\n> Use violet ink.";
  mkdirSync(program, { recursive: true });
  bindChat(chat, fleet, "delivery", { HOME: home });
  writeFileSync(path.join(program, "rulings.md"), entry + "\n");
  assert.deepEqual(checkQuestionRulings("Should we use violet ink?", { chat, home }),
    { allowed: false, rulings: [entry] });

  const alternate = '- Clarification (operator, March 4, chat): "Use violet ink."';
  writeFileSync(path.join(program, "rulings.md"), alternate + "\n");
  assert.deepEqual(checkQuestionRulings("Should we use violet ink?", { chat, home }),
    { allowed: false, rulings: [alternate] });

  writeFileSync(path.join(program, "rulings.md"), '> "Use violet ink."\n');
  assert.deepEqual(checkQuestionRulings("Should we use violet ink?", { chat, home }),
    { allowed: true, rulings: [], evidenceGaps: ["rulings.md: 1 unread ruling candidate at line 1"] });
});

test("question lookup uses the recorded operator and lets an unattributed or agent note through", (t) => {
  const { home, checkout } = setup(t);
  const chat = "attribution-question-chat";
  const fleet = path.join(home, "fleet");
  const program = path.join(fleet, "programs", "delivery");
  mkdirSync(program, { recursive: true });
  bindChat(chat, fleet, "delivery", { HOME: home });
  writeSessionRecord(checkout, { operator: { id: "operator", email: "operator@example.com", name: "Archive Owner" } });

  const rulings = path.join(program, "rulings.md");
  const options = { chat, home, cwd: checkout };
  const question = "Should we paint the shelf blue?";
  writeFileSync(rulings, [
    "- Evidence (2031-03-04): Paint the shelf blue.",
    '- Correction (questions desk, 2031-03-04): "Paint the shelf blue."',
  ].join("\n"));
  assert.deepEqual(checkQuestionRulings(question, options), {
    allowed: true, rulings: [], evidenceGaps: ["rulings.md: 2 unread ruling candidates at lines 1-2"],
  });

  const decision = "- Archive Owner (2031-03-04, chat): Paint the shelf blue.";
  writeFileSync(rulings, decision + "\n");
  assert.deepEqual(checkQuestionRulings(question, options), { allowed: false, rulings: [decision] });
});

test("ISS-16226 question lookup reads the program that registers this checkout", (t) => {
  const { home, checkout } = setup(t);
  const fleet = path.join(home, "fleet");
  const decision = "- Operator (2031-03-04, chat): Paint the shelf blue.";
  for (const name of ["delivery", "other"]) {
    mkdirSync(path.join(fleet, "programs", name), { recursive: true });
    bindChat(`${name}-lead-chat`, fleet, name, { HOME: home });
  }
  writeFileSync(path.join(fleet, "programs", "delivery", "rulings.md"), decision + "\n");
  writeFileSync(path.join(fleet, "programs", "delivery", "board.json"), JSON.stringify({ writers: { w: { worktree: checkout } } }));
  const ask = (chat) => checkQuestionRulings("Should we paint the shelf blue?", { chat, home, cwd: checkout });
  assert.deepEqual(ask("unbound-writer-chat"), { allowed: false, rulings: [decision] });
  assert.deepEqual(ask("other-lead-chat"), { allowed: true, rulings: [] }, "two different programs supply no ruling");
});

function checkOperatorRuling(t, { resumed = false, skills = false } = {}) {
  const fixture = makeHome("ruling-question-");
  t.after(fixture.cleanup);
  const { home } = fixture;
  const chat = "ruling-question-chat";
  const fleet = path.join(home, "fleet");
  const program = path.join(fleet, "programs", "delivery");
  const rulings = path.join(program, "rulings.md");
  mkdirSync(program, { recursive: true });
  bindChat(chat, fleet, "delivery", { HOME: home });
  recordHookSkill(chat, "vibe:fleet-orchestrator", home);
  writeFileSync(rulings, "# Rulings\n");
  const directory = path.join(home, ".codex", "sessions", "2026", "12", "07");
  mkdirSync(directory, { recursive: true });
  const transcript = path.join(directory, "rollout-2026-12-07T11-00-00-" + chat + ".jsonl");
  const append = row => writeFileSync(transcript, JSON.stringify(row) + "\n", { flag: "a" });
  append({ type: "session_meta", payload: { id: chat } });
  const answer = skills ? "Use /review-kit:verify but not $other-review." : "Authorize writer: ISS-15204";
  const row = (type, message) => ({ timestamp: "2026-12-07T11:10:00Z", type: "event_msg", payload: { type, message } });
  append(row("user_message", answer));
  const env = { HOME: home, CODEX_THREAD_ID: chat, CLAUDE_CODE_SESSION_ID: "", CODEX_HOME: "", ...nativeHomeFixture(home) };
  const cli = (...args) => runNode(QUESTIONS, args, home, env);
  const alternate = path.join(home, "caller-store", "sessions", path.basename(transcript));
  mkdirSync(path.dirname(alternate), { recursive: true });
  writeFileSync(alternate, readFileSync(transcript));
  const redirected = runNode(QUESTIONS, ["ask", "--key", "redirected", "--question", "Authorize a plain writer for ISS-15204?",
    "--default", "keep the launch blocked", "--deadline-minutes", "5", "--transcript", alternate],
  home, { ...env, CODEX_HOME: path.dirname(path.dirname(alternate)) });
  assert.equal(redirected.status, 0, redirected.stderr);
  assert.match(redirected.stderr, /^Warning \[QUESTION_TRANSCRIPT_UNVERIFIED\]: question redirected is saved without its operator chat transcript: Use the native transcript/m);
  assert.match(redirected.stderr, /^VIBE_POLICY_ADVISORY \{"code":"QUESTION_TRANSCRIPT_UNVERIFIED".*"recorded":true\}$/m);
  assert.equal(redirected.json.rulingTranscript, undefined);
  const ask = cli("ask", "--key", "writer", "--question", "Authorize a plain writer for ISS-15204?",
    "--default", "keep the launch blocked", "--deadline-minutes", "5", "--transcript", transcript);
  const other = cli("ask", "--key", "other", "--question", "Authorize a different writer for ISS-15204?",
    "--default", "keep the other launch blocked", "--deadline-minutes", "5", "--transcript", transcript);
  assert.equal(other.json.ask, true);
  const record = () => cli("record-ruling", "--key", "writer", "--ticket", "ISS-15204", "--answer", answer,
    ...(skills ? ["--skill-id", "review-kit:verify"] : []));
  const unverified = (result, key, message) => {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([result.json.recorded, result.json.answer], [false, answer], message);
    assert.match(result.stderr, new RegExp(`^Warning \\[RULING_REPLY_UNVERIFIED\\]: the answer to ${key} for ISS-15204 has no verified operator reply: no operator reply starting "Question: ${key}" gives this answer`, "m"), message);
    assert.match(result.stderr, /^VIBE_POLICY_ADVISORY \{"code":"RULING_REPLY_UNVERIFIED".*"recorded":true\}$/m, message);
    assert.equal(readFileSync(rulings, "utf8"), "# Rulings\n", `${message}: nothing unverified reaches rulings.md`);
  };
  unverified(record(), "writer", "a reply before the question does not count");
  append(row("agent_message", answer));
  unverified(record(), "writer", "orchestrator text does not count");
  append(row("user_message", answer));
  unverified(cli("record-ruling", "--key", "other", "--ticket", "ISS-15204", "--answer", answer), "other", "an unkeyed answer does not verify the other question");
  unverified(record(), "writer", "an unkeyed answer cannot resolve either registered question");
  const keyedReply = `Question: writer\n${answer}`;
  const replyRecords = resumed ? resumedCodexReply(keyedReply) : [row("user_message", keyedReply)];
  replyRecords.forEach(append);
  unverified(cli("record-ruling", "--key", "other", "--ticket", "ISS-15204", "--answer", answer), "other", "a reply keyed to another question does not verify this one");
  const kept = cli("list").json.questions.find((entry) => entry.key === "other");
  assert.equal(kept.answer, answer, "the unverified answer is kept on its question");
  const recorded = record();
  assert.equal(ask.status, 0, ask.json.error);
  assert.equal(recorded.status, 0, recorded.json.error);
  const saved = readFileSync(rulings, "utf8");
  if (skills) {
    assert.match(saved, /^- Ruling .*: Answer: "Use \/review-kit:verify but not \$other-review\."; Question: /m);
    assert.match(saved, /^<!-- vibe-skill-ids-for: [a-f0-9]{64} \["review-kit:verify"\] -->$/m);
    assert.deepEqual([...approvedRulingSkillIds(saved)], ["review-kit:verify"]);
    assert.deepEqual([...approvedRulingSkillIds(saved.replace('["review-kit:verify"]', "[]"))], [],
      "resume obeys the structured record even when the human wording names a skill");
  } else {
    assert.match(saved, /operator message: chat.*"Authorize writer: ISS-15204"/);
    assert.doesNotMatch(saved, /vibe-skill-ids-for:/, "an answer without approved skills needs no receipt");
  }
  assert.equal(record().status, 0);
  assert.equal(readFileSync(rulings, "utf8"), saved, "retry is idempotent");
}

test("ISS-15204 records only the operator's actual writer authorization from the question chat", (t) => {
  checkOperatorRuling(t);
});

test("the ruling CLI records a keyed response-only reply in a resumed Codex rollout", (t) => {
  checkOperatorRuling(t, { resumed: true });
});

test("a verified operator reply preserves its wording and records the approved skill IDs at capture", (t) => {
  checkOperatorRuling(t, { skills: true });
});
