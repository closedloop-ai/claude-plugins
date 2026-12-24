#!/usr/bin/env node
// Refuses to mark a PRD or plan EXECUTED until its first section is the
// production visual-QA flag section (operator ruling, 2026-10-21): every
// feature flag its shipped changes rely on, where to see each in production,
// and each flag's current production state, checked after the last merge, so
// someone else can visual-QA the work in production.
// A PRD is also executed only when every child it PRODUCES is DONE or
// CANCELED: a PRD was once marked EXECUTED with four children still open.
// A ticket (`--kind ticket`) is DONE only when every acceptance criterion box
// is checked, or the unchecked one names `Follow-up: <slug>` (the ticket that
// carries it) or `Excluded: <human name or operator ruling>, <YYYY-MM-DD>`
// in a ruling that names the ticket (`--slug`) or its PRD (`--prd`):
// about sixty children were once swept to DONE with their criteria unchecked,
// minutes after a merge.
// Prints one JSON object; exits 0 when the document may be marked EXECUTED (a
// ticket DONE) and 1 otherwise. Changes nothing.
//
// Use --worktree <path> to record advisories in a checkout other than the current one.
// Usage: executed-check.mjs --kind plan --file <document body .md> --last-merge <iso time of the last merged pull request>
//        executed-check.mjs --kind prd --file <...> --last-merge <...> --children <children.json>
//        executed-check.mjs --kind ticket --file <ticket body .md, read just now> --slug <ticket slug> [--prd <PRD slug>]
// children.json: the PRODUCES children read just now, `[{"slug", "status"}]`.

import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { criteriaStates } from "./criteria-audit.mjs";
import { rulingNamesScope } from "./rulings-check.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { exitOnProviderBroken } = await vibeCore("lib/vibe/scripts/provider.mjs");

export const SECTION = "Production visual QA";
const HEADING = /^##\s+(.+?)\s*$/;
const CHECKED = /^\s*(?:[-*]\s+)?Checked:\s*(\S+)/m;
const FLAG_ROW = /^\s*(?:[-*]\s+`[^`]+`|\|\s*`[^`]+`\s*\|)/m;
const NO_FLAGS = /^\s*(?:[-*]\s+)?No flags:\s*\S/m;
const KINDS = new Set(["plan", "prd", "ticket"]);
const FOLLOW_UP = /\bFollow-up:\s*[A-Z][A-Z0-9]+-\d+/;
const EXCLUDED = /\bExcluded:\s*(?:operator ruling|[A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+)+),\s*\d{4}-\d{2}-\d{2}/;
const FINISHED = new Set(["DONE", "CANCELED"]);

