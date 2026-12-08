import assert from "node:assert/strict";
import test from "node:test";
import { auditProblems, verifyPostMergeWaiting } from "./criteria-audit.mjs";

const audit = "| AC-3 | PARTIAL | source-trace | not met yet: waits on #14330 |";
const criteria = [{ id: "AC-3", text: "Clear the sessions after deploy" }];

test("accepts a disclosed post-merge criterion only with verified tracker facts and a sourced ruling", () => {
  const postMerge = new Map([["AC-3", "#14330"]]);
  assert.deepEqual(auditProblems(audit, criteria, null, undefined, { postMerge }), []);
  assert.match(auditProblems(audit, criteria).join("\n"), /#14330/);
  assert.match(auditProblems(audit, criteria, null, undefined, {
    postMerge: new Map([["AC-3", "#123"]]),
  }).join("\n"), /#14330/);
});

test("live post-merge evidence requires an operator ruling, directed open ticket link and disclosed gap", async () => {
  const rule = '- Ruling 2026-11-17 (operator message): "#13570 AC-3 is post-merge."';
  const source = { slug: "#13570", id: "source" };
  const followUp = { slug: "#14330", id: "follow-up", status: "TODO" };
  const blocks = { linkType: "BLOCKS", sourceId: source.id, targetId: followUp.id };
  const body = "- AC-3: unmet, pending #14330.";
  const verify = ({ program = rule, disclosure = body, target = followUp, link = blocks, ticket = source } = {}) =>
    verifyPostMergeWaiting({ audit, body: disclosure, program, lead: source.slug, tracker: {
      ticket: async slug => slug === source.slug ? ticket : target,
      blockers: async () => [link],
    } });
  assert.deepEqual(await verify(), new Map([["AC-3", "#14330"]]));
  for (const missing of [
    { program: rule.replace("operator message", "orchestrator") },
    { program: rule.replace("AC-3", "AC-30") },
    { program: rule.replace("#13570", "#13571") },
    { disclosure: `<!-- ${body} -->` },
    { disclosure: "- AC-3: met." },
    { target: null },
    { target: { ...followUp, status: "DONE" } },
    { link: { ...blocks, linkType: "RELATES_TO" } },
    { link: { ...blocks, sourceId: followUp.id, targetId: source.id } },
  ]) assert.equal((await verify(missing)).size, 0);
  assert.deepEqual(await verify({ program: "", ticket: { ...source, version: {
    content: '- Ruling 2026-11-17 (operator message): "AC-3 is post-merge."',
  } } }), new Map([["AC-3", "#14330"]]));
});
