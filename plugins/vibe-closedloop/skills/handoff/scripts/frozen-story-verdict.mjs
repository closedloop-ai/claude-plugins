import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cropDiffPng } from "./png-diff.mjs";
import { describePlay, FrozenOutcome, playChange, playFailureMessage, playOutcome, repeatedFailureState } from "./frozen-parallel-confirmation.mjs";

/**
 * The outcome for one story from its base renders (two, or more after a confirmation) and its branch render. `diff`
 * names the two renders whose cropped diff is owed. A branch failure beside a passing base repetition is
 * unstable-on-base only when a base render reproduced it exactly, pixels included; otherwise it blocks
 * (repeatedFailureState).
 */
export function classifyStory(bases, head) {
  const [base] = bases;
  const basePlays = new Set(bases.map(playOutcome));
  const renders = bases.length === 2 ? "the two base renders" : `the ${bases.length} base renders`;
  const repetition = repeatedFailureState(bases, [head]);
  if (repetition.unstable && !basePlays.has(playOutcome(head))) {
    return { outcome: FrozenOutcome.UnstableOnBase, reason: "every base repetition failed with varying errors and the branch passed" };
  }
  if (!basePlays.has(playOutcome(head))) {
    return { outcome: FrozenOutcome.Blocking, reason: playChange(bases, head, renders), diff: [base, head] };
  }
  if (repetition.basePassed) {
    return { outcome: FrozenOutcome.Blocking, reason: `a base repetition passed and no base render reproduced the branch's failure exactly: ${describePlay(head)}`,
      diff: [bases.find((render) => render.verdict === "PASS"), head] };
  }
  if (basePlays.size > 1) {
    return { outcome: FrozenOutcome.UnstableOnBase, reason: `the play's outcome differs between ${renders}; the branch matches one of them${repetition.reproduced ? " exactly, pixels included" : ""}`,
      diff: [base, bases.find((render) => playOutcome(render) !== playOutcome(base))] };
  }
  if (base.verdict === "FAIL") {
    return { outcome: FrozenOutcome.SameFailure, reason: `fails the same way on the base: ${describePlay(base)}` };
  }
  const varied = bases.find((render) => render.pixels !== base.pixels);
  if (varied) {
    return { outcome: FrozenOutcome.UnstableOnBase, reason: `${renders} differ`, diff: [base, varied] };
  }
  if (base.pixels !== head.pixels) {
    return { outcome: FrozenOutcome.Blocking, reason: "the render changed", diff: [base, head] };
  }
  return { outcome: FrozenOutcome.Identical };
}

export function saveScreenshot(out, side, id, render) {
  mkdirSync(path.join(out, side), { recursive: true });
  writeFileSync(path.join(out, side, `${id}.png`), render.screenshot);
}

/** The cropped side-by-side diff of two screenshots under `out/diffs`, or null when their pixels match. */
function writeCrop(out, id, before, after) {
  const cropped = cropDiffPng(before, after);
  if (!cropped) {
    return null;
  }
  const file = path.join(out, "diffs", `${id}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, cropped.png);
  return file;
}

/** Preserve a cropped diff when a comparison differs, or name both screenshots and observed plays. */
export function frozenStoryEvidence(out, id, renders, pair, headSide = "head") {
  const [before, after] = pair ?? [renders.base, renders[headSide]];
  const crop = before?.screenshot && after?.screenshot ? writeCrop(out, id, before.screenshot, after.screenshot) : null;
  if (crop) return { crop };
  const frame = (render) => {
    const side = Object.keys(renders).find((key) => renders[key] === render);
    return { ...(side && render?.screenshot ? { screenshot: path.join(out, side, id + ".png") } : {}),
      play: render ? { verdict: render.verdict, reason: render.reason, error: playFailureMessage(render) } : null };
  };
  return { evidence: { base: frame(before), head: frame(after) } };
}

/** An overlaid comparison needs a separate main-only control before its result can describe main's play. */
export async function reportCleanBasePlays(stories, renderMain) {
  const affected = stories.filter((story) => story.baseRetry?.overlay);
  if (!affected.length) return;
  let results;
  try { results = await renderMain?.(affected.map(({ storyId, baseRetry }) => ({ storyId, ...baseRetry }))); }
  catch (error) { results = new Map(affected.map(({ storyId }) => [storyId, { verdict: "UNAVAILABLE", play: error.message }])); }
  for (const story of affected) {
    story.baseRetry.main = results?.get(story.storyId) ?? { verdict: "UNAVAILABLE", play: "No clean main Storybook was available for this comparison" };
  }
}
