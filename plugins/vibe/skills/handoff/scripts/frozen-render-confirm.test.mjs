import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { CONFIRM_RENDERS, FrozenOutcome, frozenRenders } from "./frozen-render.mjs";
import { BASE, BLUE, fakeBrowser, GREY, HEAD, passes, sandbox, shot, throws } from "./frozen-render-test-fixture.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

bindProviderInProcess(after);

const flaky = throws("Unable to find an accessible element with the role \"grid\"", shot(GREY));

/** One story rendered against a passing grey base, with `head` as its branch plays, render by render. */
async function judge(t, head) {
  const { out } = sandbox(t);
  const browser = fakeBrowser({ [BASE]: { "a--story": passes(shot(GREY)) }, [HEAD]: { "a--story": head } });
  const summary = await frozenRenders({ ids: ["a--story"], fileCount: 1, baseUrl: BASE, headUrl: HEAD, browser, out, command: "frozen-render.mjs" });
  const [story] = JSON.parse(readFileSync(path.join(out, "results.json"), "utf8")).details;
  return { summary, story, sides: browser.visits.map((visit) => (visit.origin === BASE ? "base" : "head")) };
}

test("a branch play failure blocks on a passing base even when later branch plays pass (ISS-14476 DT-038G)", async (t) => {
  const { summary, story, sides } = await judge(t, [flaky, passes(shot(GREY))]);
  assert.equal(summary.ok, false);
  assert.equal(story.outcome, FrozenOutcome.Blocking);
  assert.equal(story.headConfirmRenders, CONFIRM_RENDERS);
  assert.match(story.reason, /play PASS on the base, FAIL on the branch \(storyThrewException fired: Unable to find an accessible element with the role "grid"\)$/);
  assert.deepEqual(sides, ["base", "head", "base", "base", "base", "head", "head"], "each confirmation render is counted");
  assert.deepEqual(Object.keys(story.renders), ["base", "base-again", "head", "base-confirm-1", "base-confirm-2", "head-confirm-1", "head-confirm-2"]);
});

test("a branch play failure that reproduces blocks, every time or only some of the time", async (t) => {
  for (const head of [flaky, [flaky, passes(shot(GREY)), flaky], [flaky, flaky, passes(shot(GREY))]]) {
    const { summary, story } = await judge(t, head);
    assert.equal(summary.ok, false, JSON.stringify(head));
    assert.equal(story.outcome, FrozenOutcome.Blocking);
    assert.match(story.reason, /^play PASS on the base, FAIL on the branch/);
    assert.equal(story.headConfirmRenders, CONFIRM_RENDERS);
  }
});

test("a branch whose failure does not reproduce still blocks when its passing render changed", async (t) => {
  const { summary, story } = await judge(t, [flaky, passes(shot(BLUE))]);
  assert.equal(summary.ok, false);
  assert.match(story.reason, /^play PASS on the base, FAIL on the branch \(storyThrewException fired: .*\)$/);
});

test("a familiar flaky play retries the base until its failure matches the head pixels", async (t) => {
  const { out } = sandbox(t);
  const id = "menu--open";
  const error = "The menu did not become visible";
  const otherPixels = throws(error, shot(BLUE));
  const matching = throws(error, shot(GREY));
  const browser = fakeBrowser({
    [BASE]: { [id]: [passes(shot(GREY)), ...Array(5).fill(otherPixels), matching] },
    [HEAD]: { [id]: matching },
  });
  const summary = await frozenRenders({ ids: [id], fileCount: 1, baseUrl: BASE, headUrl: HEAD, browser, out });
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.unstableOnBase.map(story => story.storyId), [id]);
  assert.equal(browser.visits.filter(({ origin }) => origin === BASE).length, 7);
  assert.equal(browser.visits.filter(({ origin }) => origin === HEAD).length, 1);
  const parallel = async (isolatedHead) => {
    const { out } = sandbox(t);
    const primary = fakeBrowser({
      [BASE]: { [id]: [passes(shot(GREY)), ...Array(5).fill(otherPixels), matching, passes(shot(GREY))] },
      [HEAD]: { [id]: [matching, isolatedHead, passes(shot(GREY))] },
    });
    const otherWorker = fakeBrowser({});
    return frozenRenders({ ids: [id], fileCount: 1, baseUrl: BASE, headUrl: HEAD, browsers: [primary, otherWorker], out,
      base: "a".repeat(40), head: "b".repeat(40) });
  };
  const varied = await parallel(passes(shot(BLUE)));
  assert.equal(varied.ok, false, "an independently passing pair with changed pixels still blocks");
  assert.equal(varied.blocking[0]?.reason, "the render changed");
  const unchanged = await parallel(passes(shot(GREY)));
  assert.deepEqual(unchanged.unstableOnBase.map(story => story.storyId), [id]);
});

test("ISS-15825 a persistent pixel change blocks even when every play passes", async (t) => {
  const { summary, story, sides } = await judge(t, passes(shot(BLUE)));
  assert.equal(summary.ok, false);
  assert.equal(story.headConfirmRenders, CONFIRM_RENDERS);
  assert.deepEqual(sides, ["base", "head", "base", "base", "base", "head", "head"]);
});

test("ISS-15825 a single transient branch frame clears after both head confirmations match the base", async (t) => {
  const grey = passes(shot(GREY));
  const blue = passes(shot(BLUE));
  const recovered = await judge(t, [blue, grey, grey]);
  assert.equal(recovered.summary.ok, true);
  assert.equal(recovered.story.outcome, FrozenOutcome.Identical);
  assert.equal(recovered.story.headConfirmRenders, CONFIRM_RENDERS);
  assert.equal((await judge(t, [blue, grey, blue])).summary.ok, false);
});
test("AC-16 AC-17 AC-19 a base-only failure is retried with longer bounds and retains same-pixel evidence", async (t) => {
  const id = "a--story";
  const fail = throws("dialog did not become visible", shot(GREY));
  const pass = passes(shot(GREY));
  const run = async (basePlays, baseBroken) => {
    const { out } = sandbox(t);
    const browser = fakeBrowser({ [BASE]: { [id]: basePlays }, [HEAD]: { [id]: pass } });
    const summary = await frozenRenders({ ids: [id], fileCount: 1, baseUrl: BASE, headUrl: HEAD,
      browser, out, timeoutMs: 1000, command: "frozen-render.mjs", baseBroken });
    assert.ok(browser.visits.some((visit) => visit.origin === BASE && visit.renderTimeout > 1000 && visit.playTimeout > 1000));
    return summary;
  };
  const recovered = await run([...Array(2 + CONFIRM_RENDERS).fill(fail), pass]);
  assert.equal(recovered.ok, true);
  assert.match(recovered.lines.join("\n"), /base Storybook play PASS/);
  const blocked = await run(fail);
  assert.equal(blocked.ok, false);
  assert.match(blocked.lines.join("\n"), /base Storybook play FAIL/);
  const [story] = blocked.blocking;
  assert.equal(story.evidence.base.play.error, "dialog did not become visible");
  assert.equal(story.evidence.head.play.verdict, "PASS");
  assert.ok(existsSync(story.evidence.base.screenshot));
  assert.ok(existsSync(story.evidence.head.screenshot));
  const accepted = await run(fail, new Map([[id, "The branch changes only diagnostic text outside the story."]]));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.baseBroken[0].storyId, id);
  assert.match(accepted.changeLogLine, /1 base-broken/);
  await assert.rejects(run(fail, new Map([["unrelated--story", "wrong story"]])), /does not have a confirmed base-only failure/);
});
