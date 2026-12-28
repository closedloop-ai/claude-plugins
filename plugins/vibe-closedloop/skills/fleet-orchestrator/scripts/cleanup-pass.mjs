// The worktree and Docker cleanup the recurring worker-check loop runs on every configured host (operator
// ruling 2026-12-02: "we need something in vibe that pushes the orchestrator to handle this cleanup automatically so
// a user doesn't have to remind you"). Each pass runs `fleet.sh <orchDir> <host> cleanup`, the bounded owned sweep, on
// this host and, when REMOTE_HOST is set, on the second one, and writes what it removed and kept, each with its reason,
// to events/worktree-cleanup.md, after one count per reason. watch.sh wakes the orchestrator on any change of that file,
// so it is rewritten only for a removal, a newly kept worktree, a changed lasting reason or a failed host. A temporary
// reason (not reached in this pass, a failed lookup, in use right now) never replaces the last known one, and a
// worktree no pass has reached yet is left out. A failed host never fails the worker check.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { readConfig, resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");

export const CLEANUP_EVENT = path.join("events", "worktree-cleanup.md");
const STATE = "cleanup-pass.json";
const LOCAL_TIMEOUT_MS = 120_000;
// Remote cleanup gets 40, 50 and 75 seconds per step plus two 8-second shipments and shutdown time.
const REMOTE_TIMEOUT_MS = 205_000;
// A line some passes leave out (a sweep visits a bounded part of the board) stays this many passes, about a day.
const MISSED_PASSES = 96;
const REMEMBERED_REMOVALS = 500;

// Reasons that name a branch, a pull request or a file, grouped for the counts. `person` marks the ones the cleanup never resolves.
const REASONS = [
  [/^(?:no PR for branch |detached head whose creation record names no PR)/, "no pull request", { person: true }],
  [/^detached head with no creation record/, "no creation record", { person: true }],
  [/^PR .*is open$|^PR remains open$/, "pull request still open"],
  [/^\d+ PRs for branch |^multiple PRs for branch /, "several pull requests for the branch"],
  [/PR from another repository$/, "pull request from another repository"],
  [/^worktree has unknown ignored data/, "ignored data the cleanup does not know"],
  [/^worktree has dirty or untracked files/, "uncommitted or untracked files"],
  [/^session, process or lock remains active/, "in use"],
  [/^locked$/, "locked"],
  [/^(?:Git worktree branch, head|remote branch |live PR identity|worktree (?:head|branch|identity) |PR (?:head or branch|changed before) |branch .* does not identify )/,
    "commits or branch differ from the pull request"],
  [/^(?:Command failed: |the primary host|gh returned |process cwd inventory |cleanup deadline )/, "a lookup failed"],
];
const OTHER_REASON = "another reason, named below";
const FLEET_SCRIPT = fileURLToPath(new URL("./fleet.sh", import.meta.url));

