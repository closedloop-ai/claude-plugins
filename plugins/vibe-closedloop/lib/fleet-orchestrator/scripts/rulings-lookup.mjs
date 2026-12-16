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
import { rulingDecisionMatcher } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { parseRulingRecords, rulingSpeakers, selectUnreadRulings, unclassifiedRulingLine } from "./ruling-records.mjs";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { installedProviders } from "../../vibe/scripts/provider.mjs";
import { deferredPolicyAdvisory } from "../../vibe/scripts/policy-advisory-deferred.mjs";
import { recordedOperatorName } from "../../vibe/scripts/session-record.mjs";

import { programRunMatches } from "./run-ledger.mjs";

export const LOOKUP_ACTIONS = Object.freeze(["review", "worker", "retry", "claim"]);
export const DEFAULT_RECEIPT_MINUTES = 60;
export const RECEIPTS_DIR = "rulings-lookups";
const LAUNCHES = "launches.jsonl";
const MEMORY_TIMEOUT_MS = 20_000;
/** The program directory bound to this harness chat, even if its files are missing. */
export function boundProgramDir(env = process.env, chat = commandChat(env)) {
  const binding = chatBinding(chat, env);
  return binding ? path.join(binding.home, "programs", binding.program) : null;
}

function isFleetProgram({ dir, program }) {
  return Boolean(program) || ["rulings.md", "standing-rulings.md"].some((file) => existsSync(path.join(dir, file)));
}

/** The receipt window in minutes, from RULINGS_RECEIPT_MINUTES in config.env. */
export function receiptMinutes(config = {}) {
  const minutes = Number(config.RULINGS_RECEIPT_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_RECEIPT_MINUTES;
}

/**
 * The program rulings index and the optional standing rulings. Operator ruling (2026-12-11): vibe never blocks work,
 * so an unreadable index is recorded as an advisory in the program directory and the lookup continues without it.
 */
export function rulingSources(dir, home) {
  const program = path.join(dir, "rulings.md");
  const standing = path.join(home ?? dir, "standing-rulings.md");
  return [program, standing].map((file) => {
    try {
      return { file, text: readFileSync(file, "utf8") };
    } catch (error) {
      if (file === standing && error.code === "ENOENT") return { file, text: null };
      const label = file === program ? "the program rulings.md" : "standing-rulings.md";
      deferredPolicyAdvisory({ code: "RULINGS_SOURCE_UNAVAILABLE", directory: dir, found: `Cannot read ${label} (${error.code ?? "read failed"}); the lookup continues without it`,
        suggest: `restore ${label} so later lookups see its rulings` });
      return { file, text: null, unavailable: true };
    }
  });
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Match a whole target name or ticket key within an entry. */
export const rulingNamesTarget = (text, names) => names.some((name) => new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "i").test(text));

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
  const unclassified = [];
  const sources = [];
  const warnings = [];
  const matchesQuery = rulingDecisionMatcher(query);
  const files = rulingSources(dir, home);
  const speakers = rulingSpeakers(files.map(({ text }) => text), recordedOperatorName(cwd ?? process.cwd()));
  for (const { file, text, unavailable } of files) {
    sources.push({ file, status: unavailable ? "unavailable" : text === null ? "missing" : "read" });
    if (text === null) continue;
    const { records, unread } = parseRulingRecords(text, { speakers });
    const candidates = selectUnreadRulings(file, unread, (entry) => matchesQuery(entry) || rulingNamesTarget(entry, targets));
    unclassified.push(...candidates.matches);
    if (candidates.warning) warnings.push(candidates.warning);
    for (const record of records) {
      if (matchesQuery(record.decision) || (action !== "claim" && rulingNamesTarget(record.decision, targets))) {
        rulings.push({ source: file, line: record.line, text: record.text });
      }
    }
  }
  const memory = { ...queryRepoMemory(query, { cwd: cwd && existsSync(cwd) ? cwd : undefined, action }), query };
  if (!["ok", "unconfigured"].includes(memory.status)) {
    const reason = memory.status === "unavailable" ? "the configured command is not installed" : "the configured search did not return usable results";
    deferredPolicyAdvisory({ code: "RULINGS_MEMORY_UNAVAILABLE", directory: dir, found: `Repo memory lookup failed: ${reason}; the lookup continues with the rulings files only`,
      suggest: "restore the repo memory command and run the lookup again before relying on memory" });
  }
  return { version: 1, action, target, query, createdAt: new Date().toISOString(), sources, rulings, unclassified, memory, warnings };
}

/** Store both launch and standalone lookups in the program's private receipt directory. */
export function saveReceipt(dir, receipt) {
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
  return saveReceipt(program.dir, { ...collectRulings(program, { action, target, query, cwd }),
    programMatches: programRunMatches(program.dir, query) });
}

/** Print cited rulings and unclassified matches, diagnostics, memory matches, and the receipt. */
export function lookupLines(receipt) {
  const lines = receipt.rulings.map((ruling) => `RULING ${ruling.source}:${ruling.line} ${ruling.text}`);
  const unclassified = receipt.unclassified ?? [];
  lines.push(...unclassified.map(unclassifiedRulingLine));
  const warnings = receipt.warnings ?? [];
  lines.push(...warnings.map(warning => `RULINGS WARNING ${warning}`));
  if (!receipt.rulings.length) {
    const incomplete = unclassified.length || warnings.length || receipt.sources.some(({ status }) => status === "unavailable");
    lines.push(incomplete ? "RULINGS incomplete lookup: no classified rulings matched"
      : "RULINGS none matched in the program and standing rulings");
  }
  if (receipt.memory.status === "ok") lines.push(...receipt.memory.matches.map(({ source, line, text }) => `MEMORY ${source}:${line} ${text}`));
  else if (receipt.memory.status === "unconfigured") lines.push("MEMORY unconfigured: no provider memory query is installed");
  else lines.push(`MEMORY ${receipt.memory.status}: the repo memory lookup returned nothing usable; see the RULINGS_MEMORY_UNAVAILABLE warning`);
  for (const { source, line, text } of receipt.programMatches ?? []) lines.push(`RUN ${source}:${line} ${text}`);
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
  for (const found of current.warnings) {
    deferredPolicyAdvisory({ code: "RULINGS_UNREAD_ENTRIES", directory: program.dir, found,
      suggest: "read those source lines before relying on the lookup" });
  }
  const receipt = saveReceipt(program.dir, current);
  const event = { version: 2, at: receipt.createdAt, launch, action, names: targets, receipt: path.basename(receipt.path) };
  appendFileSync(path.join(program.dir, RECEIPTS_DIR, LAUNCHES), `${JSON.stringify(event)}\n`, { mode: 0o600 });
  for (const candidate of receipt.unclassified) process.stderr.write(unclassifiedRulingLine(candidate) + "\n");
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
