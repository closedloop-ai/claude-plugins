import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { classifyStory, FrozenOutcome, frozenRenders } from "./frozen-render.mjs";
import { repeatedFailureLines, repeatedFailureState } from "./frozen-parallel-confirmation.mjs";
import { BASE, BLUE, fakeBrowser, GREY, HEAD, passes, sandbox, shot, throws } from "./frozen-render-test-fixture.mjs";

const NOW = "2026-11-19T12:00:00.000Z";
const CANDIDATE = "a--candidate";
const NEIGHBOR = "b--neighbor";
const base = passes(shot(GREY));
const changed = passes(shot(BLUE));
const focus = throws("expect(element).toHaveFocus()", shot(BLUE));
const addSession = throws("Unable to find the Add session button", shot(GREY));
const visibleView = throws("expect(Default view).toBeVisible()", shot(BLUE));

/** Exercises the public comparison with two workers and returns its written serial evidence. */
async function compare(t, { head, baseline = base, pullContext = null, parallel = true }) {
  const { out } = sandbox(t);
  const primary = fakeBrowser({ [BASE]: { [CANDIDATE]: baseline }, [HEAD]: { [CANDIDATE]: head } });
  const neighbor = fakeBrowser({ [BASE]: { [NEIGHBOR]: base }, [HEAD]: { [NEIGHBOR]: base } });
  const primaryContext = primary.newContext;
  let context = 0;
  const checkCache = { calls: [], get(id) { this.calls.push(id); return null; }, set() {} };
  if (pullContext) primary.newContext = (...args) => pullContext(++context, () => primaryContext(...args));
  const result = await frozenRenders({
    ids: parallel ? [CANDIDATE, NEIGHBOR] : [CANDIDATE], fileCount: 1,
    browser: primary, browsers: parallel ? [primary, neighbor] : [primary], baseUrl: BASE, headUrl: HEAD,
    out, now: NOW, command: "frozen-render.mjs", base: "a".repeat(40), head: "b".repeat(40), baseCache: checkCache,
  });
  const [story] = JSON.parse(readFileSync(path.join(out, "results.json"), "utf8")).details;
  return { result, story, checkCache, primary, neighbor };
}

test("ISS-14476 isolates parallel head pixel drift and preserves the original named crop", async (t) => {
  const { result, story, checkCache, primary, neighbor } = await compare(t, {
    head: [changed, base, base],
  });
  assert.equal(result.ok, true);
  assert.equal(story.outcome, FrozenOutcome.Identical);
  const proof = story.parallelConfirmation;
  assert.equal(proof.accepted, true);
  assert.equal(proof.parallel.reason, "the render changed");
  assert.ok(existsSync(proof.parallel.crop));
  assert.deepEqual(checkCache.calls, [CANDIDATE, NEIGHBOR]);
  assert.deepEqual(primary.visits.slice(-4).map(({ origin }) => origin), [BASE, HEAD, BASE, HEAD]);
  assert.ok([...primary.visits, ...neighbor.visits].every((visit) => visit.closed && visit.clock === NOW));
  for (const { directory } of proof.controls) {
    assert.ok(existsSync(path.join(directory, "base", CANDIDATE + ".png")));
    assert.ok(existsSync(path.join(directory, "head", CANDIDATE + ".png")));
  }
});

test("ISS-14476 retains an observed head failure despite two wholly successful serial pairs", async (t) => {
  const { result, story } = await compare(t, { head: [focus, focus, base, base, base] });
  assert.equal(result.ok, false);
  assert.equal(story.outcome, FrozenOutcome.Blocking);
  assert.equal(story.parallelConfirmation.parallel.headConfirmRenders, 2);
  assert.match(story.parallelConfirmation.parallel.reason, /toHaveFocus/);
  const results = story.parallelConfirmation.controls.flatMap(({ comparison }) => [comparison.renders.base, comparison.renders.head]);
  assert.ok(results.every(({ verdict, pixels }) => verdict === "PASS" && pixels === results[0].pixels));
});