/** `body` without a leading production visual-QA section, which the ticket worker adds to the tracker's copy only. */
export function withoutProductionSection(body) {
  const lines = body.split("\n");
  const first = lines.findIndex((line) => HEADING.test(line));
  if (first < 0 || HEADING.exec(lines[first])[1] !== SECTION) return body;
  const next = lines.findIndex((line, index) => index > first && /^#{1,6}\s/.test(line));
  const checked = lines.findIndex((line, index) => index > first && (next < 0 || index < next) && CHECKED.test(line));
  return checked < 0 ? body : [...lines.slice(0, first), ...lines.slice(checked + 1)].join("\n");
}

/** Problems with a PRD's children: each one not DONE or CANCELED. */
export function childProblems(children) {
  if (!Array.isArray(children)) {
    return ["--children must be a JSON array of {slug, status}"];
  }
  return children
    .filter((child) => !FINISHED.has(child?.status))
    .map((child) => `child ${child?.slug ?? "?"} is ${child?.status ?? "missing a status"}; a PRD is executed only when every PRODUCES child is DONE or CANCELED`);
}

/** Problems that keep a ticket from DONE: no criteria read, or an unchecked one with no follow-up or human exclusion. */
export function ticketProblems(body, scope = []) {
  const criteria = criteriaStates(body);
  if (criteria.length === 0) {
    return ["no acceptance criteria checkboxes found; read the ticket body just now (its latest version) and pass it with --file"];
  }
  const excluded = (text) => EXCLUDED.test(text) && (scope.length === 0 || rulingNamesScope(text.slice(text.search(EXCLUDED)), scope));
  return criteria
    .filter((criterion) => !criterion.checked && !FOLLOW_UP.test(criterion.text) && !excluded(criterion.text))
    .map((criterion) => `${criterion.id} is unchecked: "${criterion.text.slice(0, 120)}"; check it against the merged code, or name \`Follow-up: <slug>\` or \`Excluded: <human name or operator ruling>, <YYYY-MM-DD>\` on it${scope.length ? `, in a ruling that names ${scope.join(" or ")}` : ""}`);
}

/** Problems that keep `body` from being marked EXECUTED after a merge at `lastMerge`. */
export function executedProblems(body, lastMerge) {
  const lines = body.split("\n");
  const first = lines.findIndex((line) => HEADING.test(line));
  if (first < 0 || HEADING.exec(lines[first])[1] !== SECTION) {
    return [`the first section is not "## ${SECTION}"; add it at the top: each flag key in backticks, where to see it in production and its current state, or "No flags: <why>", then "Checked: <ISO time>"`];
  }
  const end = lines.findIndex((line, index) => index > first && HEADING.test(line));
  const section = lines.slice(first + 1, end < 0 ? lines.length : end).join("\n");
  const problems = [];
  if (!FLAG_ROW.test(section) && !NO_FLAGS.test(section)) {
    problems.push("the section lists no flag (a `key` row) and no \"No flags: <why>\" line");
  }
  const merged = Date.parse(lastMerge);
  const checked = Date.parse(CHECKED.exec(section)?.[1] ?? "");
  if (!Number.isFinite(checked)) {
    problems.push("the section has no \"Checked: <ISO time>\" line");
  } else if (!Number.isFinite(merged)) {
    problems.push(`--last-merge ${JSON.stringify(lastMerge)} is not a time`);
  } else if (checked < merged) {
    problems.push(`the flag states were checked at ${new Date(checked).toISOString()}, before the last merge at ${new Date(merged).toISOString()}; check them again`);
  }
  return problems;
}

function main() {
  const { values } = parseArgs({ options: { kind: { type: "string" }, worktree: { type: "string" }, file: { type: "string" }, "last-merge": { type: "string" }, children: { type: "string" }, slug: { type: "string" }, prd: { type: "string" } } });
  const error = !KINDS.has(values.kind) ? "--kind plan, --kind prd or --kind ticket is required."
    : !values.file ? "--file is required."
    : values.kind !== "ticket" && !values["last-merge"] ? "--last-merge is required."
    : values.kind === "ticket" && !values.slug ? "--kind ticket needs --slug <ticket slug> (and --prd <PRD slug> when it has one)."
    : values.kind === "prd" && !values.children ? "--kind prd needs --children <file> with its PRODUCES children read just now."
    : null;
  if (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    process.exitCode = 1;
    return;
  }
  const body = readFileSync(path.resolve(values.file), "utf8");
  const problems = values.kind === "ticket" ? ticketProblems(body, [values.slug, values.prd].filter(Boolean)) : [
    ...executedProblems(body, values["last-merge"]),
    ...(values.kind === "prd" ? childProblems(JSON.parse(readFileSync(path.resolve(values.children), "utf8"))) : []),
  ];
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, problems }, null, 2)}\n`);
  if (problems.length) {
    let worktree = values.worktree;
    if (!worktree) {
      // Standalone reports can point at a document in a checkout other than the caller's.
      try { worktree = git(path.dirname(path.resolve(values.file)), ["rev-parse", "--show-toplevel"]); }
      catch { /* Out-of-tree evidence uses the advisory helper's normal caller-directory fallback. */ }
    }
    policyAdvisory({ code: "EXECUTED_UNVERIFIED", worktree, found: problems.join("; "),
      suggest: "record the missing execution evidence or the follow-up in the ticket or plan" });
  }
}

if (isEntryPoint(import.meta.url)) {
  exitOnProviderBroken();
  main();
}
