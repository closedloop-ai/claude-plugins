import { existsSync, readFileSync } from "node:fs";
import { sessionChangeLog } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";

/** Check overlaps in the session change log and attached ticket at publication. */
export function overlapEvidenceProblems(worktree, { overlap, overlapUnavailable }, ticketText, publishing) {
  if (overlap === null) return publishing ? ["open pull requests could not be read, so overlap is unchecked"] : [];
  if (!overlap.length && !overlapUnavailable.length) return [];
  const { file } = sessionChangeLog(worktree);
  const changeLog = existsSync(file) ? readFileSync(file, "utf8") : "";
  const recorded = (text, number) => new RegExp(`^[ \\t]*(?:[-*][ \\t]+)?Overlap: #${number}\\b`, "m").test(text);
  return [
    ...overlap.flatMap(({ number }) => {
      const line = `Overlap: #${number}`;
      return [
        ...(recorded(changeLog, number) ? [] : [`record "${line}" in the session change log`]),
        ...(ticketText === undefined || recorded(ticketText, number) ? [] : [`record "${line}" in the ticket`]),
      ];
    }),
    ...overlapUnavailable.filter(({ number, reason }) => !changeLog.includes(`Overlap unavailable: #${number} (${reason})`))
      .map(({ number, reason }) => `record "Overlap unavailable: #${number} (${reason})" in the session change log; no overlap conclusion is possible`),
  ];
}
