import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export const FrozenOutcome = Object.freeze({
  Identical: "identical", UnstableOnBase: "unstable-on-base", SameFailure: "same-failure", Blocking: "blocking", BaseBroken: "base-broken",
});

const MAX_FRESH_PAIRS = 20;
const MIN_REPEATS = 2;
const SHA = /^[a-f0-9]{40}$/;

/** Return the same failure text for comparison and diagnostics, including renders read from older caches. */
export function playFailureMessage(render) {
  const message = render.failure?.message;
  return message == null ? null : stripVTControlCharacters(message);
}

/** One frozen play identity shared by historical and post-drain comparisons. */
export function playOutcome(render) {
  return JSON.stringify([render.verdict, stripVTControlCharacters(render.reason ?? ""), render.failure?.type ?? null, playFailureMessage(render)]);
}

function fingerprint(render) {
  return render?.pixels && JSON.stringify([playOutcome(render), render.pixels]);
}

function confirmedIdentity(controls) {
  if (controls.length !== 2 || controls.some(({ comparison }) => comparison?.outcome !== FrozenOutcome.Identical)) return false;
  const renders = controls.flatMap(({ comparison }) => [comparison.renders?.base, comparison.renders?.head]);
  const identity = renders[0]?.pixels;
  return typeof identity === "string" && identity.length > 0
    && renders.every((render) => render?.verdict === "PASS" && render.pixels === identity);
}

function failureSignatures(renders) {
  return playSignatures(renders.filter((render) => render?.verdict === "FAIL"));
}

function playSignatures(renders) {
  return new Map(renders.filter(Boolean).map((render) => [playOutcome(render), describePlay(render)]));
}

/** Whether a base render reproduced each failed head render exactly: the same play outcome and the same pixels. */
function reproducedExactly(base, head) {
  const baseFailures = new Set(base.filter((render) => render?.verdict === "FAIL").map(fingerprint).filter(Boolean));
  return head.every((render) => render?.verdict !== "FAIL" || baseFailures.has(fingerprint(render)));
}

/** The first isolated comparison showing changed pixels even though both plays passed. */
export function passedPairChange(controls) {
  return controls.find(({ comparison }) => {
    const { base, head } = comparison?.renders ?? {};
    return base?.verdict === "PASS" && head?.verdict === "PASS" && base.pixels !== head.pixels;
  })?.comparison;
}

function originalRenders(original, side) {
  return Object.entries(original.renders ?? {}).filter(([name]) => name.startsWith(side)).map(([, render]) => render);
}

/**
 * The repetition rule for a failed head, shared by the classifier and the parallel confirmation. A head failure
 * clears only when the base had it: beside a passing base repetition, a base render must have reproduced each head
 * failure exactly, pixels included (unstable-on-base); otherwise a passing base repetition blocks. With no passing
 * base repetition, a head failure signature the base never had blocks, and varying base failures that cover the
 * head are unstable-on-base.
 */
export function repeatedFailureState(base, head) {
  if (base.length < MIN_REPEATS) return {};
  const headErrors = failureSignatures(head);
  const baseErrors = failureSignatures(base);
  if (headErrors.size > 0 && base.some((render) => render.verdict === "PASS")) {
    return reproducedExactly(base, head) ? { unstable: true, reproduced: true } : { basePassed: true };
  }
  if ([...headErrors.keys()].some((signature) => !baseErrors.has(signature))) return { novelHead: true };
  const unstable = baseErrors.size > 1 && base.every((render) => render.verdict === "FAIL");
  return { unstable };
}

/** The verdict reason and failure text on one line, so each story stays one line of output. */
export function describePlay(render) {
  const message = playFailureMessage(render);
  return message ? `${render.reason}: ${message.replace(/\s+/g, " ").trim()}` : render.reason;
}

/** Explain a head play outcome not represented in the observed base repetitions. */
export function playChange(bases, head, renders) {
  const [base] = bases;
  if (new Set(bases.map(playOutcome)).size > 1) {
    return `the play's outcome differs between ${renders} and the branch matches none of them: branch ${head.verdict} (${describePlay(head)})`;
  }
  if (base.verdict !== head.verdict) {
    return `play ${base.verdict} on the base, ${head.verdict} on the branch${head.verdict === "FAIL" ? ` (${describePlay(head)})` : ""}`;
  }
  return `the failure changed: base ${describePlay(base)}, branch ${describePlay(head)}`;
}

