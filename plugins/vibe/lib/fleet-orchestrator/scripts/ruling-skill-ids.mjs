import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { fencedLineRanges, markdownTextBlocks } from "../../vibe/scripts/markdown-blocks.mjs";
import { isAgentAttribution, readOperatorRuling } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import path from "node:path";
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
const CAPTURE_MARKER = /^<!-- vibe-skill-ids-for: ([a-f0-9]{64}) (.*?) -->$/;
const QUALIFIED_ID = new RegExp(`^${QUALIFIED_SKILL}$`);

function recordedIds(line) {
  const match = IDS_MARKER.exec(line ?? "");
  return match ? parseIds(match[1]) : null;
}

function parseIds(value) {
  try {
    const ids = JSON.parse(value);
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

function rulingKey(entry) {
  return createHash("sha256").update(entry).digest("hex");
}

function capturedIds(lines) {
  const records = new Map();
  const fences = fencedLineRanges(lines.join("\n"));
  for (const [index, line] of lines.entries()) {
    if (fences.some(([from, to]) => index >= from && index < to)) continue;
    const match = CAPTURE_MARKER.exec(line);
    if (match && !records.has(match[1])) records.set(match[1], parseIds(match[2]));
  }
  return records;
}

/** Read only approved metadata. Human-readable ruling prose is not dispatch input. */
export function* approvedRulingSkillIds(source) {
  const lines = source.split(/\r\n|\n|\r/);
  const captured = capturedIds(lines);
  for (const record of operatorRecords(source, lines)) {
    yield* captured.get(rulingKey(record.raw)) ?? recordedIds(lines[record.line + 1]) ?? [];
  }
}

/** Append structured IDs for a verified answer. The key keeps the receipt tied to that exact ruling across appends. */
export function captureRulingSkillIds(file, lineNumber, answer, ids = []) {
  const lines = readFileSync(file, "utf8").split(/\r\n|\n|\r/);
  const entry = lines[lineNumber - 1];
  const record = entry && operatorRecords(entry, [entry]).next().value;
  if (!record || readOperatorRuling(entry).ruling?.quote !== answer) return;
  const approved = [...new Set(ids)].filter(id => QUALIFIED_ID.test(id));
  if (!approved.length) return;
  const key = rulingKey(entry);
  if (capturedIds(lines).has(key)) return;
  appendFileSync(file, `\n<!-- vibe-skill-ids-for: ${key} ${JSON.stringify(approved)} -->\n`);
}

const MIGRATED = "<!-- vibe-skill-ids-migrated: 1 -->";

/** Migrate active legacy rulings once, preserving original lines and existing approvals. */
export function readMigratedRulingSkillIds(file) {
  let source;
  try {
    source = readFileSync(file, "utf8");
    const lines = source.split(/\r\n|\n|\r/);
    if (!lines.includes(MIGRATED)) {
      const captured = capturedIds(lines);
      const entries = [...operatorRecords(source, lines)].flatMap(record => {
        const key = rulingKey(record.raw);
        if (captured.has(key) || recordedIds(lines[record.line + 1]) !== null) return [];
        const ids = legacyIds(record);
        return ids.length ? [`<!-- vibe-skill-ids-for: ${key} ${JSON.stringify(ids)} -->`] : [];
      });
      const tail = ["", ...entries, MIGRATED, ""].join("\n");
      appendFileSync(file, tail);
      source += tail;
    }
  } catch (error) {
    if (error.code !== "ENOENT") policyAdvisory({ code: "RULING_SKILLS_MIGRATION", directory: path.dirname(file),
      found: `Could not migrate ${path.basename(file)} (${error.code ?? "read or write failed"})`,
      suggest: "restore file access and resume to complete the skill ID migration" });
  }
  return approvedRulingSkillIds(source ?? "");
}

function skillIdsMarker(ids) {
  return `<!-- vibe-skill-ids: ${JSON.stringify(ids)} -->`;
}

/** Annotate older operator records without changing the human-readable ruling or a recorded answer. */
export function migrateRulingSkillIds(source) {
  const newline = source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const lines = source.split(/\r\n|\n|\r/);
  const annotations = new Map();
  const captured = capturedIds(lines);
  for (const record of operatorRecords(source, lines)) {
    if (captured.has(rulingKey(record.raw)) || recordedIds(lines[record.line + 1]) !== null) continue;
    const ids = legacyIds(record);
    if (ids.length) annotations.set(record.line, skillIdsMarker(ids));
  }
  return lines.flatMap((line, index) => annotations.has(index) ? [line, annotations.get(index)] : [line]).join(newline);
}

if (isEntryPoint(import.meta.url)) {
  const [source, ...extra] = process.argv.slice(2);
  if (!source || extra.length) throw new Error("Usage: ruling-skill-ids.mjs <rulings.md>");
  process.stdout.write(migrateRulingSkillIds(readFileSync(source, "utf8")));
}
