import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { answerDecision, closeDecisionsForPr, parkedFindings, recordDecision, renderAttention } from "./pr-decisions.mjs";

const REPO = "acme/app";
const OTHER_REPO = "acme/site";
const PR = 7;
const MERGE = "merge-order";
const FLAG = "flag-default";
const MERGE_QUESTION = "Merge before the release cut?";
const FLAG_QUESTION = "Ship with the flag on by default?";
const START = Date.parse("2026-12-01T12:00:00.000Z");

function at(minutes) {
  return START + minutes * 60_000;
}

function program(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-pr-decisions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ask(dir, fields = {}) {
  return recordDecision(dir, { repo: REPO, pr: PR, decisionId: MERGE, question: MERGE_QUESTION, now: at(0), ...fields });
}

function parked(repo, pr, decisionId, minutes, question) {
  return `PARKED-PR ${repo}#${pr} ${decisionId} age=${minutes}m: ${question}`;
}

test("a new decision stays quiet before the age", async t => {
  const dir = program(t);
  await ask(dir, { writer: "writer-a" });
  assert.deepEqual(parkedFindings(dir, { now: at(0) }), []);
  assert.deepEqual(parkedFindings(dir, { now: at(30) - 1 }), []);
  assert.deepEqual(parkedFindings(dir, { now: at(10), ageMinutes: 15 }), []);
});

test("a decision is reported at exactly the age, with the PR and decision named", async t => {
  const dir = program(t);
  await ask(dir);
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
  assert.deepEqual(parkedFindings(dir, { now: at(15), ageMinutes: 15 }), [parked(REPO, PR, MERGE, 15, MERGE_QUESTION)]);
});

test("an aged decision is reported on every call until it is answered", async t => {
  const dir = program(t);
  await ask(dir);
  for (const minutes of [45, 45, 90, 600]) {
    assert.deepEqual(parkedFindings(dir, { now: at(minutes) }), [parked(REPO, PR, MERGE, minutes, MERGE_QUESTION)]);
  }
});

test("an answered decision is quiet and keeps its cited answer", async t => {
  const dir = program(t);
  await ask(dir);
  assert.equal(parkedFindings(dir, { now: at(40) }).length, 1);
  const answered = await answerDecision(dir, { repo: REPO, pr: PR, decisionId: MERGE, answer: "Merge after the cut", source: "operator reply at noon", now: at(41) });
  assert.deepEqual(answered.answer, { text: "Merge after the cut", source: "operator reply at noon", at: new Date(at(41)).toISOString() });
  assert.deepEqual(parkedFindings(dir, { now: at(41) }), []);
  assert.deepEqual(parkedFindings(dir, { now: at(600) }), []);
  await ask(dir, { now: at(700) });
  assert.deepEqual(parkedFindings(dir, { now: at(700) }), []);
});

test("answering needs the exact recorded decision and a cited source", async t => {
  const dir = program(t);
  await ask(dir);
  await assert.rejects(answerDecision(dir, { repo: REPO, pr: PR, decisionId: FLAG, answer: "Yes", source: "operator", now: at(5) }), /no recorded decision/);
  await assert.rejects(answerDecision(dir, { repo: REPO, pr: PR, decisionId: MERGE, answer: "Yes", now: at(5) }), /source needs/);
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
});

test("a writer change neither clears nor resets the age", async t => {
  const dir = program(t);
  await ask(dir, { writer: "writer-a", recommendation: "Merge now" });
  const reposted = await ask(dir, { writer: "writer-b", now: at(20) });
  assert.equal(reposted.writer, "writer-b");
  assert.equal(reposted.recommendation, "Merge now");
  assert.equal(reposted.firstPendingAt, new Date(at(0)).toISOString());
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
  await ask(dir, { now: at(35) });
  assert.deepEqual(parkedFindings(dir, { now: at(40) }), [parked(REPO, PR, MERGE, 40, MERGE_QUESTION)]);
});

test("two decisions on one PR keep separate ages and separate answers", async t => {
  const dir = program(t);
  await ask(dir);
  await ask(dir, { decisionId: FLAG, question: FLAG_QUESTION, now: at(20) });
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
  assert.deepEqual(parkedFindings(dir, { now: at(50) }), [
    parked(REPO, PR, MERGE, 50, MERGE_QUESTION),
    parked(REPO, PR, FLAG, 30, FLAG_QUESTION),
  ]);
  await answerDecision(dir, { repo: REPO, pr: PR, decisionId: MERGE, answer: "Merge after the cut", source: "operator reply", now: at(51) });
  assert.deepEqual(parkedFindings(dir, { now: at(60) }), [parked(REPO, PR, FLAG, 40, FLAG_QUESTION)]);
});

test("a different question under an existing decision ID is refused, so no age transfers to it", async t => {
  const dir = program(t);
  await ask(dir);
  await assert.rejects(ask(dir, { question: FLAG_QUESTION, now: at(25) }), /new decision ID/);
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
});

test("the same PR number in two repositories gives distinct records", async t => {
  const dir = program(t);
  await ask(dir);
  await ask(dir, { repo: OTHER_REPO, now: at(10) });
  assert.deepEqual(parkedFindings(dir, { now: at(30) }), [parked(REPO, PR, MERGE, 30, MERGE_QUESTION)]);
  await answerDecision(dir, { repo: REPO, pr: PR, decisionId: MERGE, answer: "Merge after the cut", source: "operator reply", now: at(31) });
  assert.deepEqual(parkedFindings(dir, { now: at(40) }), [parked(OTHER_REPO, PR, MERGE, 30, MERGE_QUESTION)]);
  assert.deepEqual(await closeDecisionsForPr(dir, { repo: REPO, pr: PR, state: "MERGED", now: at(41) }), [`${REPO}#${PR}/${MERGE}`]);
  assert.deepEqual(parkedFindings(dir, { now: at(50) }), [parked(OTHER_REPO, PR, MERGE, 40, MERGE_QUESTION)]);
});

test("a closed or merged PR is quiet for every decision on it", async t => {
  const dir = program(t);
  await ask(dir);
  await ask(dir, { decisionId: FLAG, question: FLAG_QUESTION });
  await ask(dir, { pr: PR + 1 });
  await assert.rejects(closeDecisionsForPr(dir, { repo: REPO, pr: PR, state: "OPEN", now: at(5) }), /state needs/);
  assert.deepEqual(await closeDecisionsForPr(dir, { repo: REPO, pr: PR, state: "CLOSED", now: at(5) }),
    [`${REPO}#${PR}/${FLAG}`, `${REPO}#${PR}/${MERGE}`]);
  assert.deepEqual(parkedFindings(dir, { now: at(60) }), [parked(REPO, PR + 1, MERGE, 60, MERGE_QUESTION)]);
  assert.deepEqual(await closeDecisionsForPr(dir, { repo: REPO, pr: PR, state: "CLOSED", now: at(6) }), []);
});

test("renderAttention lists open decisions only, with recommendation, what is blocked and age", async t => {
  const dir = program(t);
  await ask(dir, { recommendation: "Merge after the cut", blocked: "release notes" });
  await ask(dir, { decisionId: FLAG, question: FLAG_QUESTION, now: at(20) });
  await ask(dir, { pr: PR + 1, decisionId: "answered", question: "Keep the old route?", now: at(5) });
  await answerDecision(dir, { repo: REPO, pr: PR + 1, decisionId: "answered", answer: "Yes", source: "operator reply", now: at(6) });
  await ask(dir, { repo: OTHER_REPO, decisionId: "closed", question: "Split the change?", now: at(5) });
  await closeDecisionsForPr(dir, { repo: OTHER_REPO, pr: PR, state: "MERGED", now: at(6) });
  assert.equal(renderAttention(dir, { now: at(45) }), [
    "# Attention",
    "",
    `- ${REPO}#${PR} ${MERGE} (age 45m): ${MERGE_QUESTION}`,
    "  - Recommendation: Merge after the cut",
    "  - Blocked: release notes",
    `- ${REPO}#${PR} ${FLAG} (age 25m): ${FLAG_QUESTION}`,
    "",
  ].join("\n"));
});

test("decisions are stored in the program's pr-decisions.json and the lock is released", async t => {
  const dir = program(t);
  await ask(dir, { writer: "writer-a", blocked: "release notes" });
  assert.equal(existsSync(path.join(dir, "pr-decisions.lock")), false);
  const stored = JSON.parse(readFileSync(path.join(dir, "pr-decisions.json"), "utf8"));
  assert.deepEqual(stored.decisions[`${REPO}#${PR}/${MERGE}`], {
    repo: REPO, pr: PR, decisionId: MERGE, question: MERGE_QUESTION, blocked: "release notes", writer: "writer-a",
    firstPendingAt: new Date(at(0)).toISOString(), updatedAt: new Date(at(0)).toISOString(),
  });
  await assert.rejects(ask(dir, { repo: "not a repo" }), /owner\/name/);
  await assert.rejects(ask(dir, { pr: 0 }), /positive pull request number/);
  await assert.rejects(ask(dir, { question: "two\nlines" }), /single line/);
  assert.throws(() => parkedFindings(dir, { now: at(30), ageMinutes: -1 }), /nonnegative/);
});
