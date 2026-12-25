#!/usr/bin/env node
// Records captures and advises reuse of a main baseline or smaller capture sets.
// See `../references/quality-loop-visual-qa.md` for when to capture.
//
// Usage:
//   capture-guard.mjs facts --repo <worktree> --ref <ref>
//   capture-guard.mjs begin --spec <spec.json> (--repo <worktree> | --facts <facts JSON>)
//                     [--ledger <dir>] [--owner <label>] [--pid <owning process>] [--rulings <file>]
//   capture-guard.mjs end --ticket <slug> --id <entry id> --status <exit code> [--seconds <n>]
//                     (--ledger <dir> | --repo <worktree>)
//   capture-guard.mjs status --ticket <slug> [--id <entry id>] (--ledger <dir> | --repo <worktree>)
//   capture-guard.mjs mirror-main --repo <worktree> --ticket <slug> < completed-entry.json
//
// The spec is {"ticket", "ref", "pages", "states", "runtime"?, "override"?}; the caller
// declares the page and state counts, the only place those numbers exist.
// `override` is {"quote": <operator words>}, matched in the file `begin --rulings`
// names (fleet.sh passes the program's rulings.md; the spec cannot redirect it)
// with rulings-check.mjs's own matchers. A Ruling line overrides a refusal only when it names the ticket, quotes the operator's words, and carries `capture-guard override: baseline` or `capture-guard override: budget` for the kind of refusal it lifts.
// baseline lifts the repeated and the second main baseline refusals, budget
// the shot and minute refusals; a capture that meets both needs both markers,
// on one qualifying line or across several with the same quoted words.
// The override shape is fixed: the decision text after `Ruling ... (<source>):`
// begins with the one double-quoted span holding the operator's words, and the
// ticket and the marker follow its closing quote; any other shape counts for nothing.
//
// `begin` warns about:
//   - a main commit already captured for the ticket;
//   - any second main baseline for the runtime (one per ticket and runtime, never retaken
//     because main moved);
//   - more than CAPTURE_BUDGET.maxShots shots (pages times states);
//   - more than CAPTURE_BUDGET.maxMinutes at the higher of the floor rate and
//     the slowest seconds per shot this ticket's finished captures measured.
// Unresolvable refs and missing default branch identity still exit 79.
// A main commit is an ancestor of refs/remotes/origin/HEAD (else
// refs/remotes/origin/main) in the capture worktree; a commit that merged main
// into the branch is a branch commit. A stale origin ref on the capture host
// can make a new main commit look like a branch commit.
//
// The ledger is <ledger>/<ticket>.json. fleet.sh passes <orchDir>/captures,
// so a capture on either machine is seen; without --ledger it is
// the ledger of the fleet program whose board.json lists this clone as a
// writer worktree (programs are found from FLEET_HOME and the fleet chat
// bindings under ~/.vibe-hook-scope/fleet-binding, and exactly one must match),
// else <git common dir>/vibe-captures of --repo, or of the current directory
// when neither is given, one per clone and machine. With both --ledger and --repo
// (fleet.sh on the local machine) the two ledgers mirror each other: refusals
// read both and each entry is written to both, so a direct capture in that
// clone and a fleet capture see each other. A remote fleet capture is
// admitted in <orchDir>/captures. Fleet mirrors a completed main baseline to the capture clone.
// `begin` appends a
// running entry and `end` marks it ok (exit 0) or failed, once: `end` refuses
// an entry that is no longer running. `fleet.sh --capture` hands its own capture to the
// command it runs (VIBE_CAPTURE_RUN, the `run` that `begin` prints). The first `begin` in that
// command with the same commit, runtime, pages and states is that capture: it takes the
// entry over instead of adding one, and its `end` leaves the entry for fleet.sh to finish,
// failed if either side failed. On a remote host, whose ledger has no such entry, it records its own under
// the same id. Any other `begin` is a capture of its own. A running entry counts while its owning
// process lives or until its own estimated minutes, never fewer than the
// budget's, have passed since it began, so a direct call whose shell exits at
// once still holds its place, and a killed run frees it after that bound.
// fleet.sh times the command inside the slot and passes `end --seconds`, which
// sets the measured rate. `--facts` (a remote worktree's facts) is trusted as
// given. A direct caller can name any file through `--rulings`: the guard cannot verify that a local file is the program rulings or the ticket body; fleet.sh always passes the program rulings.
// Usage errors exit 2.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { comparisonRef } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { completedMainCaptures, defaultLedgerDir, fleetLedgerFor, isCaptureRuntime, mergedCaptureLedger, readCaptureLedger } from "../../../lib/vibe/scripts/capture-ledger.mjs";
import { captureWorkItem } from "./tracker-key.mjs";