test("ISS-14476 keeps BLOCK on a missing render, reproduced difference, or mixed isolated identities", async (t) => {
  const cases = [
    ["missing", { head: [changed, base], pullContext: (index, open) => {
      if (index === 6) throw new Error("missing isolated render");
      return open();
    } }],
    ["same pixel change", { head: changed }],
    ["same play failure", { head: focus }],
    ["mixed identities", { head: [changed, base, changed], baseline: [base, base, base, base, base, changed] }],
  ];
  for (const [label, scenario] of cases) {
    const { result, story } = await compare(t, scenario);
    assert.equal(result.ok, false, label);
    assert.equal(story.outcome, FrozenOutcome.Blocking, label);
    assert.equal(story.parallelConfirmation.accepted, false, label);
    assert.deepEqual(story.renders, story.parallelConfirmation.parallel.renders, label);
    if (label === "missing") assert.match(story.parallelConfirmation.controls[0].error, /missing isolated render/);
    if (label === "mixed identities") {
      const [first, second] = story.parallelConfirmation.controls.map(({ comparison }) => comparison);
      assert.equal(first.outcome, FrozenOutcome.Identical);
      assert.equal(second.outcome, FrozenOutcome.Identical);
      assert.notEqual(first.renders.base.pixels, second.renders.base.pixels);
    }
  }
});

test("ISS-15825 clears a single-worker transient frame without creating a parallel isolation receipt", async (t) => {
  const { result, story, primary } = await compare(t, { head: [changed, base, base], parallel: false });
  assert.equal(result.ok, true);
  assert.equal(story.outcome, FrozenOutcome.Identical);
  assert.equal(story.parallelConfirmation, undefined);
  assert.deepEqual(primary.visits.map(({ origin }) => origin), [BASE, HEAD, BASE, BASE, BASE, HEAD, HEAD]);
});

test("ISS-14476 keeps a provisional block on its assigned non-primary worker", async (t) => {
  const { out } = sandbox(t);
  const first = fakeBrowser({ [BASE]: { [CANDIDATE]: base }, [HEAD]: { [CANDIDATE]: base } });
  const assigned = fakeBrowser({ [BASE]: { [NEIGHBOR]: base }, [HEAD]: { [NEIGHBOR]: [changed, base, base] } });
  const result = await frozenRenders({
    ids: [CANDIDATE, NEIGHBOR], fileCount: 1, browsers: [first, assigned], baseUrl: BASE, headUrl: HEAD,
    out, now: NOW, command: "frozen-render.mjs",
  });
  const { details } = JSON.parse(readFileSync(path.join(out, "results.json"), "utf8"));
  assert.equal(result.ok, true);
  assert.equal(details[1].parallelConfirmation.accepted, true);
  assert.ok(first.visits.every(({ id }) => id === CANDIDATE));
  assert.ok(assigned.visits.every(({ id }) => id === NEIGHBOR));
  assert.deepEqual(assigned.visits.slice(-4).map(({ origin }) => origin), [BASE, HEAD, BASE, HEAD]);
});

test("clears mixed Focus repeats as unstable on base once a base render reproduced the failure exactly", async (t) => {
  const { result, story } = await compare(t, {
    head: [focus, focus, base, focus, base, focus, base],
    baseline: [base, base, base, base, base, focus, base, focus, base],
  });
  assert.equal(result.ok, true);
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(story.parallelConfirmation.parallel.outcome, FrozenOutcome.Blocking);
  assert.ok(existsSync(story.parallelConfirmation.parallel.crop));
  assert.equal(story.parallelConfirmation.source.base, "a".repeat(40));
  assert.equal(story.parallelConfirmation.source.head, "b".repeat(40));
  assert.equal(story.parallelConfirmation.source.now, NOW);
});

test("ISS-14476 retains BLOCK when only one ref repeats the exact Focus failure", async (t) => {
  const otherSignature = throws("focus did not reach the allowed item", shot(BLUE));
  const otherPixels = throws("expect(element).toHaveFocus()", shot(GREY));
  for (const control of [base, otherSignature, otherPixels, [base, base, base, base, focus, base], "missing"]) {
    const { result, story } = await compare(t, {
      head: focus,
      baseline: control === "missing" ? base : [base, base, base, base, ...[control].flat()],
      pullContext: control === "missing" ? (index, open) => {
        if (index === 9) throw new Error("fresh Focus context missing");
        return open();
      } : null,
    });
    assert.equal(result.ok, false);
    assert.equal(story.outcome, FrozenOutcome.Blocking);
    assert.equal(story.parallelConfirmation.accepted, false);
  }
});

