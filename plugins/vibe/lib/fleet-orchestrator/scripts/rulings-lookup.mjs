// Recorded rulings are consulted before the fleet acts on them. An orchestrator once put unit lanes on the daily
// laptop against a standing machine ruling, once ruled on a parser edge case without the ticket's criteria, and
// once launched another final review round and told the operator "there is no limit" against a recorded "one
// final review round per PR" ruling (2026-11-12). Each time the ruling was on file and nobody read it.
//
// `lookupRulings` searches the program's rulings.md, the fleet home's standing-rulings.md and repo memory
// (via the installed provider), returns every matching ruling verbatim with its
// source line, and writes a dated receipt under <program>/rulings-lookups/ naming the action, target, query
// and what it found. `requireRulingsReceipt` is the launch gate: codex-reviewer.mjs run, fleet.sh session turn
// (a new writer) and fresh or reload --retry (a retried turn), claude-worker.mjs and helpers.mjs start refuse
// without a receipt for the same action and target from the last RULINGS_RECEIPT_MINUTES (config.env,
// default 60). A review of a target that already has an accepted review is refused while any ruling limits
// review rounds, unless the receipt cites an operator ruling that names the target and allows another round.
// `claimProblem` backs the SendMessage hook: a message to the operator's liaison that states a rule or limit
// needs a `claim` receipt from the last 15 minutes. `uncheckedLaunches` lists recorded launches (board writers,
// helpers) with no matching receipt for board.mjs status and worker-check.mjs (RULINGS-UNCHECKED).
//
// The gate applies to a work dir that keeps a program rulings.md, which fleet-home.mjs start always creates.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { chatBinding, commandChat } from "./chat-binding.mjs";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { readOperatorRuling } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { installedProviders } from "../../vibe/scripts/provider.mjs";

