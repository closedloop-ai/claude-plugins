import { proseLines } from "../../../shared/markdown-lines.mjs";

const FLAG = /^\s*[-*+]\s+Replaces or parallels an existing capability\s*:/i;
const SECTION = /^(#{2,6})\s+Existing path comparison\s*$/i;
const HEADING = /^(#{1,6})\s/;
const CODE = /^\s*[-*+]\s+Existing code:\s+`[^`\s]+`\s+\(`[^`]+`\)/i;
const DIMENSIONS = ["Size and scale", "Retries and idempotency", "Request time limits", "Memory", "Pre-existing persisted data"];
const COMPARISON = /^Existing:\s*[^|\s][^|]*\|\s*Proposed:\s*[^|\s][^|]*\|\s*Why:\s*\S/i;
const NOT_APPLICABLE = /^Not applicable because\s+\S/i;

/** Check the structure of a requirements-flagged plan. Reviewers verify its claims and reasons against main. */
export function existingPathComparisonProblems(markdown) {
  const lines = [...proseLines(markdown)];
  const flag = lines.find(([, content]) => FLAG.test(content));
  if (!flag) return [];
  const start = lines.findIndex(([, content]) => SECTION.test(content));
  if (start < 0) return [{ line: flag[0] + 1, kind: "a plan that replaces or parallels an existing capability needs an Existing path comparison" }];
  const [line, title] = lines[start];
  const level = SECTION.exec(title)[1].length;
  const end = lines.findIndex(([, content], index) => index > start && (HEADING.exec(content)?.[1].length ?? Infinity) <= level);
  const section = lines.slice(start + 1, end < 0 ? undefined : end).map(([, content]) => content);
  const rows = new Map(section.flatMap((content) => {
    const entry = /^\s*[-*+]\s+([^:]+):\s*(.*)$/.exec(content);
    return entry ? [[entry[1].trim().toLowerCase(), entry[2]]] : [];
  }));
  const problems = [];
  if (!section.some((content) => CODE.test(content))) problems.push("name the existing file and function under Existing code");
  for (const dimension of DIMENSIONS) {
    const value = rows.get(dimension.toLowerCase()) ?? "";
    if (!COMPARISON.test(value) && !NOT_APPLICABLE.test(value)) problems.push(`${dimension} needs Existing, Proposed and Why, or a reason it does not apply`);
  }
  return problems.map((problem) => ({ line: line + 1, kind: `Existing path comparison: ${problem}` }));
}
