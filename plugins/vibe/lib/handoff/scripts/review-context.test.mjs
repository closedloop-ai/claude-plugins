import assert from "node:assert/strict";
import test from "node:test";
import { reviewQuestions } from "./review-context.mjs";

const binding = { criteria: ["AC-1: the button keeps the label on mobile."], rulings: ["- Ruling 2026-11-30 (operator message: chat): \"one label everywhere\""] };
const finding = (id, extra) => ({ id, blocking: true, evidence: "app.ts:1", premises: [], ...extra });
const question = "Which label does mobile use?";

test("a QUESTION that quotes a paraphrase or an orchestrator ruling is returned and marked, and the turn does not fail", () => {
  for (const contradicts of ["the label should be the same everywhere", "- Ruling 2026-11-30 (orchestrator): ship it"]) {
    const result = reviewQuestions({ findings: [finding("F1")], questions: [{ contradicts, question }] }, binding);
    assert.deepEqual(result.questions, [{ kind: "QUESTION", contradicts, question, unmatched: true }]);
    assert.deepEqual(result.findings.map(({ id }) => id), ["F1"]);
  }
  const quoted = reviewQuestions({ findings: [], questions: [{ contradicts: "one label everywhere", question }] }, binding);
  assert.deepEqual(quoted.questions, [{ kind: "QUESTION", contradicts: "one label everywhere", question }]);
});

test("a finding leaves the defects only when it quotes a bound criterion or ruling", () => {
  const result = reviewQuestions({ findings: [finding("quoted", { contradicts: "keeps the label on mobile", question }),
    finding("paraphrased", { contradicts: "mobile keeps its label", question })] }, binding);
  assert.deepEqual(result.findings, [finding("paraphrased")], "an unmatched quote never takes a blocking finding out of the review");
  assert.deepEqual(result.questions.map(({ contradicts, unmatched }) => [contradicts, unmatched ?? false]),
    [["keeps the label on mobile", false], ["mobile keeps its label", true]]);
  assert.deepEqual(reviewQuestions(result, binding), result, "reading a captured result again changes nothing");
});

test("a QUESTION with no quote or no question still fails the turn", () => {
  for (const item of [{ contradicts: " ", question }, { question }, { contradicts: "one label everywhere" }, { contradicts: "one label everywhere", question: "" }]) {
    assert.throws(() => reviewQuestions({ findings: [], questions: [item] }, binding), /quoted criteria or ruling evidence/);
  }
  assert.throws(() => reviewQuestions({ findings: [], questions: "none" }, binding), /must be a list/);
});
