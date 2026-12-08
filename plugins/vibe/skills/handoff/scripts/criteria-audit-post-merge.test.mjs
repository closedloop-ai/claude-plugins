import assert from "node:assert/strict";
import test, { after } from "node:test";
import { auditProblems, blocksLinks, ticketCriteria } from "./criteria-audit.mjs";
import { TICKET } from "./criteria-test-fixture.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// The waiting row names a tracker ticket, so these run bound to the ClosedLoop provider.
bindProviderInProcess(after);

// ISS-14331: a PARTIAL `not met yet: waits on <ticket>` row on a pull request.
const OWN = "ISS-14331";
const WAITED = "ISS-15000";
const AUDIT = `| Criterion | Verdict | Type | Ref |\n|---|---|---|---|\n| AC-1 | MET | script | pnpm test:lanes |\n| AC-2 | PARTIAL | source-trace | not met yet: waits on ${WAITED} |\n`;
const RULING = `- Ruling 2026-12-07 (operator message): "AC-2 of ${OWN} is post-merge; it waits on ${WAITED}"`;
const BODY = `## Criteria\n- AC-1: met\n- AC-2: not met yet, waits on ${WAITED} after this merges\n`;
const LINKS = blocksLinks([{ linkType: "BLOCKS", sourceSlug: OWN, targetSlug: WAITED }, { linkType: "RELATES", sourceSlug: OWN, targetSlug: "ISS-1" }]);
const accepted = { ticket: OWN, rulingTexts: [RULING, ""], operator: null, links: LINKS, prBody: BODY };
const problems = (postMerge, statuses = { [WAITED]: "TODO" }) => {
  const waiting = [];
  return { problems: auditProblems(AUDIT, ticketCriteria(TICKET), null, undefined, { statuses, waiting, postMerge }), waiting };
};

test("ISS-14331 a pull request's waiting row is accepted with the post-merge ruling, an open BLOCKS-linked ticket and an unmet statement", () => {
  const result = problems(accepted);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.waiting, [`AC-2 waits on ${WAITED}`]);
  assert.deepEqual(problems({ ...accepted, rulingTexts: ["", `## Scope\n${RULING}\n`] }).problems, [], "the ruling may sit on the ticket");
});

test("ISS-14331 without the pull request inputs the waiting row is still refused", () => {
  assert.match(problems(null).problems.join("\n"), /handoff-gate does not pass --passing-on/);
});

test("ISS-14331 each missing condition refuses the waiting row on its own", () => {
  const cases = [
    [{ ...accepted, rulingTexts: ["", ""] }, undefined, /no operator ruling .* names AC-2 as post-merge/],
    [{ ...accepted, rulingTexts: [`- Ruling 2026-12-07 (operator message): "AC-2 of ${OWN} waits on ${WAITED}"`] }, undefined, /no operator ruling/],
    [{ ...accepted, rulingTexts: [`- Ruling 2026-12-07 (operator message): "AC-3 of ${OWN} is post-merge"`] }, undefined, /no operator ruling/],
    [{ ...accepted, rulingTexts: [`- Ruling 2026-12-07 (reviewer): "AC-2 of ${OWN} is post-merge"`] }, undefined, /no operator ruling/],
    [accepted, {}, /whose status was not given/],
    [accepted, { [WAITED]: "DONE" }, /which is DONE/],
    [{ ...accepted, links: new Set() }, undefined, /no confirmed BLOCKS link/],
    [{ ...accepted, links: blocksLinks([{ linkType: "BLOCKS", sourceSlug: WAITED, targetSlug: OWN }]) }, undefined, /no confirmed BLOCKS link/],
    [{ ...accepted, prBody: "## Criteria\n- AC-2: done\n" }, undefined, /body does not state that AC-2 is not met yet/],
    [{ ...accepted, prBody: null }, undefined, /body does not state/],
  ];
  for (const [postMerge, statuses, pattern] of cases) {
    const result = problems(postMerge, statuses);
    assert.match(result.problems.join("\n"), pattern, JSON.stringify({ statuses, rulings: postMerge.rulingTexts, body: postMerge.prBody }));
    assert.deepEqual(result.waiting, [], "a refused row is never listed as waiting");
  }
});
