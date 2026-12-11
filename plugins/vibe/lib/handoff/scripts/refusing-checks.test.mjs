// Class A guard: every check that can refuse a writer's branch is registered, and each replayed one refuses nothing a
// long-lived branch already had accepted (refusing-checks.mjs). #450's mutation-proof gate refused 551 already-pushed
// tests on its first real branch; this replay of the same shape fails on it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { GATE_SOURCES, REFUSING_CHECKS, refusalProducers, replayedChecksTouched, UNREPLAYED } from "./refusing-checks.mjs";
import { LONG_LIVED_SHAPE, longLivedBranch } from "./long-lived-branch-fixture.mjs";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const UNREPLAYED_AT_INTRODUCTION = 26;
// One branch for every replay: the replays only read it, and building it takes seconds.
let branch;
const cleanups = [];
after(() => { for (const cleanup of cleanups) cleanup(); });
before(() => {
  branch = longLivedBranch({ after: (cleanup) => cleanups.push(cleanup) });
});

test("class A: every refusal producer the gates call or print is registered, and the unreplayed list only shrinks", () => {
  const producers = new Set(GATE_SOURCES.flatMap((file) => [...refusalProducers(readFileSync(`${ROOT}${file}`, "utf8"))]));
  const registered = new Set([...Object.keys(REFUSING_CHECKS), ...UNREPLAYED]);
  assert.deepEqual([...producers].filter((name) => !registered.has(name)).sort(), [],
    "a new refusing check needs a REFUSING_CHECKS entry with a replay (refusing-checks.mjs)");
  assert.deepEqual([...registered].filter((name) => !producers.has(name)).sort(), [], "a removed check leaves the registry too");
  assert.ok(UNREPLAYED.length <= UNREPLAYED_AT_INTRODUCTION, "UNREPLAYED only shrinks");
  assert.deepEqual(Object.keys(REFUSING_CHECKS).filter((name) => UNREPLAYED.includes(name)), []);
  for (const [name, entry] of Object.entries(REFUSING_CHECKS)) {
    assert.ok(entry.replay && entry.files.length > 0, `${name} has a replay`);
  }
});

test("class A: a change to a replayed check's source names that check", () => {
  assert.deepEqual(replayedChecksTouched(["plugins/vibe/lib/handoff/scripts/proof-scope.mjs", "README.md"]), ["proofGateProblems"]);
  assert.deepEqual(replayedChecksTouched(["plugins/vibe/lib/handoff/scripts/full-ci-check.mjs"]), []);
  assert.deepEqual(replayedChecksTouched(["plugins/vibe/skills/vibe/scripts/lane-record-store.mjs"]), ["e2eGateProblems"]);
  assert.deepEqual(replayedChecksTouched(["plugins/vibe/README.md"]), []);
  assert.deepEqual(replayedChecksTouched(["plugins/vibe/lib/handoff/scripts/code-review-pass.mjs"]), ["publicationReviewProblems"]);
});

for (const [name, entry] of Object.entries(REFUSING_CHECKS).filter(([, item]) => item.replay)) {
  test(`class A: ${name} refuses nothing a long-lived branch already had accepted (${LONG_LIVED_SHAPE.inherited.cases} inherited cases)`, () => {
    const f = branch;
    const accepted = { worktree: f.worktree, base: f.main, head: f.pushed, pushed: [f.pushed], passed: [f.pushed], bodyText: "", binding: null };
    assert.deepEqual(entry.replay(accepted), [], `${name} refused work the branch had pushed and passed`);
  });
}

test("class A: on the same branch the proof checks still ask about the case added after the accepted head", () => {
  const f = branch;
  const input = { worktree: f.worktree, base: f.main, head: f.head, pushed: [f.pushed], passed: [f.pushed], bodyText: "", binding: null };
  const problems = REFUSING_CHECKS.proofGateProblems.replay(input);
  assert.equal(problems.filter((line) => line.startsWith("test ")).length, LONG_LIVED_SHAPE.newCases);
});


test("class A: a new PR without a completed review still needs one team pass", () => {
  const f = branch;
  const problems = REFUSING_CHECKS.publicationReviewProblems.replay({ worktree: f.worktree, base: f.main, head: f.head });
  assert.match(problems.join(), /Complete one code review team pass/);
});