const CAPTURE_BUDGET = Object.freeze({ maxShots: 240, maxMinutes: 20, floorSecondsPerShot: 5 });
const REFUSED_EXIT = 79;
const USAGE_EXIT = 2;
const EntryStatus = Object.freeze({ Running: "running", Ok: "ok", Failed: "failed" });
/** How a command inside a fleet capture used that capture: it joined the entry fleet.sh made, or recorded it in its own ledger. */
const Nested = Object.freeze({ Joined: "joined", Recorded: "recorded" });

const SHA = /^[0-9a-f]{40}$/;
const SPEC_KEYS = new Set(["ticket", "ref", "pages", "states", "runtime", "override"]);
const OVERRIDE_MARKER = /capture-guard override: (baseline|budget)\b/g;
const RefusalKind = Object.freeze({ Baseline: "baseline", Budget: "budget" });
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const USAGE = "Usage: capture-guard.mjs facts|begin|end|status|mirror-main (see the header of capture-guard.mjs)";

class CaptureRefusal extends Error {}
class CaptureUsageError extends Error {}

const refused = (text) => new CaptureRefusal(`capture-guard: refused: ${text}`);
const invalid = (field) => new CaptureUsageError(`capture-guard: invalid ${field}\n${USAGE}`);

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitStatus(repo, args) {
  try {
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    return 0;
  } catch (error) {
    return typeof error.status === "number" ? error.status : -1;
  }
}

