#!/usr/bin/env node
// Proof that the work in a worktree was checked the way a person would check
// it before a pull request opens: a bug fix is reproduced locally whenever the
// means exist (operator ruling, 2026-11-25). One private receipt per worktree
// holds the work's kind, a red-then-green reproduction or an accepted reason it
// cannot be reproduced, the recorded run of every operator command (or an
// accepted record that the ticket only quotes it), and a mutation proof for
// every added or changed test, with a log of every mutation run. Acceptances
// cite a program decision line (proof-acceptance.mjs). Entries bind to the source they
// ran on by tree, the way review receipts do, so committing that tree keeps
// them. The handoff gate, its PR-create read side and the fleet push-check
// refuse through proofGateProblems (a non-vibe row: bodyCommandProblems); the
// review launch refuses a session with no flag-keys record through
// flagKeysBeforeReviewProblem.
//
// Usage, recording:
//   proof-receipts.mjs classify  --worktree <wt> --kind bug-fix|feature --source <ticket type or plan line>
//   proof-receipts.mjs repro     --worktree <wt> --parent <sha> --surface <route or screen> --data <data source>
//                                --steps <steps> --parent-evidence <file> --fix-evidence <file> [--parent-command <cmd>] [--fix-command <cmd>]
//   proof-receipts.mjs cannot-reproduce --worktree <wt> --missing data|service|platform --reason <what is missing>
//   proof-receipts.mjs accept    --worktree <wt> [--for cannot-reproduce|feature] --by operator|fleet-orchestrator
//                                --source <where they accepted it> --ruling <program decision file>:<line>
//   proof-receipts.mjs quoted    --worktree <wt> --command <the exact text> [--in ticket|body|<runbook path>] --by operator|fleet-orchestrator
//                                --source <where they accepted it> --ruling <program decision file>:<line>
//   proof-receipts.mjs command   --worktree <wt> --run <the exact command text> [--timeout <seconds>]
//   proof-receipts.mjs mutation  --worktree <wt> --path <test file> --case <test name> --target <code file>
//                                --mutation <name> --find <text> --replace <text> --command <test command>
//                                --grant pull-request|tests-required|repair [--request <turn id>] [--timeout <seconds>]

