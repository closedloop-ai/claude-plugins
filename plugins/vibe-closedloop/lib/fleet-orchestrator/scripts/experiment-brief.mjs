import { proseLines } from "../../../shared/markdown-lines.mjs";

const EXPERIMENT = /^\s*(?:[-*]\s+)?Experiment\s*:/i;
const EXPERIMENT_DIRECTIVE = /^\s*(?:[-*]\s+)?(?:(?:task|assignment|objective):\s*)?(?:please\s+)?(?:run|launch|start|conduct|repeat|rerun|execute)\b[^.!?\n]*\bexperiments?\b/i;
const SEARCH = /^\s*(?:[-*]\s+)?Rulings and ledger searched\s*:\s*(.*)$/i;
const RESULTS = /^rulings(?:\.md)?\s+completed:\s*([^;]+);\s*ledger\s+completed:\s*([^;]+)$/i;
const MATCH_COUNT = /^(?:0|[1-9][0-9]*)\s+match(?:es)?$/i;

/** An experiment dispatch records what was found in each of the two search sources. */
export function experimentBriefProblem(text) {
  const lines = Array.from(proseLines(String(text ?? "").replace(/<!--[^]*?(?:-->|$)/g, "")), ([, line]) => line);
  if (!lines.some((line) => EXPERIMENT.test(line) || EXPERIMENT_DIRECTIVE.test(line))) return null;
  const searches = lines.flatMap((line) => SEARCH.exec(line)?.[1]?.trim() ?? []);
  const results = searches.length === 1 ? RESULTS.exec(searches[0]) : null;
  if (results && results.slice(1).every(result => MATCH_COUNT.test(result.trim()))) return null;
  return 'An experiment brief needs one completed search for each source before launch. Use "Rulings and ledger searched: rulings completed: 0 matches; ledger completed: 2 matches".';
}