export const LOOKUP_ACTIONS = Object.freeze(["review", "worker", "retry", "claim"]);
export const DEFAULT_RECEIPT_MINUTES = 60;
export const CLAIM_MINUTES = 15;
export const RECEIPTS_DIR = "rulings-lookups";
const LAUNCHES = "launches.jsonl";
const LOOKUP_SCRIPT = fileURLToPath(new URL("../../../skills/handoff/scripts/rulings-check.mjs", import.meta.url));
const RULING_LINE = /^\s*[-*]?\s*Ruling\b(?![^()]*\(\s*orchestrator\b)/i;
const MEMORY_TIMEOUT_MS = 20_000;
/** A ruling that limits review rounds: "one final review round per PR, no rerun per fix", "freeze ... restart final review". */
export const ROUND_LIMIT = /\b(?:one|single|1)\s+(?:final\s+)?review\s+rounds?\b|\breview\s+rounds?\b[^.;]*\b(?:only|at most|limit(?:ed)?|max(?:imum)?)\b|\bno\s+(?:review\s+)?reruns?\b|\bfreeze\b[^.]*\brestart\b[^.;]*\breview\b/i;
const EXTRA_ROUND = /^(?:(?:yes[, .]+)?(?:please\s+)?(?:run|start|allow|approve|do|go ahead with)\s+(?:an?\s+)?(?:another|extra|additional|second|further)\s+(?:final\s+)?review\b|(?:yes[, .]+)?(?:please\s+)?rerun\s+(?:the\s+)?(?:final\s+)?review\b)/i;
/** Chat wording that states a rule, limit or process, which needs a recent claim lookup. */
export const RULE_STATEMENT = /\bvibe\s+allows\b|\bno\s+limit\b|\bthe\s+rule\s+is\b|\bis\s+(?:not\s+)?allowed\b|\bnot\s+allowed\b/i;

/** The program dir, fleet home and config of `orchDir`. */
function workDir(orchDir) {
  const resolved = resolveWorkDir(orchDir);
  let config = {};
  try { config = readConfig(resolved); } catch { /* An unreadable config keeps the defaults. */ }
  return { dir: resolved.dir, home: resolved.home, config };
}

/** The program dir the current harness chat is bound to (fleet-home.mjs start), or null outside a fleet program. */
export function boundProgramDir(env = process.env, chat = commandChat(env)) {
  const binding = chatBinding(chat, env);
  const dir = binding && path.join(binding.home, "programs", binding.program);
  return dir && existsSync(dir) ? dir : null;
}

/** Whether the rulings gate applies to this program: it keeps a program rulings.md. */
export function gateApplies(dir) {
  return existsSync(path.join(dir, "rulings.md"));
}

/** The receipt window in minutes, from RULINGS_RECEIPT_MINUTES in config.env. */
export function receiptMinutes(config = {}) {
  const minutes = Number(config.RULINGS_RECEIPT_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_RECEIPT_MINUTES;
}

/** The rulings sources a lookup reads: the program's rulings.md and the home's standing-rulings.md. */
export function rulingSources(dir, home) {
  const files = [path.join(dir, "rulings.md"), path.join(home ?? dir, "standing-rulings.md")];
  return [...new Set(files)].map((file) => ({ file, text: existsSync(file) ? readFileSync(file, "utf8") : null }));
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesIn = (text, names) => names.some((name) => new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "i").test(text));

/**
 * Every ruling line of `text` that matches `query` or names `target`, with its 1-based line. `match` is
 * rulings-check.mjs's questionRulings, passed in because that checker loads this module for --lookup.
 */
export function matchingRulings(text, query, target, match) {
  const found = [];
  text.split("\n").forEach((line, index) => {
    if (!RULING_LINE.test(line)) return;
    const byQuery = query && match(query, [line]).rulings.length > 0;
    // A target counts only in the decision, never in its source (a liaison named "operator" is in every source).
    const decision = line.replace(/^[^)]*\)\s*:\s*/, "");
    if (byQuery || (target && namesIn(decision, [target]))) found.push({ line: index + 1, text: line.trim() });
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
      if (!body || !sourcePath) return [];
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

/** Run a lookup and write its dated receipt. Returns the receipt with its `path`. */
export function lookupRulings({ orchDir, action, target, query, match, now = Date.now(), memory = queryRepoMemory, cwd }) {
  if (!LOOKUP_ACTIONS.includes(action)) throw new Error(`--action must be one of ${LOOKUP_ACTIONS.join(", ")}`);
  if (!target?.trim() || !/^[A-Za-z0-9][A-Za-z0-9._#/-]{0,119}$/.test(target)) throw new Error("--target names one ticket or writer (letters, digits, . _ - # /)");
  if (!query?.trim()) throw new Error("--query needs the words of the decision you are about to act on");
  const { dir, home } = workDir(orchDir);
  const rulings = [];
  const sources = [];
  for (const source of rulingSources(dir, home)) {
    sources.push({ file: source.file, status: source.text === null ? "missing" : "read" });
    if (source.text === null) continue;
    const matches = matchingRulings(source.text, query, action === "claim" ? "" : target, match);
    // A review is always checked against round limits, whatever words the lookup used.
    if (action === "review") {
      for (const extra of matchingRulings(source.text, "review round", "", match)) if (!matches.some((m) => m.line === extra.line)) matches.push(extra);
      source.text.split("\n").forEach((line, index) => {
        if (RULING_LINE.test(line) && ROUND_LIMIT.test(line) && !matches.some((m) => m.line === index + 1)) matches.push({ line: index + 1, text: line.trim() });
      });
    }
    for (const match of matches.sort((a, b) => a.line - b.line)) rulings.push({ source: source.file, ...match });
  }
  const repoMemory = memory(query, { cwd, action });
  const createdAt = new Date(now).toISOString();
  const receipt = { version: 1, action, target, query, createdAt, sources, rulings, memory: repoMemory };
  const stamp = createdAt.replace(/[-:]/g, "");
  const file = path.join(dir, RECEIPTS_DIR, `${stamp}-${action}-${target.replace(/[^A-Za-z0-9._-]/g, "_")}-${randomUUID().slice(0, 8)}.json`);
  writeAtomic(file, receipt, { exclusive: true });
  return { ...receipt, path: file };
}

/** The lines a lookup prints: each ruling verbatim with its source line, memory matches, then the receipt. */
export function lookupLines(receipt) {
  const lines = receipt.rulings.map((ruling) => `RULING ${ruling.source}:${ruling.line} ${ruling.text}`);
  if (!receipt.rulings.length) lines.push("RULINGS none matched in the program and standing rulings");
  if (receipt.memory.status === "ok") lines.push(...receipt.memory.matches.map(({ source, line, text }) => `MEMORY ${source}:${line} ${text}`));
  else {
    const reason = { unconfigured: "no provider memory query is installed", unavailable: "the provider memory command is not installed" };
    lines.push(`MEMORY ${receipt.memory.status}: ${reason[receipt.memory.status] ?? "the repo memory query failed"}`);
  }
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

/** The newest receipt for one of `actions` naming one of `names`, made in [from, to]; an admitted launch that named them counts. */
function matchingReceipt(dir, actions, names, from, to) {
  const wanted = new Set(lower(names));
  const inWindow = (receipt) => { const at = Date.parse(receipt.createdAt); return at >= from && at <= to; };
  const receipts = readReceipts(dir).filter((receipt) => actions.includes(receipt.action) && inWindow(receipt));
  const direct = receipts.filter((receipt) => wanted.has(receipt.target.toLowerCase()));
  if (direct.length) return direct.at(-1);
  const viaLaunch = new Set(readLaunches(dir).filter((launch) => lower(launch.names ?? []).some((name) => wanted.has(name))).map((launch) => launch.receipt));
  return receipts.filter((receipt) => viaLaunch.has(receipt.path)).at(-1) ?? null;
}

/** The command a refusal names. */
export function lookupCommand(dir, action, target) {
  return `node ${LOOKUP_SCRIPT} --lookup --orch-dir ${dir} --action ${action} --target ${target} --query "<the words of the decision>"`;
}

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

/** Why a review of `names` must not start: a round-limiting ruling while a review is already accepted, without an operator exception. */
export function roundLimitProblem(dir, receipt, names) {
  const done = completedReviews(dir, names);
  if (!done.length) return null;
  const limits = receipt.rulings.filter((ruling) => ROUND_LIMIT.test(ruling.text));
  if (!limits.length) return null;
  const exception = receipt.rulings.some(({ text }) => {
    const { ruling } = readOperatorRuling(text);
    return ruling && EXTRA_ROUND.test(ruling.quote) && namesIn(ruling.quote, names);
  });
  if (exception) return null;
  return `RULINGS-ROUND-LIMIT ${receipt.target}: review ${done.join(", ")} is already accepted and ${limits.map((ruling) => `${path.basename(ruling.source)}:${ruling.line}`).join(", ")} limits review rounds `
    + `("${limits[0].text}"). Only an operator ruling naming ${receipt.target} that allows another review round lifts it; record that ruling, then run the lookup again.`;
}

/**
 * The launch gate. Returns null when the gate does not apply, else the matching receipt; throws a refusal that names
 * the lookup command. `actions` lists the receipt actions that cover this launch, the first being the one to look up.
 */
export function requireRulingsReceipt({ orchDir, actions, names, now = Date.now(), launch = "launch" }) {
  const { dir, config } = workDir(orchDir);
  if (!gateApplies(dir)) return null;
  const minutes = receiptMinutes(config);
  const targets = lower(names);
  const receipt = matchingReceipt(dir, actions, targets, now - minutes * 60_000, now + 60_000);
  if (!receipt) {
    const error = new Error(`RULINGS-UNCHECKED ${launch} ${names.filter(Boolean)[0] ?? ""}: no rulings lookup for ${actions.join(" or ")} of ${names.filter(Boolean).join(" or ")} in the last ${minutes} minutes. `
      + `Run ${lookupCommand(dir, actions[0], names.filter(Boolean)[0] ?? "<ticket or writer>")}, read every ruling it prints, then launch again.`);
    error.code = "RULINGS_UNCHECKED";
    throw error;
  }
  if (actions.includes("review")) {
    const problem = roundLimitProblem(dir, receipt, targets);
    if (problem) throw Object.assign(new Error(problem), { code: "RULINGS_ROUND_LIMIT" });
  }
  const file = path.join(dir, RECEIPTS_DIR, LAUNCHES);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify({ at: new Date(now).toISOString(), launch, actions, names: names.filter(Boolean), receipt: receipt.path })}\n`);
  return receipt;
}

/** Why a SendMessage to the operator's liaison needs a claim lookup first, or null. */
export function claimProblem({ orchDir, recipient, message, now = Date.now() }) {
  if (typeof message !== "string" || !RULE_STATEMENT.test(message)) return null;
  const { dir, config } = workDir(orchDir);
  if (!gateApplies(dir)) return null;
  const liaison = String(config.OPERATOR_LIAISON ?? "").split(/[\s,]+/).filter(Boolean);
  const isLiaison = liaison.length ? liaison.some((name) => name.toLowerCase() === String(recipient ?? "").toLowerCase()) : /liaison|operator/i.test(String(recipient ?? ""));
  if (!isLiaison) return null;
  const recent = readReceipts(dir).some((receipt) => receipt.action === "claim" && now - Date.parse(receipt.createdAt) <= CLAIM_MINUTES * 60_000
    && Date.parse(receipt.createdAt) <= now + 60_000);
  if (recent) return null;
  const statement = RULE_STATEMENT.exec(message)[0];
  return `RULINGS-UNCHECKED claim: this message states a rule or limit ("${statement}") with no rulings lookup in the last ${CLAIM_MINUTES} minutes. `
    + `Run ${lookupCommand(dir, "claim", recipient || "operator")}, quote the ruling it prints (or say none is recorded), then send it.`;
}

/** RULINGS-UNCHECKED lines for each live board writer and helper whose launch has no matching receipt. */
export function uncheckedLaunches(orchDir, { board = {}, helpers = {}, now = Date.now() } = {}) {
  const { dir, config } = workDir(orchDir);
  if (!gateApplies(dir)) return [];
  const window = receiptMinutes(config) * 60_000;
  const checked = (actions, names, startedAt) => {
    const at = Date.parse(startedAt ?? "");
    return Number.isFinite(at) ? matchingReceipt(dir, actions, names, at - window, at + 60_000) : matchingReceipt(dir, actions, names, 0, now + 60_000);
  };
  const lines = [];
  for (const [name, row] of Object.entries(board.writers ?? {})) {
    if (!row || row.retiredAt || /^DONE\b/i.test(String(row.status ?? ""))) continue;
    const tickets = Array.isArray(row.tickets) ? row.tickets : String(row.tickets ?? "").split(",");
    if (!checked(["worker", "retry"], [name, ...tickets.map((ticket) => ticket.trim())], row.startedAt)) {
      lines.push(`RULINGS-UNCHECKED writer ${name}: launched with no rulings lookup; run ${lookupCommand(dir, "worker", name)} and apply what it prints`);
    }
  }
  for (const [name, helper] of Object.entries(helpers)) {
    if (/^[#_]/.test(name) || !helper || typeof helper !== "object" || helper.stoppedAt || !helper.startedAt) continue;
    const action = ["reviewer", "verifier", "critic"].includes(helper.kind) ? "review" : "worker";
    if (!checked([action], [name, helper.owner, helper.ticket, helper.worktree && path.basename(helper.worktree)], helper.startedAt)) {
      lines.push(`RULINGS-UNCHECKED helper ${name}: started with no rulings lookup; run ${lookupCommand(dir, action, name)} and apply what it prints`);
    }
  }
  return lines;
}
