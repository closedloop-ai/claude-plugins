import { readFileSync } from "node:fs";
import path from "node:path";
import { markdownTextBlocks } from "../../vibe/scripts/markdown-blocks.mjs";
import { recordedOperatorName } from "../../vibe/scripts/session-record.mjs";
import { parseRulingRecords, selectUnreadRulings, unclassifiedRulingLine } from "./ruling-records.mjs";
import { recordRun, RUN_LEDGER } from "./run-ledger.mjs";

const SEARCH = /^\s*(?:[-+*]\s+)?Rulings and ledger searched\s*:/i;
const UNCLASSIFIED = /^UNCLASSIFIED rulings\.md:\d+ /;
const UNAVAILABLE = /^Experiment dispatch unavailable: /;
const results = new WeakMap();

/** Validate the generated line against the searches carried by the current explicit dispatch. */
export function experimentBriefProblem(text, evidence) {
  if (!evidence) return null;
  const result = results.get(evidence);
  if (!result) return "Experiment dispatch needs results from both program searches.";
  if (result.problem) return result.problem;
  const lines = text.split(/\r?\n/).filter(line => SEARCH.test(line));
  return lines.length === 1 && lines[0] === result.summary.split("\n", 1)[0] ? null
    : "Experiment dispatch is missing its generated search summary.";
}

/** Search both files for an explicit operation. Incomplete searches leave ordinary work available. */
export function prepareExperimentBrief(text, query, programDir) {
  if (query === undefined) return { prompt: renderExperimentBrief(text) };
  const keyword = query.trim().toLowerCase();
  const problems = [];
  if (!keyword || /[\r\n]/.test(query)) problems.push("--experiment needs a nonempty search phrase on one line");
  if (!programDir) problems.push("Experiment dispatch needs its fleet program directory");
  const read = file => {
    if (!programDir) return null;
    try { return readFileSync(path.join(programDir, file), "utf8"); }
    catch (error) { problems.push(`Experiment search could not read ${file} (${error.code ?? "read failed"})`); return null; }
  };
  const rulingText = read("rulings.md");
  const ledgerText = read(RUN_LEDGER);
  const matches = line => line.toLowerCase().includes(keyword);
  const { records, unread } = parseRulingRecords(rulingText ?? "", { operator: recordedOperatorName(process.cwd()) });
  const candidates = selectUnreadRulings("rulings.md", unread, matches);
  const rulings = rulingText === null ? null : records.filter(({ decision }) => matches(decision)).length;
  const ledger = ledgerText === null ? null : markdownTextBlocks(ledgerText).flatMap(({ text }) => text.split("\n")).filter(matches).length;
  const evidence = Object.freeze({ query: query.trim(), rulings, ledger,
    ...(candidates.matches.length && { unclassified: candidates.matches }) });
  const format = count => `${count} ${count === 1 ? "match" : "matches"}`;
  const problem = problems.join("; ") || null;
  const coverage = [`rulings ${unread.length ? "partial" : "completed"}: ${format(rulings)}`,
    candidates.warning, `ledger completed: ${format(ledger)}`].filter(Boolean);
  const summary = problem ? `Experiment dispatch unavailable: ${problem}. Continue ordinary work and retry the experiment after both searches complete.`
    : [`Rulings and ledger searched: ${coverage.join("; ")}`,
      ...candidates.matches.map(entry => unclassifiedRulingLine(entry).replace(/\n\s*/g, " "))].join("\n");
  results.set(evidence, { problem, summary });
  return { prompt: renderExperimentBrief(text, summary), evidence, summary };
}

/** Record an explicit dispatch attempt with the actual search counts and its disposition. */
export function recordExperimentDispatch(dir, { prompt, evidence }, { command, commit, role }) {
  if (!evidence) return;
  const problem = experimentBriefProblem(prompt, evidence);
  recordRun(dir, { kind: "experiment", command, commit, role,
    numbers: `rulings=${evidence.rulings ?? "unavailable"}, ledger=${evidence.ledger ?? "unavailable"}`,
    findings: problem ?? `searches completed for "${evidence.query}"`,
    report: { query: evidence.query, rulings: evidence.rulings, ledger: evidence.ledger, problem } });
}

/** Remove caller-authored counts and add only the dispatcher's generated summary. */
export function renderExperimentBrief(text, summary) {
  const lines = text.split(/\r?\n/);
  const retained = lines.filter(line => !SEARCH.test(line) && !UNCLASSIFIED.test(line) && !UNAVAILABLE.test(line));
  if (!summary && lines.length === retained.length) return text;
  return [retained.join("\n").trimEnd(), summary].filter(Boolean).join("\n\n") + "\n";
}
