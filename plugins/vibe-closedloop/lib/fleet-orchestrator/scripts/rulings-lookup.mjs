// Fleet launch admission evaluates the ruling sources in-process. Saved receipts
// and launch events are audit evidence; a later launch always consults the sources again.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { chatBinding, commandChat } from "./chat-binding.mjs";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { questionRulings, readNumberedRulingOption, readOperatorRuling } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { installedProviders } from "../../vibe/scripts/provider.mjs";

export const LOOKUP_ACTIONS = Object.freeze(["review", "worker", "retry", "claim"]);
export const DEFAULT_RECEIPT_MINUTES = 60;
export const RECEIPTS_DIR = "rulings-lookups";
const LAUNCHES = "launches.jsonl";
const RULING_LINE = /^\s*[-*]?\s*Ruling\b(?![^()]*\(\s*orchestrator\b)/i;
const MEMORY_TIMEOUT_MS = 20_000;
/** A ruling that limits review rounds: "one final review round per PR, no rerun per fix", "freeze ... restart final review". */
export const ROUND_LIMIT = /\b(?:one|single|1)\s+(?:final\s+)?review\s+rounds?\b|\breview\s+rounds?\b[^.;]*\b(?:only|at most|limit(?:ed)?|max(?:imum)?)\b|\bno\s+(?:review\s+)?reruns?\b|\bfreeze\b[^.]*\brestart\b[^.;]*\breview\b/i;
const EXTRA_ROUND = /^(?:(?:yes[, .]+)?(?:please\s+)?(?:run|start|allow|approve|do|go ahead with)\s+(?:an?\s+)?(?:another|extra|additional|second|further)\s+(?:final\s+)?review\b|(?:yes[, .]+)?(?:please\s+)?rerun\s+(?:the\s+)?(?:final\s+)?review\b)/i;
const ONE_REVIEW = /^(?:please\s+)?(?:run|start|allow|approve|do|go ahead with)\s+one\s+(?:(?:more|extra|additional|further)\s+)?(?:(?:final|adversarial)\s+)?review\b/i;
const EXPLICIT_REVIEW_TARGET = /#\d+\b|\b[A-Z][A-Z0-9]*-\d+\b|\b(?:for|on|of)\s+(?:the\s+)?(?:PR|pull request|ticket|writer|unit|helper)\b/i;

/** The program directory bound to this harness chat, even if its files are missing. */
export function boundProgramDir(env = process.env, chat = commandChat(env)) {
  const binding = chatBinding(chat, env);
  return binding ? path.join(binding.home, "programs", binding.program) : null;
}

function isFleetProgram({ dir, program }) {
  return Boolean(program) || ["rulings.md", "standing-rulings.md"].some((file) => existsSync(path.join(dir, file)));
}

function refusal(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The receipt window in minutes, from RULINGS_RECEIPT_MINUTES in config.env. */
export function receiptMinutes(config = {}) {
  const minutes = Number(config.RULINGS_RECEIPT_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_RECEIPT_MINUTES;
}

/** A program must have its rulings index. Standing rulings are optional. */
function rulingSources(dir, home) {
  const program = path.join(dir, "rulings.md");
  const standing = path.join(home ?? dir, "standing-rulings.md");
  return [program, standing].map((file) => {
    try {
      return { file, text: readFileSync(file, "utf8") };
    } catch (error) {
      if (file === standing && error.code === "ENOENT") return { file, text: null };
      const label = file === program ? "the program rulings.md" : "standing-rulings.md";
      throw refusal("RULINGS_SOURCE_UNAVAILABLE", `Cannot read ${label}. Restore it before running the lookup or launching work.`);
    }
  });
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesIn = (text, names) => names.some((name) => new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "i").test(text));

/**
 * Every ruling line that matches the query or names the target, with its 1-based source line.
 */
function matchingRulings(text, query, targets) {
  const found = [];
  text.split("\n").forEach((line, index) => {
    if (!RULING_LINE.test(line)) return;
    const byQuery = query && questionRulings(query, [line]).rulings.length > 0;
    // A target counts only in the decision, never in its source (a liaison named "operator" is in every source).
    const decision = line.replace(/^[^)]*\)\s*:\s*/, "");
    if (byQuery || namesIn(decision, targets)) found.push({ line: index + 1, text: line.trim() });
  });
  return found;
}

/** Search the provider's local repo memory and locate each selected entry's body in its source file. */
export function queryRepoMemory(query, { action, cwd } = {}) {
  const [provider] = installedProviders({ cwd });
  const recipe = provider?.contract.data?.memory?.rulingsQuery;
  if (!recipe?.command?.length) return { status: "unconfigured", matches: [] };
  const [binary, ...args] = recipe.command;
  const envFile = recipe.envFile ? path.join(homedir(), recipe.envFile) : null;
  const repo = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", timeout: MEMORY_TIMEOUT_MS });
  const gitDir = repo.status === 0 ? repo.stdout.trim() : "";
  const repoName = gitDir ? path.basename(path.dirname(gitDir)) : null;
  const run = spawnSync(binary, [...args,
    ...(repoName ? ["--repo", repoName] : []),
    ...(action ? ["--action", action] : []), ...(envFile && existsSync(envFile) ? ["--env-file", envFile] : []), "--query", query],
    { cwd, encoding: "utf8", timeout: MEMORY_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  if (run.error?.code === "ENOENT") return { status: "unavailable", matches: [] };
  if (run.error || run.status !== 0) return { status: "failed", matches: [] };
  try {
    const entries = capturedJson(run.stdout).selection.entries;
    const matches = entries.flatMap(({ body, sourcePath }) => {
      if (typeof body !== "string" || !body.trim() || typeof sourcePath !== "string" || !sourcePath) {
        throw new Error("memory entry is missing its body or source");
      }
      const source = readFileSync(sourcePath, "utf8").replaceAll("\r\n", "\n");
      const text = body.trim();
      const offset = source.lastIndexOf(text);
      if (offset < 0) throw new Error("memory source changed during the lookup");
      return [{ source: sourcePath, line: source.slice(0, offset).split("\n").length, text }];
    });
    return { status: "ok", matches };
  } catch {
    return { status: "failed", matches: [] };
  }
}

/** Read the current program, standing and provider sources in one lookup. */
function collectRulings({ dir, home }, { action, target, query, cwd, targets = [target] }) {
  const rulings = [];
  const sources = [];
  for (const { file, text } of rulingSources(dir, home)) {
    sources.push({ file, status: text === null ? "missing" : "read" });
    if (text === null) continue;
    const matches = matchingRulings(text, query, action === "claim" ? [] : targets);
    // A review always evaluates local round limits, even when its query used unrelated words.
    if (action === "review") {
      text.split("\n").forEach((line, index) => {
        if (RULING_LINE.test(line) && ROUND_LIMIT.test(line) && !matches.some((match) => match.line === index + 1)) {
          matches.push({ line: index + 1, text: line.trim() });
        }
      });
    }
    for (const match of matches.sort((a, b) => a.line - b.line)) rulings.push({ source: file, ...match });
  }
  const memoryQuery = action === "review" ? `review round limits ${query}` : query;
  const memory = { ...queryRepoMemory(memoryQuery, { cwd: cwd && existsSync(cwd) ? cwd : undefined, action }), query: memoryQuery };
  if (!["ok", "unconfigured"].includes(memory.status)) {
    const reason = memory.status === "unavailable" ? "the configured command is not installed" : "the configured search did not return usable results";
    throw refusal("RULINGS_MEMORY_UNAVAILABLE", `Repo memory lookup failed: ${reason}. Restore it and retry.`);
  }
  return { version: 1, action, target, query, createdAt: new Date().toISOString(), sources, rulings, memory };
}

function saveReceipt(dir, receipt) {
  const stamp = receipt.createdAt.replace(/[-:]/g, "");
  const target = receipt.target.replace(/[^A-Za-z0-9._-]/g, "_");
  const file = path.join(dir, RECEIPTS_DIR, `${stamp}-${receipt.action}-${target}-${randomUUID().slice(0, 8)}.json`);
  writeAtomic(file, receipt, { exclusive: true });
  return { ...receipt, path: file };
}

/** A standalone lookup records what it found for the orchestrator to read. */
export function lookupRulings({ orchDir, action, target, query, cwd }) {
  if (!LOOKUP_ACTIONS.includes(action)) throw new Error(`--action must be one of ${LOOKUP_ACTIONS.join(", ")}`);
  if (!target?.trim() || !/^[A-Za-z0-9][A-Za-z0-9._#/-]{0,119}$/.test(target)) throw new Error("--target names one ticket or writer (letters, digits, . _ # /)");
  if (!query?.trim()) throw new Error("--query needs the words of the decision you are about to act on");
  const program = resolveWorkDir(orchDir);
  return saveReceipt(program.dir, collectRulings(program, { action, target, query, cwd }));
}

/** The lines a lookup prints: each ruling verbatim with its source line, memory matches, then the receipt. */
export function lookupLines(receipt) {
  const lines = receipt.rulings.map((ruling) => `RULING ${ruling.source}:${ruling.line} ${ruling.text}`);
  if (!receipt.rulings.length) lines.push("RULINGS none matched in the program and standing rulings");
  if (receipt.memory.status === "ok") lines.push(...receipt.memory.matches.map(({ source, line, text }) => `MEMORY ${source}:${line} ${text}`));
  else lines.push("MEMORY unconfigured: no provider memory query is installed");
  lines.push(`receipt ${receipt.path}`);
  return lines;
}

/** Every receipt of the program, oldest first; unreadable files are skipped. */
export function readReceipts(dir) {
  const folder = path.join(dir, RECEIPTS_DIR);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap((name) => {
    try {
      const receipt = JSON.parse(readFileSync(path.join(folder, name), "utf8"));
      return receipt?.version === 1 && LOOKUP_ACTIONS.includes(receipt.action) && typeof receipt.target === "string"
        && Array.isArray(receipt.rulings) && Number.isFinite(Date.parse(receipt.createdAt))
        ? [{ ...receipt, path: path.join(folder, name) }] : [];
    } catch { return []; }
  }).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function readLaunches(dir) {
  const file = path.join(dir, RECEIPTS_DIR, LAUNCHES);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
}

const lower = (values) => values.filter((value) => typeof value === "string" && value).map((value) => value.toLowerCase());

/** Accepted reviews in the helper ledger for any of `names` (helper, owner, ticket or worktree). */
export function completedReviews(dir, names) {
  const wanted = new Set(lower(names));
  let ledger = {};
  try { ledger = JSON.parse(readFileSync(path.join(dir, "helpers.json"), "utf8")); } catch { return []; }
  return Object.entries(ledger).filter(([key, helper]) => !/^[#_]/.test(key) && helper && typeof helper === "object"
    && helper.kind === "reviewer" && helper.acceptedAt && !helper.abandonedAt
    && lower([key, helper.owner, helper.ticket, helper.worktree && path.basename(helper.worktree)]).some((name) => wanted.has(name)))
    .map(([key]) => key);
}

/** A numbered approval can inherit the question's target when the selected option gives none of its own. */
function approvesExtraReview(ruling, names) {
  if (!ruling?.source?.trim()) return false;
  if (EXTRA_ROUND.test(ruling.quote) && namesIn(ruling.quote, names)) return true;
  const choice = ruling.question && readNumberedRulingOption(ruling.question, ruling.quote.trim(), { allowUnpunctuated: true });
  if (!choice || !(EXTRA_ROUND.test(choice.selected) || ONE_REVIEW.test(choice.selected))) return false;
  return namesIn(choice.selected, names) || (!EXPLICIT_REVIEW_TARGET.test(choice.selected) && namesIn(choice.prompt, names));
}

/** Review limits can come from any source. Only the current program can authorize an exception. */
function roundLimitProblem(dir, receipt, names) {
  const done = completedReviews(dir, names);
  if (!done.length) return null;
  const limits = [...receipt.rulings, ...receipt.memory.matches].filter(({ text }) => ROUND_LIMIT.test(text));
  if (!limits.length) return null;
  const programFile = path.join(dir, "rulings.md");
  const exception = receipt.rulings.some(({ source, text }) => {
    if (source !== programFile) return false;
    const { ruling } = readOperatorRuling(text);
    return approvesExtraReview(ruling, names);
  });
  if (exception) return null;
  const citations = limits.map(({ source, line }) => `${path.basename(source)}:${line}`).join(", ");
  return `RULINGS-ROUND-LIMIT ${receipt.target}: review ${done.join(", ")} is already accepted. ${citations} limits review rounds. `
    + "Record a sourced operator quote naming this target before starting an extra round.";
}

/** Look up the launch's own action and targets using the launcher clock, then record the admission. */
export function requireLaunchRulings({ orchDir, action, names, launch = "launch", cwd }) {
  const program = resolveWorkDir(orchDir);
  if (!isFleetProgram(program)) return null;
  if (!["worker", "retry", "review"].includes(action)) throw new Error("A launch needs a worker, retry or review lookup.");
  const targets = names.filter((name) => typeof name === "string" && name.trim());
  const [target] = targets;
  if (!target) throw new Error("A launch needs a named target for its rulings lookup.");
  const query = [action, launch, ...targets].join(" ");
  const current = collectRulings(program, { action, target, query, cwd, targets });
  if (action === "review") {
    const problem = roundLimitProblem(program.dir, current, lower(targets));
    if (problem) throw refusal("RULINGS_ROUND_LIMIT", problem);
  }
  const receipt = saveReceipt(program.dir, current);
  const event = { version: 2, at: receipt.createdAt, launch, action, names: targets, receipt: path.basename(receipt.path) };
  appendFileSync(path.join(program.dir, RECEIPTS_DIR, LAUNCHES), `${JSON.stringify(event)}\n`, { mode: 0o600 });
  return receipt;
}

/** Verify the evidence for one recorded launch. Older logged admissions retain their original receipt window. */
function auditedEvent(event, receipts, window) {
  if (typeof event?.receipt !== "string" || !Array.isArray(event.names)) return false;
  const at = Date.parse(event.at);
  const receipt = receipts.get(path.basename(event.receipt));
  if (!receipt || !Number.isFinite(at) || !lower(event.names).includes(receipt.target.toLowerCase())) return false;
  if (event.version === 2) {
    return event.action === receipt.action && event.at === receipt.createdAt && event.names[0] === receipt.target;
  }
  const created = Date.parse(receipt.createdAt);
  return Array.isArray(event.actions) && event.actions.includes(receipt.action) && created >= at - window && created <= at + 60_000;
}

/** Audit recorded starts and retries regardless of whether a writer or helper has since stopped. */
export function uncheckedLaunches(orchDir, { board = {}, helpers = {} } = {}) {
  const program = resolveWorkDir(orchDir);
  if (!isFleetProgram(program)) return [];
  const { dir } = program;
  const tracksWriterLaunches = existsSync(path.join(dir, "rulings.md")) || existsSync(path.join(dir, RECEIPTS_DIR));
  const window = receiptMinutes(readConfig(program)) * 60_000;
  const receipts = new Map(readReceipts(dir).map((receipt) => [path.basename(receipt.path), receipt]));
  const events = readLaunches(dir).filter((event) => Array.isArray(event?.names) && typeof event.names[0] === "string");
  const verified = [];
  const lines = [];
  for (const event of events) {
    if (auditedEvent(event, receipts, window)) verified.push(event);
    else lines.push(`RULINGS-UNCHECKED launch ${event.names[0]}: missing lookup evidence for ${event.action ?? event.actions?.[0] ?? "recorded action"} at ${event.at}`);
  }
  const checked = (name, action, startedAt) => {
    const at = Date.parse(startedAt);
    return verified.some((event) => {
      const launched = Date.parse(event.at);
      return lower([event.names[0]]).includes(name.toLowerCase()) && (event.action ?? event.actions?.[0]) === action
        && launched >= at - window && launched <= at + window;
    });
  };
  for (const [name, row] of Object.entries(board.writers ?? {})) {
    // Board registration sets startedAt before a writer launches. Older rows
    // without a launch event need a reported work state or a terminal marker.
    const recordedWork = row?.status || row?.head || row?.ready || row?.retiredAt || row?.doneAt;
    if (tracksWriterLaunches && recordedWork && row.startedAt && !checked(name, "worker", row.startedAt)) {
      lines.push(`RULINGS-UNCHECKED writer ${name}: launched with no recorded lookup`);
    }
  }
  for (const [name, helper] of Object.entries(helpers)) {
    if (/^[#_]/.test(name) || !helper?.startedAt) continue;
    const action = ["reviewer", "verifier", "critic"].includes(helper.kind) ? "review" : "worker";
    if (!checked(name, action, helper.startedAt)) {
      lines.push(`RULINGS-UNCHECKED helper ${name}: started with no recorded lookup`);
    }
  }
  return lines;
}
