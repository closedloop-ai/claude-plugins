import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { sessionLiveTicket } from "../../../lib/vibe/scripts/session-record.mjs";
import { gateReplyVerifier } from "../../../lib/handoff/scripts/gate-override.mjs";
import { frozenInputs, frozenStoryIds } from "./frozen-render.mjs";
import { currentLiveTicket, fingerprintedReader } from "./path-citations.mjs";
import { FrozenOutcome, playFailureMessage, playOutcome, repeatedFailureState } from "./frozen-parallel-confirmation.mjs";

/** Check the saved comparison against the current base, head and selected inputs. */
function readBlockedResult(row, { worktree, base, head, storyFiles }) {
  const evidence = readEvidence(row.results?.path, row.results);
  const result = JSON.parse(evidence.text);
  if (result.ok !== false || result.base !== base || result.head !== head || result.storyFiles !== storyFiles.length
      || result.inputs !== frozenInputs(worktree, base, storyFiles)) return null;
  return { result, results: evidence.fingerprint };
}

/**
 * Bind a writer's acceptance to the current ticket criterion and the exact pixel differences.
 * The renderer's BLOCK verdict stays in the record. Unavailable or stale evidence returns a diagnostic.
 */
export function acceptedFrozenRender(row, { worktree, record, base, head, storyFiles }) {
  const problem = (message) => ({ problem: message });
  const ticket = sessionLiveTicket(record ?? {});
  const reason = typeof row.reason === "string" ? row.reason.trim() : "";
  if (record?.status !== "active" || !ticket || row.ticket !== ticket || !reason || /[\r\n]/.test(reason)) {
    return problem("Cite the session ticket and give a one-line explanation of the expected change");
  }
  if (row.commit !== head || row.base !== base || !storyFiles?.length) {
    return problem("Use the current comparison base, head and selected frozen stories");
  }
  try {
    const ticketEvidence = [];
    const live = currentLiveTicket(worktree, ticket, fingerprintedReader(ticketEvidence));
    const criteria = live?.criteria.filter(({ id }) => id === row.criterion);
    if (criteria?.length !== 1 || row.ticketVersion !== live.doc.latestVersion) return problem("Cite a criterion and version in the saved live ticket");
    const blocked = readBlockedResult(row, { worktree, base, head, storyFiles });
    if (!blocked) {
      return problem("Use the frozen render result for the current comparison and inputs");
    }
    const { result, results } = blocked;
    const ids = new Set(frozenStoryIds(worktree, base, storyFiles));
    const stories = new Map(Array.isArray(row.stories) ? row.stories.map((story) => [story?.id, story?.diff]) : []);
    if (!Array.isArray(result.blocking) || !result.blocking.length || stories.size !== row.stories?.length
        || stories.size !== result.blocking.length || new Set(result.blocking.map(({ storyId }) => storyId)).size !== stories.size) {
      return problem("List every changed story and its cropped diff exactly once");
    }
    const accepted = [];
    for (const { storyId, reason, crop } of result.blocking) {
      const expected = stories.get(storyId);
      if (!ids.has(storyId) || reason !== "the render changed" || !crop || expected?.path !== crop) {
        return problem("Acceptance applies to the selected stories with confirmed pixel changes and their exact cropped diffs");
      }
      const diff = evidenceFingerprint(crop);
      if (diff.path !== expected.path || diff.sha256 !== expected.sha256) return problem("The cropped diff changed since it was reviewed");
      accepted.push({ id: storyId, diff });
    }
    return { status: row.status, verdict: "FROZEN BLOCK", commit: head, base, ticket, ticketVersion: live.doc.latestVersion,
      criterion: row.criterion, reason, storyFiles, stories: accepted, results, ticketEvidence };
  } catch {
    return problem("Save the complete ticket, render result and cropped diffs before recording acceptance");
  }
}

/**
 * Accept a named subset of bounded flaky-play blocks only with a verified operator reply.
 * Derive counts and matching play signatures from the render result, never from the ruling.
 */
export function acceptedFrozenFlake(row, { worktree, record, base, head, storyFiles, verify = gateReplyVerifier }) {
  const problem = (message) => ({ problem: message });
  const ticket = sessionLiveTicket(record ?? {});
  if (record?.status !== "active" || !ticket || row.ticket !== ticket || row.commit !== head || row.base !== base || !storyFiles?.length) {
    return problem("Use the session ticket, current comparison base and head, and selected frozen stories");
  }
  try {
    const blocked = readBlockedResult(row, { worktree, base, head, storyFiles });
    if (!blocked) return problem("Use the frozen render result for the current comparison and inputs");
    const { result, results } = blocked;
    const ids = Array.isArray(row.stories) ? row.stories.map(({ id }) => id) : [];
    const selected = new Set(frozenStoryIds(worktree, base, storyFiles));
    const pending = new Set(result.blocking.map(({ storyId }) => storyId));
    if (!ids.length || new Set(ids).size !== ids.length || !ids.every(id => selected.has(id) && pending.has(id))) {
      return problem("Name each selected blocking story exactly once");
    }
    if (row.ruling !== `Approve ${ticket} frozen base flake ${head}: ${[...ids].sort().join(" ")}` ||
        !verify(worktree, head)(row.ruling)) return problem("Save the verbatim operator ruling naming these stories and this head");
    const details = new Map(result.details.map((story) => [story.storyId, story]));
    const stories = [];
    for (const id of ids) {
      const story = details.get(id);
      if (story?.outcome !== FrozenOutcome.Blocking || !Number.isSafeInteger(story.flakyPlayRenderLimit) || story.flakyPlayRenderLimit < 2) {
        return problem(`${id} has no blocking result after the bounded flaky-play retry`);
      }
      const renders = Object.entries(story.renders);
      const side = (name) => renders.filter(([key]) => key.startsWith(name)).map(([, render]) => render);
      const baseRenders = side("base");
      const headRenders = side("head");
      const primary = [baseRenders.slice(1), headRenders];
      const controls = story.parallelConfirmation?.controls ?? [];
      const samples = primary.map((frames, index) => [
        ...frames, ...controls.map(({ comparison }) => comparison?.renders?.[index === 0 ? "base" : "head"]),
      ]);
      if (!primary.every((frames) => frames.length === story.flakyPlayRenderLimit) ||
          !samples.every((frames) => frames.every((render) => ["PASS", "FAIL"].includes(render?.verdict) && render.pixels))) {
        return problem(`${id} needs complete base and head repetition evidence`);
      }
      const [baseFailures, headFailures] = samples.map((frames) => frames.filter(({ verdict }) => verdict === "FAIL"));
      const basePlays = new Set(baseFailures.map(playOutcome));
      const errors = [...new Set(headFailures.map(playFailureMessage))];
      if (!errors.length || errors.some((error) => !error) || !headFailures.every((failure) => basePlays.has(playOutcome(failure)))
          || !repeatedFailureState(baseRenders, [story.renders.head]).basePassed) {
        return problem(`${id} needs a matching base play failure for every head failure after the bounded retry`);
      }
      if (headFailures.length > baseFailures.length) return problem(`${id} fails more often on the head than on the base`);
      stories.push({ id, baseFailures: baseFailures.length, headFailures: headFailures.length,
        repetitions: samples[0].length, errors });
      pending.delete(id);
    }
    return { status: row.status, verdict: "FROZEN BLOCK", commit: head, base, ticket, storyFiles, stories, results,
      ruling: row.ruling, remainingStories: [...pending] };
  } catch {
    return problem("Save the complete frozen render result and its repetition evidence before accepting base flakes");
  }
}