test("clears a primary base pass as unstable on base when fresh failed pairs reproduce the failure exactly", async (t) => {
  const { result, story } = await compare(t, { head: focus, baseline: [base, base, base, base, focus] });
  assert.equal(result.ok, true);
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(story.reason, "a base render reproduced every observed head failure exactly, pixels included");
  assert.match(story.parallelConfirmation.parallel.reason, /play PASS on the base, FAIL on the branch/);
  assert.equal(story.parallelConfirmation.controls.length, 2);
});

test("ISS-14476 reports every distinct repeated error when all base attempts fail and cover the branch", async (t) => {
  const { result, story } = await compare(t, {
    baseline: [addSession, addSession, addSession, addSession, addSession, visibleView],
    head: visibleView,
  });
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(result.ok, true);
  assert.equal(story.parallelConfirmation.parallel.outcome, FrozenOutcome.Blocking);
  assert.equal(story.parallelConfirmation.controls.length, 2);
  assert.deepEqual(result.repetitionReport, [
    "## a--candidate (unstable-on-base)",
    "- Base: storyThrewException fired: Unable to find the Add session button",
    "- Base: storyThrewException fired: expect(Default view).toBeVisible()",
    "- Head: storyThrewException fired: expect(Default view).toBeVisible()",
  ]);
});

test("clears a failing head as unstable on base when one repeated base attempt passed and another reproduced it exactly", async (t) => {
  const { result, story } = await compare(t, {
    baseline: [addSession, addSession, addSession, addSession, visibleView, base],
    head: visibleView,
  });
  assert.equal(result.ok, true);
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(story.parallelConfirmation.accepted, true);
  assert.ok(story.parallelConfirmation.controls.some(({ comparison }) => comparison.renders.base.verdict === "PASS"));
});

test("ISS-14476 blocks a new head signature even when every repetition fails", async (t) => {
  const { result, story } = await compare(t, {
    baseline: [addSession, addSession, addSession, addSession, addSession, visibleView],
    head: focus,
  });
  assert.equal(result.ok, false);
  assert.equal(story.outcome, FrozenOutcome.Blocking);
  assert.equal(story.parallelConfirmation.accepted, false);
  assert.ok(story.parallelConfirmation.controls.every(({ comparison }) =>
    comparison.renders.base.verdict === "FAIL" && comparison.renders.head.verdict === "FAIL"));
});