// Usage, checking:
//   proof-receipts.mjs refresh   --worktree <wt>   (reruns every recorded command and current mutant on the current source)
//   proof-receipts.mjs inventory --worktree <wt>   (writes the decision table's Mutant Inventory from the mutation log)
//   proof-receipts.mjs show      --worktree <wt>
//   proof-receipts.mjs check     --worktree <wt> --base <sha> --body <file> --ticket <file> [--member <file> ...] [--runs <file>] [--head <sha>]
// Every command prints one JSON object; a refusal exits 1.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { absoluteGitDir, readSessionRecord, sessionLiveTicket } from "../../vibe/scripts/session-record.mjs";
import { acceptanceProblem, acceptanceRecord } from "./proof-acceptance.mjs";
import { committedSourceIdentity, sameSource, sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { evidenceFingerprint } from "./handoff-evidence.mjs";
import { addedLineNumbers, caseFailed, caseText, changedTestCases, mutantInventoryRows, operatorCommands, withMutantInventory } from "./proof-parsers.mjs";
import { localPlanPaths } from "../../vibe/scripts/session-artifact-paths.mjs";
import { isCollectedTestFile, isTestFile } from "../../../skills/vibe/scripts/test-files.mjs";
import { flagKeyProblems, flagKeysUnrecorded } from "../../../skills/vibe/scripts/flag-keys.mjs";
import { testIntegrityCandidates, testIntegrityProblems } from "../../../skills/handoff/scripts/test-integrity.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const RECEIPT_FILE = "vibe-proof-receipt.json";
const KINDS = new Set(["bug-fix", "feature"]);
const MISSING = new Set(["data", "service", "platform"]);
// The authority a test was written or changed under: a pull-request turn, a testsRequired grant, or a repair of a test the change broke.
const GRANTS = new Set(["pull-request", "tests-required", "repair"]);
const OUTPUT_TAIL = 16 * 1024;
// A test runner, a package test script, an integration or e2e lane (`e-2-e` too) or a mutation run: never a reproduction on its own.
const TEST_LANE = /\b(?:vitest|jest|mocha|pytest|stryker|playwright\s+test|cypress\s+run)\b|\bnode\s+(?:[^|;&]*\s)?--test\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?\b|\bintegration\b|\be-?2-?e\b|\bmutation\b/i;
// What reads as a bug report: the session must then record the work's kind, and a feature kind needs an accepted record.
const BUG_REPORT = /\b(?:bug report|steps to reproduce|regression|expected (?:behaviou?r|result)|actual (?:behaviou?r|result)|fixe[sd]|broken|crash(?:e[sd])?|reported (?:from|by) (?:a |an |the )?(?:user|customer|reporter))\b|^#+\s*bug\b/im;
const BUG_SUMMARY = /^\s*(?:fix|bug)\b/i;
// A session plan line that classifies the work as a bug fix (AC-1), such as `Kind: bug fix` or `- **Type:** Bug-fix`.
const PLAN_BUG_FIX = /^\s*(?:[-*]\s+)?\**(?:work\s+)?(?:kind|type|classification)\**\s*:\s*\**\s*bug[- ]?fix\b/im;

function receiptPath(worktree) {
  return path.join(absoluteGitDir(worktree), RECEIPT_FILE);
}

/** The worktree's proof receipt, empty when none was recorded. */
export function readProofReceipt(worktree) {
  const file = receiptPath(worktree);
  const receipt = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return { version: 1, commands: [], mutations: [], mutationLog: [], ...receipt };
}

function writeProofReceipt(worktree, receipt) {
  const file = receiptPath(worktree);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(receipt, null, 1)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return receipt;
}

function update(worktree, change) {
  const receipt = readProofReceipt(worktree);
  change(receipt);
  return writeProofReceipt(worktree, receipt);
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function oneOf(value, allowed, message) {
  if (!allowed.has(value)) throw new Error(message);
  return value;
}

function laneProblem(surface, commands) {
  const lane = [surface, ...commands].find((text) => text && (TEST_LANE.test(text) || isTestFile(text) || isCollectedTestFile(text)));
  return lane ? `a test lane result is never a reproduction (${lane}); reproduce the reported behavior on the surface the report names` : null;
}

function repoPath(value, name) {
  const file = required(value, name);
  if (path.isAbsolute(file) || file.split(/[\\/]/).some((part) => part === ".." || part === ".git")) throw new Error(`${name} must be a path inside the worktree`);
  return file;
}

function impliedBugFix(source) {
  return { value: "bug-fix", source, recordedAt: new Date().toISOString() };
}

/** Record whether the work is a bug fix, with the ticket type or plan line that says so. */
export function classifyWork(worktree, { kind, source }) {
  const entry = { value: oneOf(kind, KINDS, "kind must be bug-fix or feature"), source: required(source, "source"), recordedAt: new Date().toISOString() };
  return update(worktree, (receipt) => { receipt.kind = entry; }).kind;
}

/** Record the reported behavior failing on the parent commit and passing on the current source. */
export function recordReproduction(worktree, { parent, surface, data, steps, parentEvidence, fixEvidence, parentCommand, fixCommand }) {
  const named = { surface: required(surface, "surface"), data: required(data, "data"), steps: required(steps, "steps") };
  const lane = laneProblem(named.surface, [parentCommand, fixCommand]);
  if (lane) throw new Error(lane);
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const parentSha = git("rev-parse", "--verify", "--end-of-options", `${required(parent, "parent")}^{commit}`);
  const fix = sourceIdentity(worktree);
  try { git("merge-base", "--is-ancestor", parentSha, fix.head); } catch { throw new Error(`parent ${parentSha} is not an ancestor of the fix head ${fix.head}`); }
  if (committedSourceIdentity(worktree, parentSha).treeSha256 === fix.treeSha256) throw new Error("the parent and the fix are the same source; reproduce on the commit before the fix");
  const runs = [[parentEvidence, parentCommand, "failing"], [fixEvidence, fixCommand, "passing"]].map(([file, command, observed]) => ({
    evidence: evidenceFingerprint(required(file, `${observed === "failing" ? "parent" : "fix"} evidence`)),
    ...(command ? { command: command.trim() } : {}), observed,
  }));
  if (runs[0].evidence.sha256 === runs[1].evidence.sha256) throw new Error("the parent and fix runs show the same evidence");
  const entry = { parent: parentSha, fix, ...named, parentRun: runs[0], fixRun: runs[1], recordedAt: new Date().toISOString() };
  return update(worktree, (receipt) => { receipt.reproduction = entry; receipt.kind ??= impliedBugFix("a reproduction was recorded"); }).reproduction;
}

/** Record why the bug cannot be reproduced locally; it passes only once accepted. A new reason drops any acceptance. */
export function recordCannotReproduce(worktree, { missing, reason }) {
  const entry = { missing: oneOf(missing, MISSING, "missing must be data, service or platform"), reason: required(reason, "reason"), recordedAt: new Date().toISOString() };
  return update(worktree, (receipt) => { receipt.cannotReproduce = entry; receipt.kind ??= impliedBugFix("a cannot-reproduce reason was recorded"); }).cannotReproduce;
}

function liveTicket(worktree) {
  return sessionLiveTicket(readSessionRecord(worktree) ?? {});
}

/** Record the operator's or the fleet orchestrator's acceptance of the recorded reason, citing the program line that gives it. */
export function acceptCannotReproduce(worktree, { by, source, ruling }) {
  const accepted = acceptanceRecord({ by, source: required(source, "source"), ruling }, liveTicket(worktree));
  return update(worktree, (receipt) => {
    if (!receipt.cannotReproduce) throw new Error("no cannot-reproduce reason is recorded (proof-receipts.mjs cannot-reproduce)");
    receipt.cannotReproduce.accepted = accepted;
  }).cannotReproduce;
}

/** Record the acceptance of a feature kind over the ticket's bug-report signal; a new classification drops it. */
export function acceptFeature(worktree, { by, source, ruling }) {
  const accepted = acceptanceRecord({ by, source: required(source, "source"), ruling }, liveTicket(worktree));
  return update(worktree, (receipt) => {
    if (receipt.kind?.value !== "feature") throw new Error("the work is not recorded as a feature (proof-receipts.mjs classify --kind feature)");
    receipt.kind.accepted = accepted;
  }).kind;
}

/** Record that one exact command in one source (ticket, PR body or runbook) is quoted, not an instruction to run, with its accepted ruling. */
export function recordQuotedCommand(worktree, { command, in: where = "ticket", by, source, ruling }) {
  const text = required(command, "command");
  const accepted = acceptanceRecord({ by, source: required(source, "source"), ruling }, liveTicket(worktree));
  const entry = { command: text, in: required(where, "in"), accepted };
  update(worktree, (receipt) => { receipt.quoted = [...(receipt.quoted ?? []).filter((saved) => saved.command !== text || quotedIn(saved) !== entry.in), entry]; });
  return entry;
}

function runShell(worktree, command, timeoutSeconds = 600) {
  // The command runs as a person would run it, not as a child of a test runner.
  const { NODE_TEST_CONTEXT: _testContext, ...env } = process.env;
  const result = spawnSync("/bin/sh", ["-c", command], { cwd: worktree, env, encoding: "utf8", timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`;
  return { exitCode: result.status ?? 128, output };
}

function tail(output) {
  return output.length > OUTPUT_TAIL ? output.slice(-OUTPUT_TAIL) : output;
}

/** Run one operator command exactly as written in the worktree and record its exit code and output. */
export function recordCommandRun(worktree, { command, timeoutSeconds }) {
  const text = required(command, "run");
  const source = sourceIdentity(worktree);
  const run = runShell(worktree, text, timeoutSeconds);
  if (!sameSource(source, sourceIdentity(worktree))) throw new Error(`\`${text}\` changed the worktree source; an operator command runs against a local stack, not the code`);
  const entry = { command: text, exitCode: run.exitCode, output: tail(run.output), outputSha256: createHash("sha256").update(run.output).digest("hex"), source, ranAt: new Date().toISOString() };
  update(worktree, (receipt) => { receipt.commands = [...receipt.commands.filter((saved) => saved.command !== text), entry]; });
  return entry;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The writer ledger's active turn in this worktree, or null. */
function activeTurn(worktree) {
  try { return JSON.parse(readFileSync(path.join(absoluteGitDir(worktree), "vibe-writer.json"), "utf8")).active?.id ?? null; } catch { return null; }
}

function caseHash(file, source, name) {
  const text = caseText(file, source, name);
  return text === null ? null : sha256(text);
}

/** The turn and grant a test was written or changed under; a review-fix turn records its own. */
function authoringRecord(worktree, { request, grant, authoring }) {
  if (authoring) return authoring;
  oneOf(grant, GRANTS, "grant must be pull-request, tests-required or repair");
  const requestId = request ?? activeTurn(worktree);
  if (typeof requestId !== "string" || !requestId.trim()) throw new Error("the test-authoring record needs the turn: run inside a writer turn or pass --request <id>");
  return { requestId: requestId.trim(), grant, at: new Date().toISOString() };
}

const mutantKey = (entry) => JSON.stringify([entry.path, entry.case, entry.target, entry.mutation, entry.findSha256 ?? sha256(String(entry.find)), entry.replaceSha256 ?? sha256(String(entry.replace))]);

/**
 * Run one named mutation of the code under test and restore it, appending the run to the mutation log with its outcome
 * (killed, survived or unattributed) and everything needed to replay it. Returns the outcome and the proof entry it
 * would make; throws only on invalid input.
 */
function runMutant(worktree, { path: testPath, case: caseName, target, mutation, find, replace, command, timeoutSeconds, request, grant, authoring: saved }) {
  const file = repoPath(testPath, "path");
  const code = repoPath(target, "target");
  if (!isTestFile(file) && !isCollectedTestFile(file)) throw new Error(`${file} is not a test file`);
  if (code === file || isTestFile(code) || isCollectedTestFile(code)) throw new Error("mutate the code under test, not the test");
  const named = { case: required(caseName, "case"), mutation: required(mutation, "mutation"), command: required(command, "command") };
  if (typeof find !== "string" || !find || typeof replace !== "string" || find === replace) throw new Error("find and replace must be different, non-empty text");
  const authoring = authoringRecord(worktree, { request, grant, authoring: saved });
  const caseSha256 = caseHash(file, readFileSync(path.join(worktree, file), "utf8"), named.case);
  if (caseSha256 === null) throw new Error(`${file} has no case named "${named.case}"`);
  const targetFile = path.join(worktree, code);
  const original = readFileSync(targetFile);
  if (original.toString("utf8").split(find).length !== 2) throw new Error(`the find text must occur exactly once in ${code}`);
  const source = sourceIdentity(worktree);
  let mutated;
  try {
    writeFileSync(targetFile, original.toString("utf8").replace(find, () => replace));
    mutated = runShell(worktree, named.command, timeoutSeconds);
  } finally { writeFileSync(targetFile, original); }
  if (!readFileSync(targetFile).equals(original)) throw new Error(`${code} was not restored`);
  const restored = runShell(worktree, named.command, timeoutSeconds);
  if (!sameSource(source, sourceIdentity(worktree))) throw new Error("the worktree source changed while the mutation ran");
  const outcome = mutated.exitCode === 0 ? "survived" : caseFailed(mutated.output, named.case, named.command) ? "killed" : "unattributed";
  const run = { path: file, case: named.case, target: code, mutation: named.mutation, find, replace, command: named.command, findSha256: sha256(find),
    replaceSha256: sha256(replace), treeSha256: source.treeSha256, outcome, mutatedExit: mutated.exitCode, restoredExit: restored.exitCode,
    outputSha256: sha256(mutated.output), caseSha256, authoring, ranAt: new Date().toISOString() };
  update(worktree, (receipt) => { receipt.mutationLog = [...receipt.mutationLog, run]; });
  const entry = { path: file, ...named, target: code, find, replace, mutatedExit: mutated.exitCode, observedFailure: tail(mutated.output),
    outputSha256: run.outputSha256, restoredPass: restored.exitCode === 0, caseSha256, authoring, source, recordedAt: run.ranAt };
  return { outcome, entry, restoredExit: restored.exitCode };
}

function storeProof(worktree, entry) {
  update(worktree, (receipt) => { receipt.mutations = [...receipt.mutations.filter((saved) => saved.path !== entry.path || saved.case !== entry.case), entry]; });
  return entry;
}

/**
 * Apply a named mutation to the code under test, see the test fail, restore it and see it pass; record the proof with
 * the case's text hash and its test-authoring record. Every run is appended to the mutation log, a surviving one too.
 */
export function recordMutationProof(worktree, spec) {
  const { outcome, entry, restoredExit } = runMutant(worktree, spec);
  if (outcome === "survived") throw new Error(`the test did not fail under the mutation "${entry.mutation}"; choose a mutation the test exists to catch`);
  if (outcome === "unattributed") throw new Error(`the failing run does not name the case "${entry.case}"; run a command that runs that test`);
  if (restoredExit !== 0) throw new Error(`the test does not pass once the mutation is restored (exit ${restoredExit})`);
  return storeProof(worktree, entry);
}

/**
 * Rerun every recorded command, and every current mutant of each proved case (survivors and extra mutants included), on the
 * current source, so the proofs and a table's mutant inventory hold for it. A changed outcome is reported. A case whose
 * text changed since its proof (a review-fix change) is never re-bound: it needs a new mutation proof. A stored proof
 * whose case no longer exists (renamed or removed) proves nothing and is retired, so its runs leave the inventory.
 */
export function refreshProofs(worktree) {
  const receipt = readProofReceipt(worktree);
  const problems = [];
  const exists = (proof) => { try { return caseHash(proof.path, readFileSync(path.join(worktree, proof.path), "utf8"), proof.case) !== null; } catch { return false; } };
  if (!receipt.mutations.every(exists)) update(worktree, (saved) => { saved.mutations = saved.mutations.filter(exists); });
  receipt.mutations = receipt.mutations.filter(exists);
  for (const entry of receipt.commands) recordCommandRun(worktree, { command: entry.command });
  // The current inventory is each proved case's runs on the tree its stored proof is bound to. Any other run was superseded
  // (proved again on a later tree, older case text, a renamed case) or belongs to a case with no proof.
  const provedTree = new Map(receipt.mutations.map((proof) => [JSON.stringify([proof.path, proof.case]), proof.source?.treeSha256]));
  const latest = new Map(receipt.mutationLog.filter((run) => provedTree.get(JSON.stringify([run.path, run.case])) === run.treeSha256)
    .map((run) => [mutantKey(run), run]));
  for (const proof of receipt.mutations) if (!latest.has(mutantKey(proof))) latest.set(mutantKey(proof), { ...proof, outcome: "killed" });
  const reported = new Set();
  for (const run of latest.values()) {
    const label = `${run.path} "${run.case}"`;
    let current = null;
    try { current = caseHash(run.path, readFileSync(path.join(worktree, run.path), "utf8"), run.case); } catch { /* A missing test file is reported below. */ }
    if (typeof run.find !== "string" || !run.caseSha256 || current !== run.caseSha256) {
      if (!reported.has(label)) problems.push(`${label}: the case changed since its proof; record a new mutation proof`);
      reported.add(label);
      continue;
    }
    try {
      const result = runMutant(worktree, run);
      const proof = receipt.mutations.find((entry) => mutantKey(entry) === mutantKey(run));
      if (result.outcome !== run.outcome) problems.push(`${label}: mutant "${run.mutation}" was ${run.outcome} and is now ${result.outcome}`);
      else if (proof && result.restoredExit === 0) storeProof(worktree, result.entry);
      else if (proof) problems.push(`${label}: the test does not pass once the mutation is restored (exit ${result.restoredExit})`);
    } catch (error) { problems.push(`${label}: ${error.message}`); }
  }
  return { ...readProofReceipt(worktree), problems };
}

/** Why a review cannot start yet: a vibe session with no flag-keys record, or null. */
export function flagKeysBeforeReviewProblem(record) {
  return flagKeysUnrecorded(record)
    ? "record the session's flag keys before review starts (flag-keys.mjs record; an empty surfaces list records none)" : null;
}

function normalized(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ");
}

function reproductionProblems(receipt, current, ticketText, ticket) {
  const reason = receipt.cannotReproduce;
  if (reason?.accepted) {
    const problem = acceptanceProblem(reason.accepted, ticket);
    return problem ? [`bug fix: the cannot-reproduce reason (${reason.missing}): ${problem}`] : [];
  }
  const repro = receipt.reproduction;
  if (!repro) {
    return [reason ? `bug fix: the cannot-reproduce reason (${reason.missing}) has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept)`
      : "bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"];
  }
  const problems = [];
  if (repro.fix?.treeSha256 !== current.treeSha256) problems.push("bug fix: the reproduction receipt covers a different head; reproduce again on this one");
  const lane = laneProblem(repro.surface, [repro.parentRun?.command, repro.fixRun?.command]);
  if (lane) problems.push(`bug fix: ${lane}`);
  for (const run of [repro.parentRun, repro.fixRun]) {
    try { if (JSON.stringify(evidenceFingerprint(run.evidence.path)) !== JSON.stringify(run.evidence)) throw new Error(); }
    catch { problems.push("bug fix: the reproduction evidence changed or is missing"); break; }
  }
  if (ticketText && !normalized(ticketText).includes(normalized(repro.surface))) problems.push(`bug fix: the reproduction surface "${repro.surface}" is not named in the ticket`);
  return problems;
}

/** Files changed against `base` (at `head`, or in the worktree with its untracked files), deletions left out, with a reader for each. */
function changedFiles(worktree, base, head) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const range = head ? [base, head] : [base];
  const entries = git("diff", "--name-status", "-z", "--no-renames", ...range).split("\0").filter(Boolean);
  const tracked = [];
  for (let index = 0; index < entries.length; index += 2) if (entries[index] !== "D") tracked.push(entries[index + 1]);
  const untracked = head ? [] : git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  const read = (file) => head ? git("show", `${head}:${file}`) : readFileSync(path.join(worktree, file), "utf8");
  return { git, range, files: [...tracked, ...untracked], untracked, read };
}

/** Changed test files against `base` with their changed line numbers and source, at `head` or in the worktree. */
function changedTests(worktree, base, head) {
  const { git, range, files, untracked, read } = changedFiles(worktree, base, head);
  const tests = files.filter(isCollectedTestFile);
  const hunks = tests.length ? addedLineNumbers(git("diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ...range, "--", ...tests)) : new Map();
  return tests.map((file) => {
    const source = read(file);
    const all = { added: source.split("\n").map((_, index) => index + 1), deleted: [] };
    return { file, source, ...(untracked.includes(file) ? all : hunks.get(file) ?? { added: [], deleted: [] }) };
  });
}

/** Whether a recorded proof is exactly a killed run in the mutation log: same mutant, tree, exit and output. */
function loggedProof(receipt, proof) {
  return receipt.mutationLog.some((run) => run.path === proof.path && run.case === proof.case && run.target === proof.target
    && run.mutation === proof.mutation && run.findSha256 === sha256(String(proof.find)) && run.replaceSha256 === sha256(String(proof.replace))
    && run.treeSha256 === proof.source?.treeSha256 && run.outcome === "killed" && run.mutatedExit === proof.mutatedExit && run.outputSha256 === proof.outputSha256);
}

/**
 * Whether the verifier's test-integrity proof stands in for a case's mutation proof: only for a responsive, absence or
 * layout candidate recomputed from the diff, accepted by the verifier's own check and committed on this tree.
 */
function integritySubstitute(worktree, changed, runs, current) {
  const proofs = Array.isArray(runs?.testIntegrityProofs) ? runs.testIntegrityProofs : [];
  if (!proofs.length) return () => false;
  const files = changed.map(({ file, source, added }) => ({ path: file, status: "M", added: added.map((line) => ({ line, text: source.split("\n")[line - 1] ?? "" })) }));
  const sources = new Map(changed.map(({ file, source }) => [file, source]));
  const read = (file) => sources.get(file) ?? null;
  const candidates = testIntegrityCandidates(files, read);
  const prefixes = candidates.map((item) => `${item.id}:`);
  return (file, name) => candidates.some((item) => {
    const own = proofs.filter((proof) => proof?.candidate === item.id);
    if (item.path !== file || item.case !== name || own.length !== 1) return false;
    let tree = null;
    try { tree = committedSourceIdentity(worktree, own[0].commit).treeSha256; } catch { /* Not a commit here. */ }
    return tree === current.treeSha256 && testIntegrityProblems({ testIntegrityProofs: own }, files.filter((entry) => entry.path === file), read,
      own[0].commit, absoluteGitDir(worktree)).every((problem) => !problem.startsWith(`${item.id}:`) && prefixes.some((prefix) => problem.startsWith(prefix)));
  });
}

function testProofProblems(worktree, base, head, receipt, current, runs) {
  const changed = changedTests(worktree, base, head);
  const substitutes = integritySubstitute(worktree, changed, runs, current);
  const onTree = (proof) => proof.source?.treeSha256 === current.treeSha256 && proof.mutatedExit !== 0 && proof.restoredPass === true;
  const problems = [];
  for (const { file, source, added, deleted } of changed) {
    const { cases, fileLevel } = changedTestCases(file, source, added, deleted);
    for (const name of cases) {
      if (substitutes(file, name)) continue;
      const proof = receipt.mutations.find((entry) => entry.path === file && entry.case === name);
      const label = `test ${file} case "${name}"`;
      if (proof && proof.caseSha256 !== caseHash(file, source, name)) problems.push(`${label} changed since its mutation proof; record a new one (proof-receipts.mjs mutation)`);
      else if (!proof || !onTree(proof)) problems.push(`${label} has no mutation proof on this head (proof-receipts.mjs mutation)`);
      else if (!proof.authoring?.requestId || !GRANTS.has(proof.authoring.grant)) problems.push(`${label}: its mutation proof has no test-authoring record (turn and grant)`);
      else if (!loggedProof(receipt, proof)) problems.push(`${label}: its proof (mutant "${proof.mutation}") does not match the mutation log; record it again (proof-receipts.mjs mutation)`);
    }
    if (fileLevel && !cases.length && !receipt.mutations.some((proof) => proof.path === file && onTree(proof) && loggedProof(receipt, proof))) {
      problems.push(`test ${file} changed outside any case and has no mutation proof on this head (proof-receipts.mjs mutation)`);
    }
  }
  return problems;
}

/** The latest logged run of each mutant on this tree, keyed by test file, case and mutation. */
function inventoryRuns(receipt, current) {
  return new Map(receipt.mutationLog.filter((run) => run.treeSha256 === current.treeSha256)
    .map((run) => [JSON.stringify([run.path, run.case, run.mutation]), run]));
}

/** Write the session decision table's `## Mutant Inventory` from the mutation log's latest run of each mutant on the current tree. */
export function writeMutantInventory(worktree) {
  const current = sourceIdentity(worktree);
  const rows = [...inventoryRuns(readProofReceipt(worktree), current).values()];
  const table = localPlanPaths(worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  const note = `Latest run per mutant on tree ${current.treeSha256.slice(0, 12)} (proof-receipts.mjs inventory).`;
  writeFileSync(table, withMutantInventory(existsSync(table) ? readFileSync(table, "utf8") : "", rows, note));
  return { table, rows: rows.map(({ path: file, case: name, mutation, outcome }) => ({ path: file, case: name, mutation, outcome })) };
}

/** The decision table's `## Mutant Inventory` against the latest logged run of each mutant on this tree: same mutants, same outcomes. */
function mutantInventoryProblems(worktree, receipt, current) {
  let rows = null;
  try {
    const table = localPlanPaths(worktree).decisionTable;
    rows = existsSync(table) ? mutantInventoryRows(readFileSync(table, "utf8")) : null;
  } catch { rows = null; }
  const runs = inventoryRuns(receipt, current);
  if (rows === null) {
    return receipt.mutations.length || runs.size
      ? ["the session decision table has no ## Mutant Inventory section for the mutation log's runs on this head (proof-receipts.mjs inventory)"] : [];
  }
  const key = (entry) => JSON.stringify([entry.path, entry.case, entry.mutation]);
  const listed = new Set(rows.map(key));
  const problems = [];
  for (const row of rows) {
    const run = runs.get(key(row));
    if (!run) problems.push(`the decision table's mutant inventory lists "${row.mutation}" for ${row.path} case "${row.case}", which the mutation log never ran on this head`);
    else if (run.outcome !== row.outcome) problems.push(`the decision table says "${row.mutation}" for ${row.path} case "${row.case}" was ${row.outcome}; the mutation log shows ${run.outcome}`);
  }
  for (const [name, run] of runs) {
    if (!listed.has(name)) problems.push(`the mutation log ran "${run.mutation}" for ${run.path} case "${run.case}" on this head, but the decision table's mutant inventory does not list it`);
  }
  return problems;
}

function runbookCommands(worktree, base, head) {
  const { files, read } = changedFiles(worktree, base, head);
  return files.filter((file) => /runbook/i.test(file) && /\.mdx?$/i.test(file)).flatMap((file) => found(operatorCommands(read(file)), file));
}

/** Whether a plan the session keeps (localPlanPaths) classifies the work as a bug fix. */
function planClassifiesBugFix(worktree) {
  let plans;
  try { plans = localPlanPaths(worktree).plans; } catch { return false; }
  if (!existsSync(plans)) return false;
  return readdirSync(plans).filter((file) => file.endsWith(".md")).some((file) => PLAN_BUG_FIX.test(readFileSync(path.join(plans, file), "utf8")));
}

/** Each command with the source it was found in: "ticket", "body" or a runbook path. */
const found = (commands, where) => commands.map((command) => ({ command, in: where }));
// A quoted record covers the command only where it was recorded; one recorded before sources were kept is the ticket's.
const quotedIn = (entry) => entry.in ?? "ticket";

/**
 * What keeps this source from opening or pushing a pull request: a missing flag-keys record, a bug fix (a recorded kind,
 * or a session plan that classifies the work as one) without a reproduction or accepted reason, an operator command
 * in the body, the ticket or a changed runbook without a matching passing run, and an added or changed test without a
 * mutation proof. With `head` the committed tree of that commit is
 * checked (fleet push-check); otherwise the worktree's current source.
 */
export function proofGateProblems(worktree, { base, head, bodyText = "", ticketText: suppliedTicket, runs = {} } = {}) {
  const record = readSessionRecord(worktree);
  const problems = flagKeyProblems(record).map((problem) => `flag keys: ${problem}`);
  const ticket = sessionLiveTicket(record ?? {});
  if (suppliedTicket == null && ticket) problems.push(`the live ticket ${ticket}'s body was not supplied (--ticket <file>); its commands and bug-report signal cannot be checked`);
  const ticketText = suppliedTicket ?? "";
  const fullHead = head ? execFileSync("git", ["-C", worktree, "rev-parse", "--verify", "--end-of-options", `${head}^{commit}`], { encoding: "utf8" }).trim() : null;
  const current = fullHead ? committedSourceIdentity(worktree, fullHead) : sourceIdentity(worktree);
  const receipt = readProofReceipt(worktree);
  const signal = BUG_REPORT.test(ticketText) || BUG_SUMMARY.test(record?.summary ?? "");
  const kind = planClassifiesBugFix(worktree) ? "bug-fix" : receipt.kind?.value ?? (signal ? null : "feature");
  if (kind === null) problems.push("the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)");
  const featureProblem = kind === "feature" && signal && receipt.kind ? acceptanceProblem(receipt.kind.accepted, ticket) : null;
  if (featureProblem) problems.push(`the work is recorded as a feature over the ticket's bug-report signal: ${featureProblem} (proof-receipts.mjs accept --for feature)`);
  if (kind === "bug-fix") problems.push(...reproductionProblems(receipt, current, ticketText, ticket));
  problems.push(...commandProblems(receipt, [...found(operatorCommands(bodyText), "body"), ...found(operatorCommands(ticketText), "ticket"),
    ...runbookCommands(worktree, base, fullHead)], current, ticket));
  problems.push(...testProofProblems(worktree, base, fullHead, receipt, current, runs), ...mutantInventoryProblems(worktree, receipt, current));
  return problems;
}

/** Each operator command with no passing run of its exact text on this tree, unless an accepted record says it is quoted. */
function commandProblems(receipt, commands, current, ticket) {
  const problems = [];
  const needRun = new Set();
  for (const { command, in: where } of commands) {
    const quoted = (receipt.quoted ?? []).find((entry) => entry.command === command && quotedIn(entry) === where);
    if (!quoted) { needRun.add(command); continue; }
    const problem = acceptanceProblem(quoted.accepted, ticket);
    if (problem) problems.push(`operator command \`${command}\` is recorded as quoted, but ${problem}`);
  }
  for (const command of needRun) {
    const run = receipt.commands.find((entry) => entry.command === command && entry.source?.treeSha256 === current.treeSha256);
    if (!run) problems.push(`operator command \`${command}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`);
    else if (run.exitCode !== 0) problems.push(`operator command \`${command}\` failed when run on this head (exit ${run.exitCode})`);
  }
  return problems;
}

/** The push-check form for a row that is not a vibe session: only the PR body's commands, against the head's committed tree. */
export function bodyCommandProblems(worktree, { head, bodyText }) {
  const fullHead = execFileSync("git", ["-C", worktree, "rev-parse", "--verify", "--end-of-options", `${head}^{commit}`], { encoding: "utf8" }).trim();
  return commandProblems(readProofReceipt(worktree), found(operatorCommands(bodyText), "body"), committedSourceIdentity(worktree, fullHead), null);
}

/** The ticket text the proof gate reads: the session ticket's body and each member ticket's, or null when no ticket file was given. */
export function proofTicketText(ticketFile, memberFiles = []) {
  if (!ticketFile) return null;
  return [ticketFile, ...memberFiles].map((file) => readFileSync(file, "utf8")).join("\n\n");
}

/** The push-check form: the head's committed tree, with the body, tickets and runs the handoff gate witness bound when no body is given. */
export function pushReadyProofProblems(worktree, { base, head, bodyFile, witness }) {
  const evidence = witness && existsSync(witness) ? JSON.parse(readFileSync(witness, "utf8")).evidence ?? {} : {};
  const read = (file) => file && existsSync(file) ? readFileSync(file, "utf8") : "";
  const ticketFile = evidence.ticket?.path && existsSync(evidence.ticket.path) ? evidence.ticket.path : null;
  return proofGateProblems(worktree, { base, head, bodyText: read(bodyFile ?? evidence.body?.path),
    ticketText: proofTicketText(ticketFile, (evidence.members ?? []).map((saved) => saved.path)), runs: JSON.parse(read(evidence.runs?.path) || "{}") });
}

if (isEntryPoint(import.meta.url)) {
  const [action] = process.argv.slice(2);
  const { values } = parseArgs({ args: process.argv.slice(3), options: { ...Object.fromEntries(["worktree", "kind", "source", "parent", "surface", "data", "steps",
    "parent-evidence", "fix-evidence", "parent-command", "fix-command", "missing", "reason", "by", "run", "timeout", "path", "case", "target", "mutation",
    "find", "replace", "command", "request", "grant", "base", "head", "body", "ticket", "runs", "ruling", "for", "in"].map((name) => [name, { type: "string" }])), member: { type: "string", multiple: true } } });
  try {
    const worktree = required(values.worktree, "--worktree");
    const timeoutSeconds = values.timeout ? Number(values.timeout) : undefined;
    const read = (file) => file ? readFileSync(file, "utf8") : "";
    const actions = {
      classify: () => classifyWork(worktree, values),
      repro: () => recordReproduction(worktree, { ...values, parentEvidence: values["parent-evidence"], fixEvidence: values["fix-evidence"],
        parentCommand: values["parent-command"], fixCommand: values["fix-command"] }),
      "cannot-reproduce": () => recordCannotReproduce(worktree, values),
      accept: () => (values.for ?? "cannot-reproduce") === "feature" ? acceptFeature(worktree, values)
        : values.for === undefined || values.for === "cannot-reproduce" ? acceptCannotReproduce(worktree, values)
        : (() => { throw new Error("--for must be cannot-reproduce or feature"); })(),
      quoted: () => recordQuotedCommand(worktree, values),
      command: () => recordCommandRun(worktree, { command: values.run, timeoutSeconds }),
      mutation: () => recordMutationProof(worktree, { ...values, timeoutSeconds }),
      refresh: () => refreshProofs(worktree),
      show: () => readProofReceipt(worktree),
      inventory: () => writeMutantInventory(worktree),
      check: () => {
        const problems = proofGateProblems(worktree, { base: required(values.base, "--base"), head: values.head, bodyText: read(values.body),
          ticketText: proofTicketText(values.ticket, values.member ?? []), runs: values.runs ? JSON.parse(read(values.runs)) : {} });
        return { ok: problems.length === 0, problems };
      },
    };
    if (!actions[action]) throw new Error(`unknown action ${action}; use ${Object.keys(actions).join(", ")}`);
    const result = actions[action]();
    process.stdout.write(`${JSON.stringify({ ok: result?.ok ?? !result?.problems?.length, result })}\n`);
    process.exitCode = result?.ok === false || result?.problems?.length ? 1 : 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  }
}
