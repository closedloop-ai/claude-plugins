import { readFileSync } from "node:fs";
import { markdownTextBlocks } from "../../vibe/scripts/markdown-blocks.mjs";
import { isAgentAttribution, readOperatorRuling } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const PROGRAM_RULING = /^\s*[-*]\s+Ruling \d{4}-\d{2}-\d{2} \(((?:operator message|AskUserQuestion|ticket)(?:: [^)]*)?)\):\s+(.+)$/i;
const SKILL_NAME = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const QUALIFIED_SKILL = String.raw`${SKILL_NAME}(?::${SKILL_NAME})?`;
const SKILL_ACTION = String.raw`(?<action>(?<![\w:/-])(?:(?<prohibition>do\s+not|don['’]t|never)(?:\s*(?:,[^,]*,|\([^()]*\)))?\s+(?:ever\s+|under any circumstances\s+)?)?(?:invoke|load|use|run)(?![\w:/-]))`;
const SKILL_REFERENCE = String.raw`(?:^|[^\w/])(?:\$(?<dollar>${SKILL_NAME})|/(?<slash>${SKILL_NAME}:${SKILL_NAME})|\x60(?<code>${QUALIFIED_SKILL})\x60\s+skill\b)(?![\w:-])`;
const SKILL_EXCLUSION = /\b(?:not|except|excluding|rather than|instead of)\b(?:\s+the\b)?[\s*_'"`(]*$/i;
const SKILL_TOKENS = new RegExp(String.raw`${SKILL_ACTION}|${SKILL_REFERENCE}`, "gi");
const PLAIN_SKILL = new RegExp(String.raw`^\s+(?:the\s+)?(${QUALIFIED_SKILL})\s+skill\b`, "i");

/** Legacy migration only: discover positive skill directions in mention order. */
function* rulingSkills(ruling) {
  for (const clause of ruling.split(/[.!?;]\s+/)) {
    let prohibited = false;
    let tokenEnd = 0;
    for (const match of clause.matchAll(SKILL_TOKENS)) {
      if (match.index < tokenEnd) continue;
      const { action, prohibition, dollar, slash, code } = match.groups;
      const connector = clause.slice(tokenEnd, match.index);
      const excluded = SKILL_EXCLUSION.test(connector);
      tokenEnd = match.index + match[0].length;
      if (action) {
        prohibited = Boolean(prohibition) || excluded || (prohibited && /\b(?:or|nor)\s*$/i.test(connector));
        const name = PLAIN_SKILL.exec(clause.slice(tokenEnd));
        if (!name) continue;
        tokenEnd += name[0].length;
        if (!prohibited) yield name[1].toLowerCase();
      } else {
        // An exclusion applies to the rest of its list, until a new directive or sentence.
        prohibited ||= excluded;
        const name = dollar ?? slash ?? code;
        if (!prohibited && name === name.toLowerCase()) yield name;
      }
    }
  }
}

const IDS_MARKER = /^\s*<!-- vibe-skill-ids: (.*?) -->\s*$/;
const QUALIFIED_ID = new RegExp(`^${QUALIFIED_SKILL}$`);

function recordedIds(line) {
  const match = IDS_MARKER.exec(line ?? "");
  if (!match) return null;
  try {
    const ids = JSON.parse(match[1]);
    if (Array.isArray(ids) && ids.every(id => typeof id === "string" && QUALIFIED_ID.test(id))) return ids;
  } catch { /* An unfinished metadata line grants no skills. */ }
  return [];
}

function* operatorRecords(source, lines) {
  for (const block of markdownTextBlocks(source, { preserveCode: true })) {
    const raw = lines[block.line];
    const [, attribution] = PROGRAM_RULING.exec(raw) ?? [];
    const [, , visible] = PROGRAM_RULING.exec(`- ${block.text.split("\n", 1)[0]}`) ?? [];
    if (!attribution || isAgentAttribution(attribution) || !visible) continue;
    yield { line: block.line, raw, visible };
  }
}

function legacyIds({ raw, visible }) {
  const ruling = visible.startsWith("Answer: ")
    ? markdownTextBlocks(readOperatorRuling(raw).ruling?.quote ?? "", { preserveCode: true }).map(item => item.text).join("\n")
    : visible;
  return [...new Set(rulingSkills(ruling))];
}

/** Read approved skill IDs from ruling metadata. Older unannotated records remain readable during migration. */
export function* approvedRulingSkillIds(source) {
  const lines = source.split(/\r\n|\n|\r/);
  for (const record of operatorRecords(source, lines)) {
    yield* recordedIds(lines[record.line + 1]) ?? legacyIds(record);
  }
}

/** Annotate older operator records without changing the human-readable ruling or a recorded answer. */
export function migrateRulingSkillIds(source) {
  const newline = source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const lines = source.split(/\r\n|\n|\r/);
  const annotations = new Map();
  for (const record of operatorRecords(source, lines)) {
    if (recordedIds(lines[record.line + 1]) !== null) continue;
    const ids = legacyIds(record);
    if (ids.length) annotations.set(record.line, `<!-- vibe-skill-ids: ${JSON.stringify(ids)} -->`);
  }
  return lines.flatMap((line, index) => annotations.has(index) ? [line, annotations.get(index)] : [line]).join(newline);
}

if (isEntryPoint(import.meta.url)) {
  const [source, ...extra] = process.argv.slice(2);
  if (!source || extra.length) throw new Error("Usage: ruling-skill-ids.mjs <rulings.md>");
  process.stdout.write(migrateRulingSkillIds(readFileSync(source, "utf8")));
}