function combinedRenders(original, controls, side) {
  return [...originalRenders(original, side), ...controls.map(({ comparison }) => comparison?.renders?.[side]).filter(Boolean)];
}

function repeatedBaseOutcome(controls, original, originalFailure) {
  const base = controls.map(({ comparison }) => comparison?.renders?.base);
  const head = controls.map(({ comparison }) => comparison?.renders?.head);
  if ([...base, ...head].some((render) => !fingerprint(render) || !["PASS", "FAIL"].includes(render.verdict)
    || render.verdict === "FAIL" && (!render.failure?.type || !render.failure?.message))) return { contradictory: true };
  const proof = repeatedFailureState(combinedRenders(original, controls, "base"), combinedRenders(original, controls, "head"));
  if (proof.basePassed || proof.reproduced && passedPairChange(controls)) return { contradictory: true };
  if (proof.novelHead) return {};
  if (proof.unstable) {
    return { outcome: FrozenOutcome.UnstableOnBase, reason: proof.reproduced
      ? "a base render reproduced every observed head failure exactly, pixels included"
      : "every repeated base play failed and the base reproduced every observed head failure" };
  }
  const exact = [base, head].every((renders) => renders.filter((render) => fingerprint(render) === originalFailure).length >= MIN_REPEATS);
  return exact ? { outcome: FrozenOutcome.SameFailure, reason: "play failed the same way with identical pixels in repeated fresh base and head contexts" } : {};
}

/** Render each side's distinct play outcomes beneath their own story heading. */
export function repeatedFailureLines(story) {
  const { parallel = story, controls = [] } = story.parallelConfirmation ?? {};
  const base = combinedRenders(parallel, controls, "base");
  const head = combinedRenders(parallel, controls, "head");
  const proof = repeatedFailureState(base, head);
  if (story.outcome !== FrozenOutcome.UnstableOnBase || !proof.unstable) return [];
  return [
    `## ${story.storyId} (${story.outcome})`,
    ...[...playSignatures(base).values()].map((play) => `- Base: ${play}`),
    ...[...playSignatures(head).values()].map((play) => `- Head: ${play}`),
  ];
}

/**
 * Rechecks provisional parallel blocks on their assigned browsers after all workers drain.
 * The caller renders both sides without cache at the original clock and viewport.
 * Retain the original parallel evidence and apply the bounded repetition rule.
 */
export async function confirmParallelFrozenBlocks(stories, out, compare, source) {
  for (const [index, original] of stories.entries()) {
    if (original.outcome !== FrozenOutcome.Blocking || original.pixelStabilityBlocked) continue;
    const controls = [];
    const capture = async (count) => {
      const directory = path.join(out, "isolated-confirmation", `pair-${count}`);
      try {
        controls.push({ directory, comparison: await compare(original.storyId, directory, index) });
      } catch (error) {
        controls.push({ directory, error: String(error?.message ?? error).slice(0, 500) });
        return false;
      }
      return true;
    };
    if (await capture(1)) await capture(2);
    const proof = repeatedFailureState(combinedRenders(original, controls, "base"), combinedRenders(original, controls, "head"));
    const identical = !original.baseRetryMatched && !proof.basePassed && !proof.novelHead && confirmedIdentity(controls);
    const head = original.renders?.head;
    const originalFailure = head?.verdict === "FAIL" && head.failure?.type && head.failure?.message
      && fingerprint({ ...head, pixels: original.parallelFailurePixels });
    let preexisting;
    if (!identical && originalFailure && SHA.test(source?.base ?? "") && SHA.test(source?.head ?? "")) {
      for (let count = 3; count <= MAX_FRESH_PAIRS + 1; count++) {
        const proof = repeatedBaseOutcome(controls, original, originalFailure);
        if (proof.outcome || proof.contradictory || count > MAX_FRESH_PAIRS) {
          preexisting = proof.outcome && proof;
          break;
        }
        if (!await capture(count)) break;
      }
    }
    const accepted = identical || Boolean(preexisting);
    const parallelConfirmation = { accepted, parallel: original, controls, source };
    if (identical) {
      stories[index] = { ...controls[1].comparison, reason: "two isolated base/head pairs matched with one successful render identity", parallelConfirmation };
    } else if (preexisting) {
      stories[index] = { ...original, outcome: preexisting.outcome, reason: preexisting.reason, parallelConfirmation };
    } else {
      const changed = proof.reproduced && passedPairChange(controls);
      stories[index] = { ...original, ...(changed ? { reason: "the render changed", crop: changed.crop } : {}), parallelConfirmation };
    }
  }
}
