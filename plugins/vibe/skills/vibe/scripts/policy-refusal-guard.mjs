#!/usr/bin/env node
// Finds places where vibe's own scripts stop work over a policy or process condition. Operator ruling
// (2026-12-11): vibe never blocks work; it warns, suggests, records and alerts the orchestrator, then
// proceeds. The test fails on a policy refusal the baseline does not list, and the baseline only shrinks.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BASELINE_FILE = path.join(HERE, "policy-refusal-baseline.json");
export const REPO_ROOT = path.resolve(HERE, "../../../../..");

export const RefusalClass = Object.freeze({
  Policy: "POLICY",
  Safety: "ALLOWED-SAFETY",
  SecondPass: "ALLOWED-SECOND-PASS",
  Error: "ERROR",
  Usage: "USAGE",
});

const SOURCE = /\.(?:[cm]?js|py|sh)$/;
const SKIPPED_DIRECTORY = new Set(["dist", "fixtures", "node_modules", "__tests__", "tests", "test", "__pycache__"]);
const VENDORED = /\.min\.js$/;
const TEST_FILE = /\.test\.[cm]?js$|(?:^|[-/])test-(?:support|fixtures?)\.mjs$|-test-(?:support|fixtures?)\.mjs$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)conftest\.py$/;
// The five retained guards, and the shared dispatch and one-time override path they refuse through.
const SAFETY_FILE = /(?:^|\/)hooks\/(?:(?:kill|merge|shell-safety|protected-write|app-binary)-guard|hook-dispatch|hook-override)\.mjs$/;
const SECOND_PASS_FILE = /(?:^|\/)code-review-pass\.mjs$/;
const SECOND_PASS_STATEMENT = /^throw new Error\(question\)/;