/** Runs `fleet.sh <orchDir> <host> cleanup` and returns `{ status, stdout, stderr }`. */
export function fleetCleanup(orchDir, host) {
  const result = spawnSync("bash", [FLEET_SCRIPT, orchDir, host, "cleanup"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: host === "remote" ? REMOTE_TIMEOUT_MS : LOCAL_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") };
}

/** One cleanup pass over every configured host of `orchDir`. Returns `{ removed, kept }`, each a list of lines. */
export function runCleanupPass(orchDir, { run = fleetCleanup } = {}) {
  const removed = [];
  const kept = [];
  if (!existsSync(path.join(orchDir, "board.json"))) return { removed, kept };
  const report = new CleanupReport(orchDir);
  const failed = (host, reason) => {
    const line = `${host}: CLEANUP-FAILED ${reason}`;
    kept.push(line);
    report.hostFailed(host, line);
  };
  let hosts = ["local"];
  try {
    const config = readConfig(resolveWorkDir(orchDir));
    if (config.REMOTE_HOST && config.REMOTE_STATE_DIR) hosts = ["local", "remote"];
  } catch (error) {
    failed("remote", `config.env could not be read (${oneLine(error)})`);
  }
  for (const host of hosts) {
    let outcome;
    try { outcome = run(orchDir, host); } catch (error) { outcome = { status: null, stdout: "", stderr: oneLine(error) }; }
    const sweep = lastJson(outcome.stdout);
    if (outcome.status !== 0 || !sweep) {
      failed(host, oneLine(outcome.stderr) || `exit ${outcome.status}`);
      continue;
    }
    for (const worktree of sweep.removed ?? []) {
      const reason = sweep.removedReasons?.[worktree];
      removed.push(`${host}: REMOVED ${worktree}${reason ? `: ${reason}` : ""}`);
      report.treeRemoved(host, worktree);
    }
    for (const subject of sweep.settled ?? []) report.settled(host, subject);
    const temporary = new Set(sweep.temporary);
    const unvisited = new Set(sweep.unvisited);
    for (const line of sweep.leftover ?? []) {
      kept.push(`${host}: ${line}`);
      report.treeKept(host, line, { temporary: temporary.has(line), unvisited: unvisited.has(line) });
    }
  }
  report.finish(removed);
  return { removed, kept };
}

/** What earlier passes announced, and whether this one found anything to announce. */
class CleanupReport {
  constructor(orchDir) {
    this.stateFile = path.join(orchDir, STATE);
    this.event = path.join(orchDir, CLEANUP_EVENT);
    let saved = {};
    try { saved = JSON.parse(readFileSync(this.stateFile, "utf8")); } catch { /* First pass. */ }
    this.removed = saved.removed ?? [];
    this.kept = new Map(Object.entries(saved.kept ?? {}));
    this.failures = saved.failures ?? {};
    this.gone = saved.gone ?? [];
    this.failing = {};
    this.lastFailures = saved.lastFailures ?? Object.fromEntries(Object.keys(this.failures).map(host => [host, 1]));
    this.mentioned = new Set();
    this.changed = false;
  }

  /** A line is kept per host and subject (`KEPT <worktree>`, `LEFTOVER <writer>`), whatever its reason. */
  treeKept(host, line, { temporary, unvisited }) {
    const subject = `${host}: ${line.split(": ", 1)[0]}`;
    // A board row whose worktree this report already listed as removed is no news.
    const [, row, tree] = /^RETIRED (.+?): worktree (.+) no longer exists/.exec(line) ?? [];
    if (row) this.settled(host, `LEFTOVER ${row}`);
    if (tree && this.gone.includes(`${host}: ${tree}`)) return;
    const known = this.kept.get(subject);
    if (!known && unvisited) return;
    this.mentioned.add(subject);
    if (known && (temporary || unvisited || known.line === line)) return;
    this.kept.set(subject, { host, line });
    this.changed = true;
  }

  settled(host, subject) { this.kept.delete(`${host}: ${subject}`); }

  treeRemoved(host, worktree) {
    this.settled(host, `KEPT ${worktree}`);
    this.gone = [...this.gone, `${host}: ${worktree}`].slice(-REMEMBERED_REMOVALS);
  }

  hostFailed(host, line) {
    this.failing[host] = line;
    if ((this.lastFailures[host] ?? 0) >= 1 && this.failures[host] !== line) this.changed = true;
  }

  finish(removed) {
    if (removed.length) {
      this.removed = removed;
      this.changed = true;
    }
    for (const [subject, entry] of this.kept) {
      if (this.mentioned.has(subject) || this.failing[entry.host]) delete entry.missed;
      else {
        entry.missed = (entry.missed ?? 0) + 1;
        if (entry.missed >= MISSED_PASSES) this.kept.delete(subject);
      }
    }
    const lastFailures = Object.fromEntries(Object.keys(this.failing).map(host => [host, (this.lastFailures[host] ?? 0) + 1]));
    const reported = Object.fromEntries(Object.entries(this.failing).filter(([host]) => lastFailures[host] >= 2));
    this.failing = reported;
    if (this.changed) {
      mkdirSync(path.dirname(this.event), { recursive: true });
      const text = this.text();
      if (!existsSync(this.event) || readFileSync(this.event, "utf8") !== text) writeText(this.event, text);
    }
    writeText(this.stateFile, `${JSON.stringify({ removed: this.removed, kept: Object.fromEntries(this.kept), failures: this.failing, lastFailures, gone: this.gone })}\n`);
  }

  text() {
    const entries = [...this.kept.values()];
    const kept = [...Object.values(this.failing), ...entries.map(({ host, line }) => `${host}: ${line}`)];
    const lines = [...[...this.removed].sort(), ...kept.sort()].map((line) => `- ${line}`);
    return ["# Worktree cleanup", "", ...reasonCounts(entries),
      "The recurring cleanup sweep removed and kept these; a kept tree stays until its reason clears.", "", ...lines, ""].join("\n");
  }
}

/** One line per reason with the number of worktrees kept for it, the most frequent first. */
function reasonCounts(entries) {
  const counts = new Map();
  for (const { line } of entries) {
    if (!line.startsWith("KEPT ")) continue;
    const reason = line.slice(line.indexOf(": ") + 2);
    const [, name, { person = false } = {}] = REASONS.find(([pattern]) => pattern.test(reason)) ?? [null, OTHER_REASON];
    const count = counts.get(name) ?? { name, person, trees: 0 };
    count.trees += 1;
    counts.set(name, count);
  }
  if (!counts.size) return [];
  const rows = [...counts.values()].sort((left, right) => right.trees - left.trees || left.name.localeCompare(right.name));
  return ["Kept worktrees by reason:", "",
    ...rows.map(({ name, person, trees }) => `- ${trees}: ${name}${person ? " (never removed automatically; removing them is a person's decision)" : ""}`), ""];
}

function writeText(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** The last line of `text` that parses as a JSON object, or null. */
function lastJson(text) {
  for (const line of String(text).trim().split("\n").reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch { /* Not the report line. */ }
  }
  return null;
}

const oneLine = (value) => String(value instanceof Error ? value.message : value).replace(/\s+/g, " ").trim().slice(0, 300);