/** The capture ref's commit and whether it is a main commit, read from the capture worktree. */
function captureFacts(repo, ref) {
  const cannotTell = () => refused(`cannot tell whether ${ref} is a main commit in ${repo}: no origin default branch.`);
  let sha;
  try {
    sha = git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw cannotTell();
  }
  const defaultRef = comparisonRef((...args) => git(repo, args));
  if (gitStatus(repo, ["rev-parse", "--verify", "--quiet", `${defaultRef}^{commit}`]) !== 0) throw cannotTell();
  const ancestor = gitStatus(repo, ["merge-base", "--is-ancestor", sha, defaultRef]);
  if (ancestor !== 0 && ancestor !== 1) throw cannotTell();
  return { sha, main: ancestor === 0, defaultRef };
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** The checked capture spec, or a usage error naming the bad field. */
function parseSpec(text, ticketKey) {
  let spec;
  try {
    spec = JSON.parse(text);
  } catch {
    throw invalid("spec");
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw invalid("spec");
  for (const key of Object.keys(spec)) if (!SPEC_KEYS.has(key)) throw invalid(`spec key ${key}`);
  validateTicket(spec.ticket, ticketKey);
  if (typeof spec.ref !== "string" || !spec.ref.trim()) throw invalid("ref");
  if (!positiveInteger(spec.pages)) throw invalid("pages");
  if (!positiveInteger(spec.states)) throw invalid("states");
  if (spec.runtime !== undefined && !isCaptureRuntime(spec.runtime)) throw invalid("runtime");
  if (spec.override !== undefined) {
    const { override } = spec;
    if (!override || typeof override !== "object" || Array.isArray(override)
      || Object.keys(override).some((key) => key !== "quote")
      || typeof override.quote !== "string" || !override.quote.trim()) {
      throw invalid("override");
    }
  }
  return spec;
}

function parseFacts(text) {
  let facts;
  try {
    facts = JSON.parse(text);
  } catch {
    throw invalid("facts");
  }
  if (!facts || typeof facts.sha !== "string" || !SHA.test(facts.sha) || typeof facts.main !== "boolean") throw invalid("facts");
  return { sha: facts.sha, main: facts.main, defaultRef: facts.defaultRef };
}

/** Whether a recorded owning process still runs; a probe only, nothing is signalled. */
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Whether a running entry still holds its place: a live owner, or younger than its own estimate (never under the budget). */
function stillRunning(entry, alive, now, budget = CAPTURE_BUDGET) {
  if (entry.status !== EntryStatus.Running) return false;
  if (alive(entry.pid)) return true;
  const minutes = Math.max(budget.maxMinutes, Number.isFinite(entry.estimatedMinutes) ? entry.estimatedMinutes : 0);
  const started = Date.parse(entry.startedAt);
  return !Number.isFinite(started) || now.getTime() - started < minutes * 60_000;
}

/** Entries that hold a place in the ledger: finished ok, or still running. */
function countedEntries(ledger, alive = processAlive, now = new Date()) {
  return ledger.captures.filter((entry) => entry.status === EntryStatus.Ok || stillRunning(entry, alive, now));
}

/** The slowest seconds per shot among the ticket's finished captures that measured their time, or null. */
function measuredSecondsPerShot(ledger) {
  const rates = ledger.captures
    .filter((entry) => entry.status === EntryStatus.Ok && Number.isFinite(entry.seconds) && entry.seconds > 0 && entry.shots > 0)
    .map((entry) => entry.seconds / entry.shots);
  return rates.length ? Math.max(...rates) : null;
}

/**
 * A ruling line's fixed override shape, or null: a Ruling record line (rulings-check.mjs's `recordRulings`) whose decision
 * text, everything after the source parenthesis (the first `)` immediately followed by `:`, so a source such as
 * `ticket: #42` or a `~07:10Z` time keeps its colons), begins with the one ASCII double-quoted span holding the
 * operator's words, and the line has exactly
 * two ASCII double quotes and no curly double quotes (U+201C, U+201D). Any other shape is ambiguous (operator words in
 * other quote marks can carry an ASCII-quoted phrase, a ticket and a marker) and counts for nothing. `inside` is the
 * span's trimmed content; `after` is the text after its closing quote, where the ticket and the marker must appear.
 */
function rulingSpan(line, recordRulings) {
  if (/[\u201C\u201D]/.test(line) || (line.match(/"/g) ?? []).length !== 2) return null;
  if (recordRulings(line).length === 0) return null;
  const close = line.indexOf("):");
  const decision = close === -1 ? undefined : line.slice(close + 2).trimStart();
  const match = decision === undefined ? null : /^"([^"]*)"(.*)$/.exec(decision);
  return match ? { inside: match[1].trim(), after: match[2] } : null;
}

/**
 * The override kinds `rulings` grants: every marker on the ruling lines in the fixed shape (`rulingSpan`) whose quoted
 * span holds the spec's quote as its whole content and whose text after that span names the ticket by its exact slug.
 * The ticket and the markers count only after the quoted span; any other line counts for nothing, so operator words
 * that themselves contain double quotes never match. `matched` is false when no such line exists. Imported dynamically,
 * so it loads only when an override is checked; ship-plugins.mjs still follows the import, so a remote host receives
 * rulings-check.mjs and its imports too.
 */
async function findOverride(override, ticket, rulings) {
  const quote = override.quote.trim();
  const none = { rulings: rulings ?? "--rulings", quote, matched: false, kinds: new Set() };
  if (!rulings) return none;
  let text;
  try {
    text = readFileSync(rulings, "utf8");
  } catch {
    return none;
  }
  const { recordRulings, rulingNamesScope } = await import("../../handoff/scripts/rulings-check.mjs");
  // Lines split exactly where recordRulings' multiline matcher breaks them, so a line means the same thing to both.
  const matches = text.split(/\r\n|[\n\r\u2028\u2029]/).map((line) => rulingSpan(line, recordRulings))
    .filter((span) => span !== null && span.inside === quote && rulingNamesScope(span.after, [ticket]));
  const kinds = new Set(matches.flatMap((span) => [...span.after.matchAll(OVERRIDE_MARKER)].map((match) => match[1])));
  return { rulings, quote, matched: matches.length > 0, kinds };
}

/** Explain why an optional override does not cover the capture findings. */
function overrideRefusal(found, refusals, ticket) {
  if (!found || !found.matched) {
    return `no Ruling line naming ${ticket} matches the supplied quote`;
  }
  const missing = refusals.find((refusal) => !found.kinds.has(refusal.kind));
  return missing ? `the Ruling line for ${ticket} does not carry \`capture-guard override: ${missing.kind}\`` : null;
}

/**
 * The refusals a capture meets against the ticket's ledger, in rule order. An
 * empty list admits it. `alive` decides whether a running entry still counts.
 */
function captureRefusals(spec, facts, ledger, { alive = processAlive, budget = CAPTURE_BUDGET, now = new Date() } = {}) {
  const { ticket, pages, states } = spec;
  const refusals = [];
  if (facts.main) {
    const baselines = countedEntries(ledger, alive, now).filter((entry) => entry.main);
    const same = baselines.filter((entry) => spec.runtime && entry.runtime === spec.runtime);
    const unknown = baselines.filter((entry) => !spec.runtime || !isCaptureRuntime(entry.runtime));
    const candidates = same.length ? same : unknown;
    const uncertainty = same.length ? "" : "Runtime unknown. If both captures use the same runtime: ";
    if (candidates.some((entry) => entry.sha === facts.sha)) {
      refusals.push({ kind: RefusalKind.Baseline, text: `${uncertainty}${facts.sha} is a main commit already captured for ${ticket}.` });
    } else if (candidates.length > 0) {
      refusals.push({ kind: RefusalKind.Baseline, text: `${uncertainty}${ticket} already has its main baseline at ${candidates[0].sha}.` });
    }
  }
  const shots = pages * states;
  if (shots > budget.maxShots) {
    refusals.push({ kind: RefusalKind.Budget, text: `${pages} pages x ${states} states is ${shots} shots, over the ${budget.maxShots} shot budget for one capture.` });
  }
  const rate = Math.max(budget.floorSecondsPerShot, measuredSecondsPerShot(ledger) ?? 0);
  const seconds = shots * rate;
  if (seconds > budget.maxMinutes * 60) {
    const shown = Number(rate.toFixed(1));
    refusals.push({ kind: RefusalKind.Budget, text: `${shots} shots at ${shown} s each is about ${Math.ceil(seconds / 60)} minutes, over the ${budget.maxMinutes} minute budget for one capture.` });
  }
  return { refusals, shots, estimatedMinutes: Math.ceil(seconds / 60) };
}

/** Validate the selected tracker format before using the key as a ledger or lock filename. */
function validateTicket(ticket, ticketKey) {
  if (typeof ticket !== "string" || /[/\\\0]/.test(ticket) || !ticketKey.test(ticket)) throw invalid("ticket");
}

function ledgerFile(dir, ticket) {
  return path.join(dir, `${ticket}.json`);
}

function writeLedger(dir, ledger) {
  const file = ledgerFile(dir, ledger.ticket);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `change` on the ticket's ledger under a short per-ticket lock and saves what it returns. */
function withLedger(dir, ticket, change) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, `${ticket}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(path.join(lock, "pid"), `${process.pid}\n`);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let holder = NaN;
      let age = 0;
      try {
        holder = Number(readFileSync(path.join(lock, "pid"), "utf8").trim());
        age = Date.now() - lstatSync(lock).mtimeMs;
      } catch { /* the holder is between mkdir and its pid write */ }
      if ((Number.isSafeInteger(holder) && !processAlive(holder)) || age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw invalid(`ledger lock ${lock}`);
      sleep(100);
    }
  }
  try {
    const ledger = readCaptureLedger(dir, ticket);
    const result = change(ledger);
    writeLedger(dir, ledger);
    return result;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** The fleet capture this command runs in, or null when there is none or it cannot be read. */
function enclosingCapture(text = process.env.VIBE_CAPTURE_RUN) {
  try {
    const run = JSON.parse(text);
    return typeof run?.id === "string" && run.id ? run : null;
  } catch {
    return null;
  }
}

function captureRun(id, spec, facts) {
  return { id, ticket: spec.ticket, sha: facts.sha, runtime: spec.runtime ?? null, pages: spec.pages, states: spec.states };
}

/** Take over the enclosing fleet capture's running entry in every ledger that holds it. Only one `begin` can. */
function joinCapture(run, dirs) {
  let joined = null;
  for (const dir of dirs) {
    if (!readCaptureLedger(dir, run.ticket).captures.some((entry) => entry.id === run.id)) continue;
    const taken = withLedger(dir, run.ticket, (ledger) => {
      const entry = ledger.captures.find((candidate) => candidate.id === run.id);
      if (!joined && (entry.status !== EntryStatus.Running || entry.nested)) return null;
      entry.nested = Nested.Joined;
      return entry;
    });
    if (!taken) return null;
    joined ??= { id: run.id, ticket: run.ticket, sha: taken.sha, main: taken.main, shots: taken.shots,
      estimatedMinutes: taken.estimatedMinutes, ledger: ledgerFile(dir, run.ticket), run };
  }
  return joined;
}

/** Record a running capture in the ledger and its mirrors, with any budget or baseline advisories. */
async function beginCapture({ spec, facts, dir, mirrors = [], owner = "", pid = process.ppid, rulings, now = new Date(), alive = processAlive, enclosing = enclosingCapture() }) {
  const same = enclosing && isDeepStrictEqual(enclosing, captureRun(enclosing.id, spec, facts));
  const joined = same && joinCapture(enclosing, [dir, ...mirrors]);
  if (joined) return joined;
  const found = spec.override ? await findOverride(spec.override, spec.ticket, rulings) : null;
  let admitted;
  const result = withLedger(dir, spec.ticket, (ledger) => {
    const seen = mergedCaptureLedger([dir, ...mirrors], spec.ticket);
    const { refusals, shots, estimatedMinutes } = captureRefusals(spec, facts, seen, { alive, now });
    const overrideProblem = found && refusals.length ? overrideRefusal(found, refusals, spec.ticket) : null;
    const overridden = found?.matched ? refusals.filter(({ kind }) => found.kinds.has(kind)) : [];
    for (const finding of refusals) {
      if (overridden.includes(finding)) continue;
      policyAdvisory({ code: "CAPTURE_LIMIT", directory: dir,
        found: overrideProblem ? `${finding.text} ${overrideProblem}` : finding.text,
        suggest: finding.kind === RefusalKind.Baseline ? "reuse the recorded main baseline" : "capture only the reachable states" });
    }
    const override = overridden.length ? { rulings: path.basename(found.rulings), quote: found.quote, kinds: [...new Set(overridden.map(({ kind }) => kind))] } : null;
    const recorded = same && !seen.captures.some((entry) => entry.id === enclosing.id);
    const entry = {
      id: recorded ? enclosing.id : randomUUID(), ...(recorded ? { nested: Nested.Recorded } : {}), sha: facts.sha, main: facts.main, pages: spec.pages, states: spec.states, shots,
      ...(spec.runtime ? { runtime: spec.runtime } : {}),
      estimatedMinutes, owner, pid, startedAt: now.toISOString(), status: EntryStatus.Running,
      ...(override ? { override } : {}),
    };
    ledger.captures.push(entry);
    admitted = entry;
    return { id: entry.id, ticket: spec.ticket, sha: facts.sha, main: facts.main, shots, estimatedMinutes, ledger: ledgerFile(dir, spec.ticket),
      run: captureRun(entry.id, spec, facts) };
  });
  for (const mirror of mirrors) withLedger(mirror, spec.ticket, (ledger) => { ledger.captures.push({ ...admitted }); });
  return result;
}

/**
 * Marks a running entry ok (exit 0) or failed in `dir` and every mirror that holds it; a finished entry is never rewritten.
 * A command that joined its enclosing capture only notes its failure there: that capture's own `end` finishes the entry.
 */
function endCapture({ dir, mirrors = [], ticket, id, status, seconds, now = new Date(), enclosing = enclosingCapture() }) {
  const held = [dir, ...mirrors].map((holder) => [holder, readCaptureLedger(holder, ticket).captures.find((entry) => entry.id === id)]).filter(([, entry]) => entry);
  const holders = held.map(([holder]) => holder);
  if (holders.length === 0) throw invalid("id");
  // The joined command may know only one of these ledgers.
  const ok = status === 0 && !held.some(([, entry]) => entry.nestedFailed);
  let result;
  for (const holder of holders) {
    result = withLedger(holder, ticket, (ledger) => {
      const entry = ledger.captures.find((candidate) => candidate.id === id);
      if (entry.status !== EntryStatus.Running) throw invalid("id");
      if (enclosing?.id === id && entry.nested === Nested.Joined) {
        if (status !== 0) entry.nestedFailed = true;
        return { id, ticket, status: entry.status };
      }
      entry.status = ok ? EntryStatus.Ok : EntryStatus.Failed;
      entry.endedAt = now.toISOString();
      if (seconds !== undefined) entry.seconds = seconds;
      return { id, ticket, status: entry.status, ...(entry.main && entry.status === EntryStatus.Ok ? { mainEntry: entry } : {}) };
    });
  }
  return result;
}

/** Mirror the fleet's completed main entry to the capture clone without issuing a new baseline ID. */
function mirrorMainCapture(repo, ticket, input) {
  let entry;
  try { entry = JSON.parse(input); } catch { throw invalid("main capture entry"); }
  if (!entry || entry.main !== true || entry.status !== EntryStatus.Ok
    || !/^[a-f0-9-]{36}$/.test(entry.id ?? "") || !/^[a-f0-9]{40}$/.test(entry.sha ?? "")
    || !positiveInteger(entry.shots) || !Number.isFinite(Date.parse(entry.startedAt))
    || !Number.isFinite(Date.parse(entry.endedAt))) throw invalid("main capture entry");
  if (!captureFacts(repo, entry.sha).main) throw refused("the mirrored capture is not on this clone's default branch");
  return withLedger(defaultLedgerDir(repo), ticket, (ledger) => {
    const existing = ledger.captures.find((candidate) => candidate.id === entry.id);
    // A capture command that never called `end` left this same capture running here.
    if (existing?.nested === Nested.Recorded && existing.status === EntryStatus.Running && existing.sha === entry.sha) Object.assign(existing, entry);
    if (existing && (existing.sha !== entry.sha || !existing.main || existing.status !== EntryStatus.Ok)) {
      throw refused("the mirrored main capture conflicts with the clone's ledger");
    }
    if (!existing) ledger.captures.push(entry);
    return { id: entry.id, ticket, sha: entry.sha };
  });
}

/** The ticket's main baseline, finished captures, their shots and the measured rate, across `dir` and its mirrors. */
function captureStatus(dir, ticket, mirrors = [], alive = processAlive) {
  const ledger = mergedCaptureLedger([dir, ...mirrors], ticket);
  const ok = ledger.captures.filter((entry) => entry.status === EntryStatus.Ok);
  const now = new Date();
  const completed = completedMainCaptures(ledger);
  const baseline = completed[0] ?? countedEntries(ledger, alive, now).find((entry) => entry.main);
  return {
    ticket, ledger: ledgerFile(dir, ticket),
    mainBaseline: baseline ? { id: baseline.id, sha: baseline.sha, startedAt: baseline.startedAt, status: baseline.status } : null,
    mainBaselines: completed.map(({ id, sha, startedAt, status, runtime }) =>
      ({ id, sha, startedAt, status, runtime: isCaptureRuntime(runtime) ? runtime : "unknown" })),
    captures: ok.length, shots: ok.reduce((sum, entry) => sum + entry.shots, 0),
    running: ledger.captures.filter((entry) => stillRunning(entry, alive, now)).length,
    secondsPerShot: measuredSecondsPerShot(ledger),
  };
}

function wholeNumber(text, field) {
  if (text === undefined || !/^\d+$/.test(text)) throw invalid(field);
  return Number(text);
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, strict: true, options: {
    repo: { type: "string" }, ref: { type: "string" }, spec: { type: "string" }, facts: { type: "string" },
    ledger: { type: "string" }, owner: { type: "string" }, pid: { type: "string" }, ticket: { type: "string" }, rulings: { type: "string" },
    id: { type: "string" }, status: { type: "string" }, seconds: { type: "string" }, "fleet-dir": { type: "string" },
  } });
  const cloneRepo = () => values.repo ?? (values.ledger ? undefined : process.cwd());
  const dirFor = async () => {
    if (values.ledger) return path.resolve(values.ledger);
    const repo = cloneRepo();
    const fleet = await fleetLedgerFor(repo);
    try {
      return fleet ?? defaultLedgerDir(repo);
    } catch {
      throw invalid("ledger");
    }
  };
  const mirrorsFor = async () => {
    const repo = cloneRepo();
    if (!repo) return [];
    let mirror;
    try {
      mirror = defaultLedgerDir(repo);
    } catch {
      return [];
    }
    return path.resolve(mirror) === path.resolve(await dirFor()) ? [] : [mirror];
  };
  if (command === "facts") {
    if (!values.repo || !values.ref) throw invalid("arguments");
    return captureFacts(values.repo, values.ref);
  }
  const ticketKey = await captureWorkItem(cloneRepo(), values["fleet-dir"]);
  if (command === "begin") {
    if (!values.spec || (values.repo === undefined) === (values.facts === undefined)) throw invalid("arguments");
    let specText;
    try {
      specText = readFileSync(values.spec, "utf8");
    } catch {
      throw invalid("spec");
    }
    const spec = parseSpec(specText, ticketKey);
    const facts = values.facts !== undefined ? parseFacts(values.facts) : captureFacts(values.repo, spec.ref);
    const pid = values.pid === undefined ? process.ppid : wholeNumber(values.pid, "pid");
    return beginCapture({ spec, facts, dir: await dirFor(), mirrors: await mirrorsFor(), owner: values.owner ?? "", pid, rulings: values.rulings });
  }
  if (command === "end") {
    if (!values.ticket || !values.id) throw invalid("arguments");
    validateTicket(values.ticket, ticketKey);
    const seconds = values.seconds === undefined ? undefined : wholeNumber(values.seconds, "seconds");
    return endCapture({ dir: await dirFor(), mirrors: await mirrorsFor(), ticket: values.ticket, id: values.id, status: wholeNumber(values.status, "status"), seconds });
  }
  if (command === "mirror-main") {
    if (!values.repo || !values.ticket) throw invalid("arguments");
    validateTicket(values.ticket, ticketKey);
    return mirrorMainCapture(values.repo, values.ticket, readFileSync(0, "utf8"));
  }
  if (command === "status") {
    if (!values.ticket) throw invalid("arguments");
    validateTicket(values.ticket, ticketKey);
    const dir = await dirFor();
    const mirrors = await mirrorsFor();
    if (values.id === undefined) return captureStatus(dir, values.ticket, mirrors);
    const entry = mergedCaptureLedger([dir, ...mirrors], values.ticket).captures.find((candidate) => candidate.id === values.id);
    return { id: values.id, status: entry?.status ?? null };
  }
  throw invalid("command");
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof CaptureRefusal ? REFUSED_EXIT : USAGE_EXIT;
  }
}
