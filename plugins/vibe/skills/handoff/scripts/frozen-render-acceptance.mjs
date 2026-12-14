import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { sessionLiveTicket } from "../../../lib/vibe/scripts/session-record.mjs";
import { frozenInputs, frozenStoryIds } from "./frozen-render.mjs";
import { currentLiveTicket, fingerprintedReader } from "./path-citations.mjs";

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
    const results = readEvidence(row.results?.path, row.results);
    const result = JSON.parse(results.text);
    if (result.ok !== false || result.base !== base || result.head !== head || result.storyFiles !== storyFiles.length
        || result.inputs !== frozenInputs(worktree, base, storyFiles)) {
      return problem("Use the frozen render result for the current comparison and inputs");
    }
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
      criterion: row.criterion, reason, storyFiles, stories: accepted, results: results.fingerprint, ticketEvidence };
  } catch {
    return problem("Save the complete ticket, render result and cropped diffs before recording acceptance");
  }
}