const JS_START = /(?<![\w.$])(?:throw\s|process\.exit\s*\(|process\.exitCode\s*=|return\s|refuse\s*\(|fail\s*\()/g;
const PY_START = /(?<![\w.])(?:raise\s|sys\.exit\s*\(|return\s)/g;
const SH_START = /(?<![\w-])(?:exit\s+[1-9$]|return\s+[1-9])/g;

const NONZERO_RETURN = /^return\s+(?:[1-9]\d*\b|-[1-9]|\{[^}]*(?:Status\.Blocked|\bkind:\s*["']refused["']|\bstatus:\s*["'](?:blocked|refused)["']|\bok:\s*false\b))/;
const TERNARY_EXIT = /\?\s*0\s*:\s*[1-9]\d*\s*\)?\s*;?\s*$|\?\s*[1-9]\d*\s*:\s*0\b/;
const REFUSAL_RETURN = /^return\s+(?:refused|refusal)\b|^return\s+[^;]*\brefused\s*\(/;
const POLICY_WORDS = new RegExp([
  String.raw`\brefus(?:e|ed|al|als|ing)\b`, String.raw`\bREFUSED\b`, String.raw`\bblocked\b`,
  String.raw`\badmission\b`, String.raw`\bruling\b`, String.raw`\boverride\b`, String.raw`\bHELD\b`, String.raw`\bnot allowed\b`,
  String.raw`\bforbidden\b`, String.raw`\bover the cap\b`, String.raw`\bbudget is exhausted\b`, String.raw`\bbars heavy work\b`,
  String.raw`\brequires? (?:verified|a verified|the verified|machine|an? (?:approved|recorded|review))`,
  String.raw`\bmust (?:first|exactly match|record|cover|retain)\b`, String.raw`\bkind:\s*["']refused`,
].join("|"), "i");
const CHECKER_EXIT = /\b(?:problems|findings|gaps|missing|refused|open|blocking|refusals)\b(?:\.length)?\s*(?:===|>|!==)\s*0\s*\?|\b(?:gaps|refused)\s*===\s*0\s*\?|\b(?:problems|findings|missing)\.length\s*\?\s*[1-9]|\(problems\.length\)\s*(?:return|process\.exitCode)/;
const ERROR_WORDS = /^throw\s+[A-Za-z_$][\w$]*\s*;?$|^raise\s*$|^raise\s+[a-z_]\w*\s*$|^raise\s+\w+\s+from\b|\bfailed\b|\bcannot (?:parse|read|open|find|load|resolve|write)\b|\binvalid\b|\bmalformed\b|\bunparseable\b|\bnot (?:valid )?JSON\b|\bexited\b|\bENOENT\b|\btimed out\b|\bnot found\b|\bmissing\b|\bunsupported\b|\bunknown\b|\bunexpected\b|\bcorrupt\b|process\.exit\s*\(\s*(?:[a-z_$][\w$.]*\.(?:status|code|exitCode)|status|code|exitCode)\b/i;
const USAGE_LEAD = /^throw new Error\(\s*["'`](?:usage:|unknown command)/i;
const USAGE_WORDS = /\busage\b|\bunknown (?:option|command|action|subcommand|argument)\b|\bmissing required\b|--[a-z][\w-]*\b[^"'`]*\b(?:is required|requires|must|needs)\b|\b(?:requires|needs|need|expects?)\s+(?:a\s+|an\s+)?--[a-z]/i;

/** Every non-test, non-generated source file under plugins/vibe, repository-relative. */
export function sourceFiles(root = REPO_ROOT) {
  const files = [];
  const visit = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORY.has(entry.name) && !entry.name.startsWith(".")) visit(path.join(directory, entry.name));
        continue;
      }
      const relative = path.relative(root, path.join(directory, entry.name)).split(path.sep).join("/");
      if (SOURCE.test(entry.name) && !TEST_FILE.test(relative) && !VENDORED.test(entry.name)) files.push(relative);
    }
  };
  visit(path.join(root, "plugins/vibe"));
  return files.sort();
}

function startsFor(relative) {
  if (relative.endsWith(".py")) return PY_START;
  if (relative.endsWith(".sh")) return SH_START;
  return JS_START;
}

/** The statement that starts at `offset`: up to its terminator, extended while brackets or quotes are open (six lines at most). */
function statementAt(text, offset) {
  let depth = 0;
  let quote = null;
  let lines = 0;
  for (let index = offset; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      else if (char === "\n" && quote !== "`") quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) {
      if (depth === 0) return text.slice(offset, index);
      depth -= 1;
    } else if (char === ";" && depth === 0) return text.slice(offset, index + 1);
    if (char === "\n") {
      lines += 1;
      if ((depth === 0 && !quote) || lines >= 6) return text.slice(offset, index);
    }
  }
  return text.slice(offset);
}

const normalize = (statement) => statement.replace(/\s+/g, " ").trim();
const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);

/** Whether a statement is refusal-shaped at all: it stops, or it reports a refusal to its caller. */
function refusalShaped(statement, relative) {
  if (/^(?:throw|raise|refuse|fail)\b/.test(statement)) return true;
  if (/^(?:process\.exit|sys\.exit|exit)\b/.test(statement)) return !/^(?:process\.exit|sys\.exit)\s*\(\s*(?:0|None|)\s*\)|^exit\s+0\b/.test(statement);
  if (/^process\.exitCode/.test(statement)) return !/^process\.exitCode\s*=\s*0\s*;?$/.test(statement);
  if (relative.endsWith(".sh")) return /^return\s+[1-9]/.test(statement);
  if (relative.endsWith(".py")) return /^return\s+(?:[1-9]|False\b)/.test(statement) && POLICY_WORDS.test(statement);
  return NONZERO_RETURN.test(statement) || TERNARY_EXIT.test(statement) || REFUSAL_RETURN.test(statement);
}

/** Classify one refusal-shaped statement of `relative`. */
export function classify(relative, statement) {
  if (SAFETY_FILE.test(relative)) return RefusalClass.Safety;
  if (SECOND_PASS_FILE.test(relative) && SECOND_PASS_STATEMENT.test(statement)) return RefusalClass.SecondPass;
  if (USAGE_LEAD.test(statement)) return RefusalClass.Usage;
  if (POLICY_WORDS.test(statement)) return RefusalClass.Policy;
  if (CHECKER_EXIT.test(statement)) return RefusalClass.Policy;
  if (USAGE_WORDS.test(statement)) return RefusalClass.Usage;
  return RefusalClass.Error;
}

/** Every refusal-shaped statement in one file's text, classified, with a line-independent key. */
export function scanText(relative, text) {
  const sites = [];
  const seen = new Map();
  for (const match of text.matchAll(startsFor(relative))) {
    const before = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
    if (/^\s*(?:\/\/|\*|#)/.test(before)) continue;
    const statement = normalize(statementAt(text, match.index));
    if (!refusalShaped(statement, relative)) continue;
    const base = `${relative}:${digest(statement)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    sites.push({
      file: relative, line: text.slice(0, match.index).split("\n").length, statement,
      key: count === 1 ? base : `${base}#${count}`, class: classify(relative, statement),
    });
  }
  return sites;
}

/** Every refusal-shaped statement of plugins/vibe. */
export function scanTree(root = REPO_ROOT) {
  return sourceFiles(root).flatMap((relative) => scanText(relative, readFileSync(path.join(root, relative), "utf8")));
}

export function readBaseline(file = BASELINE_FILE) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Policy refusals the baseline does not list, and baseline entries no longer present. */
export function baselineProblems(sites, baseline) {
  const listed = new Map(baseline.entries.map((entry) => [entry.key, entry]));
  const policy = sites.filter((site) => site.class === RefusalClass.Policy);
  const found = new Set(policy.map((site) => site.key));
  return {
    unlisted: policy.filter((site) => !listed.has(site.key)),
    stale: baseline.entries.filter((entry) => !found.has(entry.key)),
  };
}

function main() {
  const sites = scanTree();
  if (process.argv[2] === "inventory") {
    for (const site of sites) process.stdout.write(`${site.file}:${site.line}\t${site.class}\t${site.key}\t${site.statement.slice(0, 240)}\n`);
    return 0;
  }
  const { unlisted, stale } = baselineProblems(sites, readBaseline());
  for (const site of unlisted) process.stdout.write(`UNLISTED ${site.file}:${site.line} ${site.key} ${site.statement.slice(0, 200)}\n`);
  for (const entry of stale) process.stdout.write(`STALE ${entry.key}\n`);
  return unlisted.length + stale.length === 0 ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main();