test("ISS-14476 applies the same failure rule to primary base repetitions", () => {
  const render = (message) => ({ verdict: message ? "FAIL" : "PASS", reason: message ? "play failed" : "play passed",
    failure: message ? { type: "playFunctionThrewException", message } : null, pixels: "fixture-pixels" });
  const add = render("Add session missing");
  const view = render("Default view hidden");
  assert.equal(classifyStory([add], add).outcome, FrozenOutcome.SameFailure);
  assert.equal(classifyStory([add, view], add).outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(classifyStory([add, render(null)], add).outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(classifyStory([add, view], render("new failure")).outcome, FrozenOutcome.Blocking);
});

// A real gate run's record for one popover story, kept to the fields the classifier reads: every base render passed
// except base-confirm-1, which failed exactly as the branch did (same failure and pixels).
const POPOVER = "composites-v1-0-inputs-filter-popover--default";
const popoverPass = { verdict: "PASS", reason: "completed with no exception or error event", failure: null,
  pixels: "796823fd9c2ebc5fe9fecc8dfdd34b403f84214b36e006113f044e1451e678c3" };
const popoverFail = { verdict: "FAIL", reason: "playFunctionThrewException fired",
  failure: { type: "playFunctionThrewException", message: "expect(element).toBeVisible()\n\nReceived element is not visible:" },
  pixels: "05cb505d017c1ea49a73b7a884feb7182393fec0ee71b9cb169541d7f0658267" };
const popover = { base: popoverPass, "base-again": popoverPass, head: popoverFail, "base-confirm-1": { ...popoverFail }, "base-confirm-2": popoverPass };
const popoverBases = (confirm = popover["base-confirm-1"]) => [popover.base, popover["base-again"], confirm, popover["base-confirm-2"]];

test("a branch failure a base render reproduced exactly is unstable on base even when other base renders passed", () => {
  const verdict = classifyStory(popoverBases(), popover.head);
  assert.equal(verdict.outcome, FrozenOutcome.UnstableOnBase);
  assert.deepEqual(repeatedFailureLines({ storyId: POPOVER, ...verdict, renders: popover }), [
    `## ${POPOVER} (unstable-on-base)`,
    "- Base: completed with no exception or error event",
    "- Base: playFunctionThrewException fired: expect(element).toBeVisible() Received element is not visible:",
    "- Head: playFunctionThrewException fired: expect(element).toBeVisible() Received element is not visible:",
  ]);
});

test("a branch failure no base render reproduced exactly blocks, when every base render passed or no pixels prove the match", () => {
  const bases = popoverBases(popoverPass);
  assert.deepEqual(repeatedFailureState(bases, [popover.head]), { basePassed: true });
  assert.equal(classifyStory(bases, popover.head).outcome, FrozenOutcome.Blocking);
  const unproven = { ...popoverFail, pixels: null };
  const verdict = classifyStory(popoverBases(unproven), unproven);
  assert.equal(verdict.outcome, FrozenOutcome.Blocking);
  assert.equal(verdict.reason, "a base repetition passed and no base render reproduced the branch's failure exactly: "
    + "playFunctionThrewException fired: expect(element).toBeVisible() Received element is not visible:");
});

test("a branch failure whose message a base failure matched with other pixels blocks", () => {
  const verdict = classifyStory(popoverBases({ ...popoverFail, pixels: "a different screenshot" }), popover.head);
  assert.equal(verdict.outcome, FrozenOutcome.Blocking);
  assert.equal(verdict.reason, "a base repetition passed and no base render reproduced the branch's failure exactly: "
    + "playFunctionThrewException fired: expect(element).toBeVisible() Received element is not visible:");
});

test("a failed head render clears only with its own exact base match, not another render's with the same message", () => {
  const bases = [popoverPass, popoverPass, { ...popoverFail }, popoverPass];
  assert.deepEqual(repeatedFailureState(bases, [popoverFail, { ...popoverFail }]), { unstable: true, reproduced: true });
  const otherPixels = { ...popoverFail, pixels: "pixels no base render had" };
  assert.deepEqual(repeatedFailureState(bases, [popoverFail, otherPixels]), { basePassed: true });
});

test("a parallel block whose screenshots are byte-identical clears when an isolated base failure matches the head's exactly", async (t) => {
  const greyFailure = throws("dialog did not open", shot(GREY));
  const { result, story } = await compare(t, { head: [greyFailure, base, base, base, base], baseline: [base, base, base, base, greyFailure, base] });
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(result.ok, true);
  assert.equal(story.reason, "a base render reproduced every observed head failure exactly, pixels included");
  const [pair] = story.parallelConfirmation.controls;
  assert.deepEqual([pair.comparison.renders.base.verdict, pair.comparison.renders.head.verdict], ["FAIL", "PASS"]);
});

test("a reproduced head failure still blocks when an isolated pair where both sides passed shows a pixel change", async (t) => {
  const run = (lastHead) => compare(t, { head: [focus, base, base, base, lastHead], baseline: [base, base, base, base, focus, base] });
  assert.equal((await run(base)).story.outcome, FrozenOutcome.UnstableOnBase);
  const { result, story } = await run(changed);
  assert.equal(result.ok, false);
  assert.equal(story.outcome, FrozenOutcome.Blocking);
  assert.equal(story.parallelConfirmation.controls[1].comparison.reason, "the render changed");
});

test("ISS-14476 reports primary variation without requiring a post-drain replay", async (t) => {
  const { result, story } = await compare(t, { baseline: [addSession, visibleView], head: visibleView });
  assert.equal(story.outcome, FrozenOutcome.UnstableOnBase);
  assert.equal(story.parallelConfirmation, undefined);
  assert.deepEqual(result.repetitionReport, [
    "## a--candidate (unstable-on-base)",
    "- Base: storyThrewException fired: Unable to find the Add session button",
    "- Base: storyThrewException fired: expect(Default view).toBeVisible()",
    "- Head: storyThrewException fired: expect(Default view).toBeVisible()",
  ]);
});
