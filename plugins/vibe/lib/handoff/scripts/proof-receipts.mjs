#!/usr/bin/env node
// Proof that the work in a worktree was checked the way a person would check
// it before a pull request opens: a bug fix is reproduced locally whenever the
// means exist (operator ruling, 2026-11-25). One private receipt per worktree
// holds the work's kind, a red-then-green reproduction or an accepted reason it
// cannot be reproduced, the recorded run of every operator command (or an
// accepted record that the ticket only quotes it), and a mutation proof for
// every added or changed test, with a log of every mutation run. Acceptances
// cite a program decision line (proof-acceptance.mjs). A reproduction and a command
// run bind to the source they ran on by tree, the way review receipts do, so
// committing that tree keeps them. A mutation proof holds until its own test or
// the code it tests changes (operator ruling, 2026-12-01). Which changed cases need one is proof-scope.mjs's rule
// (operator rulings, 2026-12-01 and 2026-12-02). The handoff gate and its PR-create read side
// use proofGateProblems. The
// review launch refuses a session with no flag-keys record through
// flag-keys.mjs's flagKeysBeforeReviewProblem.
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
//   proof-receipts.mjs mutation  --worktree <proof wt> --proof-session <JSON> --cases <manifest> [--out <checkpoint>]
//   proof-receipts.mjs import-mutation --worktree <lead wt> --cases <manifest> --from <checkpoint>
//   proof-receipts.mjs value --worktree <proof wt> --proof-session <JSON> --candidate <value id>
//                            --path <test file> --case <test name> --target <code file> --find <text> --replace <text>
//                            --command <test command> --grant pull-request|tests-required|repair
//                            [--mutation <name>] [--request <turn id>] [--timeout <seconds>]
//   proof-receipts.mjs export-evidence --worktree <proof wt> --proof-session <JSON> --out <bundle>
//   proof-receipts.mjs import-evidence --worktree <lead wt> --from <bundle>

// Usage, checking:
//   proof-receipts.mjs refresh   --worktree <wt>   (reruns every recorded command and expired mutant on the current source)
//   proof-receipts.mjs inventory --worktree <wt>   (writes the decision table's Mutant Inventory from the mutation log)
//   proof-receipts.mjs show      --worktree <wt>
//   proof-receipts.mjs check     --worktree <wt> --base <sha> --body <file> --ticket <file> [--member <file> ...] [--rulings <file>] [--runs <file>] [--head <sha>]
// Every command prints one JSON object; a refusal exits 1.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { absoluteGitDir, exportProofSession, git, proofSession, readSessionRecord, sessionLiveTicket } from "../../vibe/scripts/session-record.mjs";
import { acceptanceProblem, acceptanceRecord } from "./proof-acceptance.mjs";
import { release, tryAcquire } from "../../vibe/scripts/e2e-lock.mjs";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { gitOwner } from "../../vibe/scripts/git-owner.mjs";
import { REDACTED, redactLines } from "../../vibe/scripts/secret-redaction.mjs";
import { committedFile, committedSourceIdentity, sameSource, sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { evidenceFingerprint } from "./handoff-evidence.mjs";
import { addedLineNumbers, canonicalCaseTitle, caseDependencies, caseFailed, caseText, caseTitles, changedTestCases, mutantInventoryRows, operatorCommands, parameterizedCase, unreadableTest, vitestEvidence, withMutantInventory } from "./proof-parsers.mjs";
import { localPlanPaths, sessionDecisionTable } from "../../vibe/scripts/session-artifact-paths.mjs";
import { STORY_FILE, isCollectedTestFile, isSnapshot, isTestFile } from "../../../skills/vibe/scripts/test-files.mjs";
import { flagKeyProblems } from "../../../skills/vibe/scripts/flag-keys.mjs";
import { desktopProofLeftByRuling, targetedTestsRuling } from "../../../skills/handoff/scripts/targeted-tests-ruling.mjs";
import { providerDataOr, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { storyTestCommand } from "./changed-test-lanes.mjs";
import { registeredStoryNames } from "../../../skills/vibe/scripts/dist/qa-impact-parser.mjs";
import { testIntegrityCandidates, testIntegrityProblems } from "../../../skills/handoff/scripts/test-integrity.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { acceptedSnapshots, outsideCutoff, ProofExemption, proofExemptions } from "./proof-scope.mjs";

const RECEIPT_FILE = "vibe-proof-receipt.json";
const KINDS = new Set(["bug-fix", "feature"]);
const MISSING = new Set(["data", "service", "platform"]);
// The authority a test was written or changed under: a pull-request turn, a testsRequired grant, or a repair of a test the change broke.
const GRANTS = new Set(["pull-request", "tests-required", "repair"]);
const OUTPUT_TAIL = 16 * 1024;
// A test runner, a package test script, an integration or e2e lane (`e-2-e` too) or a mutation run: never a reproduction on its own.
const TEST_LANE = /\b(?:vitest|jest|mocha|pytest|stryker|playwright\s+test|cypress\s+run)\b|\bnode\s+(?:[^|;&]*\s)?--test\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?\b|\bintegration\b|\be-?2-?e\b|\bmutation\b/i;
/**
 * The test runners the test-form classifier knows: a runner prefix, whether it runs tests by itself (`vitest`) or only
 * when a test form follows it (`npm test`, `go test`, `python -m pytest`), and whether any arguments may sit between its
 * words (`node script.mjs --test`, as TEST_LANE reads it); otherwise only options may (`python -u -m pytest`). A new
 * runner is one row here. The longest matching prefix wins (`cargo nextest` before `cargo`). A runner may end in a
 * `:suffix` script name (`jest:ci`).
 */
export const TEST_RUNNERS = Object.freeze([
  ["pnpm", false], ["npm", false], ["npx", false], ["yarn", false], ["bun", false], ["uv run", false], ["python -m", false],
  ["python3 -m", false], ["make", false], ["cargo", false], ["go", false], ["playwright", false], ["dagger", false], ["turbo", false],
  ["vitest", true], ["jest", true], ["mocha", true], ["pytest", true], ["unittest", true], ["cargo nextest", true],
  ["cypress run", true], ["stryker", true], ["node --test", true, true],
].map(([prefix, alone, anyArgs = false]) => Object.freeze({ prefix, alone,
  pattern: new RegExp(`^${prefix.split(" ").join(anyArgs ? String.raw`\s+(?:[^|;&]*\s)?` : String.raw`\s+(?:-\S+\s+)*`)}${String.raw`(?=[\s:]|$)`}`, "i") })));
// A lane name: unit, integration, mutation, e2e (`e-2-e` too) or end-to-end.
const LANE = String.raw`(?:unit|integration|mutation|e-?2-?e|end[-_ ]to[-_ ]end)`;
// Lane names alone or joined, with -, _ or a space before an optional tests, suite or lane word ("unit-tests", "end-to-end tests").
const LANE_NAME_FORM = new RegExp(String.raw`^(?:the\s+)?${LANE}(?:\s*(?:,|\/|&|\band\b|\bor\b)\s*${LANE})*(?:[-_\s]+(?:tests?|testing|suites?|lanes?|runs?|results?))*$`, "i");
// After a runner: a test script or target (`test`, `t`, `test:e2e`, `test-unit`), or a lane script with nothing but options
// after it (`e2e`, `api-integration-tests`).
const TEST_WORD = /^(?:tests?(?:[:_-][\w:.-]*)?|t)(?=\s|$)/i;
const LANE_SCRIPT = new RegExp(String.raw`^(?:\w+[-_:])*${LANE}(?:[-_:](?:tests?|suites?))?(?:\s+-.*)?$`, "i");
// What may sit between a runner and its test form: a subcommand (`run`, `exec`, `call`, `workspace web`), or an option
// with or without a value (`-r`, `--filter web`, `-C tools`).
const BEFORE_TEST_FORM = [/^(?:run|exec|call|workspace\s+\S+)\s+/i, /^-\S+\s+/, /^-\S+\s+(?!-)\S+\s+/];
// Leading environment assignments (`CI=1 `, `env DEBUG='pw api' `), one or more.
const ENV_PREFIX = /^(?:env\s+(?=[A-Za-z_]\w*=))?(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;
// The commands of a shell chain (`cd tools && npm test`).
const SHELL_SEPARATOR = /\s*(?:&&|\|\||;|\|)\s*/;
// Sentence punctuation after a command (`pnpm test.`).
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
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

function withProofLock(file, action) {
  const lock = `${file}.lock`;
  const owner = { pid: process.pid, token: randomUUID(), purpose: "mutation-proof" };
  if (!tryAcquire(lock, owner).acquired) throw new Error("another proof operation is writing here; retry this operation");
  try { return action(); }
  finally { release(lock, owner); }
}

function update(worktree, change) {
  const file = receiptPath(worktree);
  return withProofLock(file, () => {
    const receipt = readProofReceipt(worktree);
    change(receipt);
    writeAtomic(file, receipt);
    return receipt;
  });
}

/** Credit only case-level reverts in a verified batch with a passing baseline and restored tree. */
export function recordCloudBatchProofs(worktree, batch) {
  if (!batch.steps.some(step => step.kind === "restoration" && step.outcome === "pass") ||
      git(worktree, ["rev-parse", `${batch.commit}^{tree}`]) !== batch.tree) return [];
  const passed = new Set(batch.steps.filter(step => step.kind === "test" && step.outcome === "pass").map(step => step.file));
  const proofs = batch.steps.filter(step => step.kind === "revert" && step.outcome === "expected-failure" &&
      step.attributed === true && step.case && passed.has(step.test))
    .map(step => ({ head: batch.commit, tree: batch.tree, path: step.test, case: step.case, target: step.file }));
  if (proofs.length) update(worktree, receipt => {
    const unique = new Map([...(receipt.cloudReverts ?? []), ...proofs].map(proof =>
      [JSON.stringify([proof.head, proof.path, proof.case, proof.target]), proof]));
    receipt.cloudReverts = [...unique.values()];
  });
  return proofs;
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function oneOf(value, allowed, message) {
  if (!allowed.has(value)) throw new Error(message);
  return value;
}

/**
 * A surface is refused as a test file; lane words are checked in the commands, since a surface may be named "integration
 * settings". With no run command recorded, a surface that is only a lane name or a test command is refused too. A
 * whitespace-only command is no command, at record time and at the gate alike.
 */
function laneProblem(surface, commands) {
  const given = commands.map((text) => (typeof text === "string" ? text.trim() : text));
  const lane = [surface, ...given].find((text) => text && (isTestFile(text) || isCollectedTestFile(text))) ?? given.find((text) => text && TEST_LANE.test(text));
  const recordedTestForm = given.find((text) => text && isTestFormSurface(text));
  const found = lane ?? recordedTestForm ?? (!given.some(Boolean) && isTestFormSurface(surface) ? surface : undefined);
  return found ? `a test lane result is never a reproduction (${found}); reproduce the reported behavior on the surface the report names` : null;
}

/**
 * Whether a reproduction surface leads with a test form rather than naming a product surface. After leading env
 * assignments and an opening backtick (whose span ends at the closing one), the surface must start with a lane name
 * ("e2e", "unit-tests") or a test command of a TEST_RUNNERS runner ("CI=1 pnpm test", "python -m pytest"), alone, in a
 * shell chain ("cd tools && npm test"), ending a sentence ("pnpm test.") or ended by a comma and a space before more
 * text ("pnpm test, then check"); a comma inside an env value or option ("DEBUG=pw:api,pw:browser pnpm test") never
 * ends it. A runner word after other text ("Settings, Vitest", "the `jest` config page") is a product surface. A runner
 * that runs tests by itself is a test form whatever follows it ("jest settings"), and so is a runner followed by a test
 * script ("Go test connection"); only a runner that needs a test form, followed by other text, is a product surface
 * ("npm integration settings"). With no run command recorded, a test form is refused; to reproduce on such a surface,
 * record the run command.
 */
function isTestFormSurface(surface) {
  let lead = String(surface ?? "").trim().replace(ENV_PREFIX, "");
  if (lead.startsWith("`")) lead = lead.replace(/^`+/, "").split("`")[0].trim().replace(ENV_PREFIX, "");
  return commandLeads(lead).some((text) => LANE_NAME_FORM.test(bare(text)))
    || lead.split(SHELL_SEPARATOR).some((command) => commandLeads(command).some((text) => isTestCommand(bare(text))));
}

/** The command and each part of it before a comma followed by a space ("pnpm test, then check" leads with "pnpm test"). */
function commandLeads(command) {
  const parts = command.split(/,(?=\s)/);
  return parts.map((_, index) => parts.slice(0, index + 1).join(","));
}

/** A command or lane name without its surrounding space, trailing sentence punctuation and leading env assignments. */
function bare(text) {
  return text.trim().replace(TRAILING_PUNCTUATION, "").trim().replace(ENV_PREFIX, "");
}

/** A runner of the table followed by a test form; a runner followed by product text ("npm integration settings") is not one. */
function isTestCommand(text) {
  const runner = TEST_RUNNERS.filter(({ pattern }) => pattern.test(text))
    .reduce((longest, row) => (longest && longest.prefix.length >= row.prefix.length ? longest : row), undefined);
  if (!runner) return false;
  if (runner.alone) return true;
  return [...testFormStarts(text.replace(runner.pattern, "").trim())]
    .some((rest) => TEST_WORD.test(rest) || LANE_SCRIPT.test(rest) || isTestCommand(rest));
}

/** Each place a test form may start after a runner: the text itself and the text after subcommands and options. */
function testFormStarts(rest, starts = new Set()) {
  if (starts.has(rest)) return starts;
  starts.add(rest);
  for (const step of BEFORE_TEST_FORM) if (step.test(rest)) testFormStarts(rest.replace(step, ""), starts);
  return starts;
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
    ...(command?.trim() ? { command: command.trim() } : {}), observed,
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

function runShell(worktree, command, timeoutSeconds = 600, actor) {
  // The command runs as a person would run it, not as a child of a test runner.
  const { NODE_TEST_CONTEXT: _testContext, ...env } = process.env;
  const result = spawnSync("/bin/sh", ["-c", command], { cwd: worktree, env, ...actor, encoding: "utf8", timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`;
  return { exitCode: result.status ?? 128, output };
}

/** Write a source file. An actor's checkout is written by the actor, so the file stays its own and no link there leads root elsewhere. */
function writeSource(file, content, actor) {
  if (!actor) return writeFileSync(file, content);
  return execFileSync("/bin/sh", ["-c", 'cat > "$1"', "sh", file], { ...actor, input: content, stdio: ["pipe", "ignore", "pipe"] });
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
  if (STORY_FILE.test(file)) return storyCaseNames(String(source), name).length ? sha256(source) : null;
  const text = caseText(file, source, name);
  return text === null ? null : sha256(text);
}

/** The hash of what the case's proof depends on in its test file (caseDependencies), or null when the file has no such case. */
function testHash(file, source, name) {
  if (STORY_FILE.test(file)) return caseHash(file, source, name);
  const text = caseDependencies(file, source, name);
  return text === null ? null : sha256(text);
}

/** The checked source: its tree, and at `head` or in the worktree each file's hash and case's testHash, null when absent. */
function sourceView(worktree, head, current) {
  const seen = new Map();
  const once = (key, compute) => {
    if (!seen.has(key)) try { seen.set(key, compute()); } catch { seen.set(key, null); }
    return seen.get(key);
  };
  return {
    treeSha256: current.treeSha256,
    fileHash: (file) => once(JSON.stringify([file]), () => sha256(sourceBytes(worktree, head, file))),
    testHash: (file, name) => once(JSON.stringify([file, name]), () => testHash(file, sourceBytes(worktree, head, file), name)),
  };
}

const recordedTree = (entry) => entry.treeSha256 ?? entry.source?.treeSha256;

/**
 * Whether a logged run or proof still holds for the checked source: its test (the case and its file's shared code) and
 * the code it tests are what they were when the mutant ran. One recorded without those hashes holds only on its own tree.
 */
function stillHolds(entry, view) {
  if (!entry.testSha256 || !entry.targetSha256) return recordedTree(entry) === view.treeSha256;
  return view.fileHash(entry.target) === entry.targetSha256 && view.testHash(entry.path, entry.case) === entry.testSha256;
}

/** The turn and grant a test was written or changed under; a review-fix turn records its own. */
function authoringRecord(worktree, { request, grant, authoring }) {
  if (authoring) return authoring;
  oneOf(grant, GRANTS, "grant must be pull-request, tests-required or repair");
  const requestId = request ?? activeTurn(worktree);
  if (typeof requestId !== "string" || !requestId.trim()) throw new Error("the test-authoring record needs the turn: run inside a writer turn or pass --request <id>");
  return { requestId: requestId.trim(), grant, at: new Date().toISOString() };
}

/** A mutant is one edit checked by one case. Its name is a label, so a later run of the same edit under a new name supersedes the earlier one. */
const mutantKey = (entry) => JSON.stringify([entry.path, entry.case, entry.target, ...editHashes(entry)]);

/** The hashes of an entry's own find and replace text; the recorded ones serve only an entry that has no text. */
function editHashes({ find, replace, findSha256, replaceSha256 }) {
  return [typeof find === "string" ? sha256(find) : findSha256, typeof replace === "string" ? sha256(replace) : replaceSha256];
}

/** Test support can be the code under test when it is part of the session's own diff. */
function changedTestSupport(worktree, target, recordedBase = readSessionRecord(worktree)?.baseCommit) {
  if (!recordedBase) return false;
  const base = git(worktree, ["merge-base", "--", "HEAD", recordedBase]);
  return changedFiles(worktree, base, null, target).files.includes(target);
}

/** A story may be named by its export, configured label, or runtime display name. */
function storyCaseNames(source, name) {
  return registeredStoryNames(source).flatMap((exportName) => {
    const [label] = registeredStoryNames(source, [exportName], true);
    if (!label) return [];
    const title = label === exportName ? label
      .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ") : label;
    return [exportName, title].includes(name) ? [title] : [];
  });
}

/** Resolve the exact files, edit and command shared by local runs, detached runs and imports. */
function mutationInputs(worktree, { path: testPath, case: caseName, target, mutation, find, replace, command, candidate }, detached) {
  const file = repoPath(testPath, "path");
  const code = repoPath(target, "target");
  const story = STORY_FILE.test(file);
  if (!story && !isTestFile(file) && !isCollectedTestFile(file)) throw new Error(`${file} is not a test file`);
  if (code === file || STORY_FILE.test(code) || isCollectedTestFile(code) || isSnapshot(code)
      || (!story && isTestFile(code) && !changedTestSupport(worktree, code, detached?.base))) {
    throw new Error("mutate the code under test, not the test; test support is eligible only when changed in this session");
  }
  if (candidate !== undefined && (typeof candidate !== "string" || !/^(?:absence|responsive|layout|value):.+:\d+(?::\d+)?$/.test(candidate))) {
    throw new Error("candidate must name a test-integrity assertion");
  }
  if (candidate !== undefined && !candidate.slice(candidate.indexOf(":") + 1).startsWith(`${file}:`)) {
    throw new Error("candidate must name its test path");
  }
  const named = { case: required(caseName, "case"), mutation: required(mutation, "mutation"), command: required(command ?? (story ? storyTestCommand(worktree, detached?.head, file) : null), "command") };
  if (typeof find !== "string" || !find || typeof replace !== "string" || find === replace) throw new Error("find and replace must be different, non-empty text");
  const read = (name) => detached ? committedFile(worktree, detached.head, name) : readFileSync(path.join(worktree, name));
  const testSource = read(file).toString("utf8");
  const runtimeTitle = story ? storyCaseNames(testSource, named.case)[0] : canonicalCaseTitle(file, testSource, named.case);
  const caseSha256 = caseHash(file, testSource, named.case);
  if (!runtimeTitle || caseSha256 === null) throw new Error(`${file} has no case named "${named.case}"`);
  const original = read(code);
  if (original.toString("utf8").split(find).length !== 2) throw new Error(`the find text must occur exactly once in ${code}`);
  // A case run once per row is proven as a whole: its failing run cannot name the row the mutant broke.
  const hashes = { caseSha256, testSha256: testHash(file, testSource, named.case), targetSha256: sha256(original),
    ...(parameterizedCase(file, testSource, named.case) ? { parameterized: true } : {}) };
  return { identity: { path: file, ...named, target: code, find, replace, ...(candidate === undefined ? {} : { candidate }) }, hashes, original, runtimeTitle, titles: story ? [] : caseTitles(file, testSource) };
}

/** Require the failed story's reporter row; a command filter alone is not execution evidence. */
function provedCaseFailure(output, identity, title, siblings) {
  if (!STORY_FILE.test(identity.path)) return caseFailed(output, title, identity.command, siblings);
  return vitestEvidence(output).cases.some(row => {
    const file = row.file.replace(/^\.\//, "");
    return row.status === "failed"
      && (row.title === title || row.name === title || row.name.endsWith(` > ${title}`))
      && (file === identity.path || file.endsWith(`/${identity.path}`) || identity.path.endsWith(`/${file}`));
  });
}

/** Run and restore one named mutant. Both runners produce the same log and proof entries. */
function runMutant(worktree, spec, detached) {
  const { identity, hashes, original, runtimeTitle, titles } = mutationInputs(worktree, spec, detached);
  const { case: name, command, find, replace, target } = identity;
  const authoring = authoringRecord(worktree, spec);
  const targetFile = path.join(worktree, target);
  const source = sourceIdentity(worktree);
  const execution = detached?.desktop ?? command;
  let mutated = detached?.previous;
  if (!mutated) {
    try {
      writeSource(targetFile, original.toString("utf8").replace(find, () => replace), detached?.actor);
      mutated = runShell(worktree, execution, spec.timeoutSeconds, detached?.actor);
    } finally { writeSource(targetFile, original, detached?.actor); }
  }
  if (!readFileSync(targetFile).equals(original)) throw new Error(`${target} was not restored`);
  if (detached?.save) {
    if (!sameSource(source, sourceIdentity(worktree))) throw new Error("the worktree source changed while the mutation ran");
    detached.save(mutated);
    return null;
  }
  const restored = runShell(worktree, execution, spec.timeoutSeconds, detached?.actor);
  if (!sameSource(source, sourceIdentity(worktree))) throw new Error("the worktree source changed while the mutation ran");
  const onlyOne = output => /(?:^|\n)Running 1 test using /m.test(output);
  const restoredPass = restored.exitCode === 0 && (!detached?.desktop ||
    (onlyOne(restored.output) && /^\s*1 passed\b/m.test(restored.output)));
  const failedCase = (!detached?.desktop || onlyOne(mutated.output)) && provedCaseFailure(mutated.output, identity, runtimeTitle, titles);
  const restoredExit = restoredPass ? 0 : restored.exitCode || 1;
  const restoredOutputSha256 = detached?.desktop ? sha256(restored.output) : null;
  const desktopWitness = restoredOutputSha256 ? { restoredOutputSha256, observedRestore: tail(restored.output) } : {};
  const outcome = !restoredPass ? "restore-failed" : mutated.exitCode === 0 ? "survived" : failedCase ? "killed" : "unattributed";
  detached?.observe?.({ mutated, restored, identity, original, runtimeTitle });
  const run = { ...identity, findSha256: sha256(find),
    replaceSha256: sha256(replace), treeSha256: source.treeSha256, outcome, mutatedExit: mutated.exitCode, restoredExit,
    ...desktopWitness,
    outputSha256: sha256(mutated.output), ...hashes, authoring, ranAt: new Date().toISOString() };
  if (!detached) update(worktree, (receipt) => { receipt.mutationLog = [...receipt.mutationLog, run]; });
  const entry = { ...identity, mutatedExit: mutated.exitCode, observedFailure: tail(mutated.output),
    outputSha256: run.outputSha256, restoredPass, ...desktopWitness, ...hashes, authoring, source, recordedAt: run.ranAt };
  return { outcome, entry, run, restoredExit };
}

/** Record an assertion's actual runner outputs in the exact proof checkout. */
export function recordValueProof(worktree, binding, { candidate, ...spec }) {
  proofSession(worktree, binding);
  const kind = required(candidate, "candidate").split(":")[0];
  if (!(kind === "value" || STORY_FILE.test(spec.path) && ["absence", "layout", "responsive"].includes(kind))
      || !candidate.startsWith(`${kind}:${spec.path}:`)) throw new Error("the assertion candidate must name its test path");
  let raw;
  const proof = runMutant(worktree, spec, { head: binding.head, observe({ mutated, restored, identity, original, runtimeTitle }) {
    raw = { candidate, head: binding.head, command: identity.command, target: identity.target, ...(STORY_FILE.test(spec.path) ? { case: runtimeTitle } : {}),
      mutationEdit: { old: identity.find, new: identity.replace }, beforeSha256: sha256(original),
      mutatedSha256: sha256(original.toString("utf8").replace(identity.find, () => identity.replace)),
      mutationExit: mutated.exitCode, restoredExit: restored.exitCode, mutationOutput: mutated.output, restoredOutput: restored.output };
  } });
  if (proof.outcome !== "killed") throw new Error(`value proof ${proof.outcome}`);
  proofSession(worktree, binding);
  const bytes = JSON.stringify(raw);
  const hash = sha256(bytes);
  const name = `vibe-value-${hash}.json`;
  update(worktree, receipt => {
    const file = path.join(absoluteGitDir(worktree), name);
    if (!existsSync(file)) writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
    else if (!lstatSync(file).isFile() || sha256(readFileSync(file)) !== hash) throw new Error("existing value receipt differs");
    receipt.values = { ...receipt.values, [name]: hash };
  });
  return { rawReceipt: name, rawReceiptSha256: hash, restoredOutputSha256: sha256(raw.restoredOutput),
    mutationOutputSha256: sha256(raw.mutationOutput), mutationExit: raw.mutationExit };
}

/** Export only records captured at the bound proof commit and tree. */
export function exportRunnerEvidence(worktree, binding) {
  proofSession(worktree, binding);
  const receipt = readProofReceipt(worktree);
  const values = Object.entries(receipt.values ?? {}).flatMap(([file, hash]) => {
    const bytes = readFileSync(path.join(absoluteGitDir(worktree), file), "utf8");
    return JSON.parse(bytes).head === binding.head ? [{ file, hash, bytes }] : [];
  });
  const source = committedSourceIdentity(worktree, binding.head);
  const bundle = { version: 1, binding, values, commands: receipt.commands.filter(row => sameSource(row.source, source)) };
  return { ...bundle, sha256: sha256(JSON.stringify(bundle)) };
}

/** Import raw value receipts and operator command runs using the same exact lead binding as mutations. */
export function importRunnerEvidence(worktree, artifact) {
  const binding = exportProofSession(worktree);
  const { sha256: checksum, ...bundle } = artifact ?? {};
  checkFields(bundle.binding, binding, "runner proof binding mismatch");
  if (bundle.version !== 1 || checksum !== sha256(JSON.stringify(bundle)) ||
      !Array.isArray(bundle.commands) || !Array.isArray(bundle.values)) throw new Error("runner proof bundle is invalid");
  const source = committedSourceIdentity(worktree, binding.head);
  for (const row of bundle.commands) {
    if (!sameSource(row.source, source) || typeof row.command !== "string" || typeof row.output !== "string" ||
        !Number.isInteger(row.exitCode) || !/^[a-f0-9]{64}$/.test(row.outputSha256) ||
        (row.output.length < OUTPUT_TAIL && sha256(row.output) !== row.outputSha256)) {
      throw new Error("command run does not match the proof checkout");
    }
  }
  for (const { file, hash, bytes } of bundle.values) {
    if (!/^[a-f0-9]{64}$/.test(hash) || file !== `vibe-value-${hash}.json` || sha256(bytes) !== hash ||
        JSON.parse(bytes).head !== binding.head) throw new Error("value receipt does not match the proof checkout");
  }
  update(worktree, receipt => {
    for (const { file, hash, bytes } of bundle.values) {
      const dest = path.join(absoluteGitDir(worktree), file);
      if (existsSync(dest)) {
        if (!lstatSync(dest).isFile() || sha256(readFileSync(dest)) !== hash) throw new Error("existing value receipt differs");
      } else writeFileSync(dest, bytes, { mode: 0o600, flag: "wx" });
      receipt.values = { ...receipt.values, [file]: hash };
    }
    const commands = new Map([...receipt.commands, ...bundle.commands.map(row => ({ ...row, imported: true }))].map(row => [row.command, row]));
    receipt.commands = [...commands.values()];
  });
  return { commands: bundle.commands.length, values: bundle.values.length };
}

/** Keep old case-wide receipts and one current receipt for each named assertion. */
function replaceProof(receipt, entry) {
  receipt.mutations = [...receipt.mutations.filter((saved) =>
    saved.path !== entry.path || saved.case !== entry.case || saved.candidate !== entry.candidate), entry];
}

function storeProof(worktree, entry) {
  update(worktree, (receipt) => replaceProof(receipt, entry));
  return entry;
}

/**
 * Apply a named mutation to the code under test, see the test fail, restore it and see it pass; record the proof with
 * the case's text hash and its test-authoring record. Every run is appended to the mutation log, a surviving one too.
 */
export function recordMutationProof(worktree, spec) {
  const { outcome, entry, restoredExit } = runMutant(worktree, spec);
  if (outcome === "restore-failed") throw new Error(`the test does not pass once the mutation is restored (exit ${restoredExit})`);
  if (outcome === "survived") throw new Error(`the test did not fail under the mutation "${entry.mutation}"; choose a mutation the test exists to catch`);
  if (outcome === "unattributed") throw new Error(`the failing run does not name the case "${entry.case}"; run a command that runs that test`);
  return storeProof(worktree, entry);
}

function mutationManifest(manifest) {
  const { cases, base, offset = 0 } = manifest ?? {};
  if (!Array.isArray(cases) || !cases.length || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(offset + cases.length)) throw new Error("mutation manifest needs cases and a valid offset");
  if (base !== undefined && !/^[a-f0-9]{40}$/.test(base)) throw new Error("mutation manifest base must be an exact commit");
  return { base, offset, cases: cases.map((spec) => {
    const { path, case: name, target, mutation, find, replace, command, candidate, grant, requestId, timeoutSeconds } = spec ?? {};
    if (timeoutSeconds !== undefined && (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0)) {
      throw new Error("mutation timeoutSeconds must be a positive integer");
    }
    return { path, case: name, target, mutation, find, replace, command, candidate, grant, request: required(requestId, "mutation requestId"), timeoutSeconds };
  }) };
}

function checkFields(actual, expected, label) {
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(actual?.[key], value)) throw new Error(`${label}: ${key} differs`);
  }
  if (Object.keys(actual).length !== Object.keys(expected).length) throw new Error(`${label}: unexpected fields`);
}

const intactBatch = ({ sha256: checksum, ...batch }) => checksum === sha256(JSON.stringify(batch));

/**
 * A cloud record as its run wrote it. The publication's filter can take the manifest's own words for a secret; those are
 * put back, and the checksum shows whether anything else was removed.
 */
function publishedBatch(artifact, { cases }) {
  if (!artifact || intactBatch(artifact) || !JSON.stringify(artifact).includes(REDACTED)) return artifact;
  const known = cases.flatMap(({ path: file, case: name, target, mutation, find, replace, command }) => [file, name, target, mutation, find, replace, command])
    .filter((text) => typeof text === "string" && redactLines(text) !== text).sort((a, b) => b.length - a.length);
  const restored = JSON.parse(JSON.stringify(artifact), (_key, value) =>
    typeof value === "string" ? known.reduce((text, own) => text.replaceAll(redactLines(own), () => own), value) : value);
  if (!intactBatch(restored)) throw new Error("the mutation proof record had a secret removed when it was published, so its checksums no longer match and it can't be imported");
  return restored;
}

/** Check against independently supplied case inputs and the worktree's immutable files before accepting any entries. */
function checkedMutationBatch(worktree, artifact, binding, manifest) {
  const { sha256: checksum, ...batch } = publishedBatch(artifact, manifest) ?? {};
  const { version, binding: recorded, offset, mutationLog, proofs } = batch;
  checkFields(recorded, binding, "mutation proof binding mismatch");
  if (version !== 1 || !Array.isArray(mutationLog) || !Array.isArray(proofs)
      || !mutationLog.length || mutationLog.length !== proofs.length || !Number.isSafeInteger(offset)
      || offset < manifest.offset || offset + mutationLog.length > manifest.offset + manifest.cases.length) {
    throw new Error("mutation proof has an invalid version or case range");
  }
  const source = committedSourceIdentity(worktree, binding.head);
  for (const [i, run] of mutationLog.entries()) {
    const index = offset + i;
    const spec = manifest.cases[index - manifest.offset];
    const { identity, hashes: current, runtimeTitle, titles } = mutationInputs(worktree, spec, { head: binding.head, base: manifest.base });
    const label = `tampered mutation entry ${index + 1} (${identity.case})`;
    // A checkpoint written before proofs carried the parameterized mark has none; one that has it must match.
    const hashes = Object.hasOwn(run ?? {}, "parameterized") ? current
      : Object.fromEntries(Object.entries(current).filter(([key]) => key !== "parameterized"));
    const { mutatedExit, restoredExit, outcome, outputSha256, restoredOutputSha256, observedRestore, ranAt } = run ?? {};
    if (![mutatedExit, restoredExit].every((exit) => Number.isInteger(exit) && exit >= 0 && exit <= 255)
        || !/^[a-f0-9]{64}$/.test(outputSha256) || !Number.isFinite(Date.parse(ranAt))) {
      throw new Error(`${label}: malformed result`);
    }
    const desktop = /^pnpm --dir \S+ test:e2e(?: |$)/.test(identity.command);
    if ((desktop || restoredOutputSha256 !== undefined) && (!/^[a-f0-9]{64}$/.test(restoredOutputSha256) ||
        typeof observedRestore !== "string" || observedRestore.length > OUTPUT_TAIL ||
        (observedRestore.length < OUTPUT_TAIL && sha256(observedRestore) !== restoredOutputSha256) ||
        (restoredExit === 0 && !/^\s*1 passed\b/m.test(observedRestore)))) {
      throw new Error(`${label}: malformed restored output hash`);
    }
    const restoredWitness = restoredOutputSha256 ? { restoredOutputSha256, observedRestore } : {};
    const outcomes = restoredExit ? ["restore-failed"] : mutatedExit ? ["killed", "unattributed"] : ["survived"];
    if (!outcomes.includes(outcome)) throw new Error(`${label}: outcome differs from exit codes`);
    const at = run.authoring?.at;
    if (!Number.isFinite(Date.parse(at))) throw new Error(`${label}: malformed authoring time`);
    const authoring = { ...authoringRecord(worktree, spec), at };
    checkFields(run, { ...identity, ...hashes, findSha256: sha256(identity.find), replaceSha256: sha256(identity.replace),
      treeSha256: source.treeSha256, outcome, mutatedExit, restoredExit, outputSha256, ...restoredWitness, authoring, ranAt }, label);
    const proof = proofs[i];
    if (outcome === "killed") {
      const observedFailure = proof?.observedFailure;
      if (typeof observedFailure !== "string" || !observedFailure || observedFailure.length > OUTPUT_TAIL) {
        throw new Error(`${label}: malformed failure evidence`);
      }
      if (observedFailure.length < OUTPUT_TAIL
          && (sha256(observedFailure) !== outputSha256 || !provedCaseFailure(observedFailure, identity, runtimeTitle, titles))) {
        throw new Error(`${label}: failure evidence differs`);
      }
      checkFields(proof, { ...identity, ...hashes, mutatedExit, observedFailure, outputSha256, restoredPass: true, ...restoredWitness,
        authoring, source, recordedAt: ranAt }, label);
    } else if (proof !== null) throw new Error(`${label}: only killed runs can carry proofs`);
  }
  if (checksum !== sha256(JSON.stringify(batch))) throw new Error("tampered mutation artifact: checksum differs");
  return batch;
}

function checkpointMutationBatch(file, batch) {
  const artifact = { ...batch, sha256: sha256(JSON.stringify(batch)) };
  if (file) writeAtomic(file, artifact, { createParent: false });
  return artifact;
}

/** Run a shard in a clean proof worktree, checkpointing completed cases for a bounded slot's next invocation. */
export function runDetachedMutations(worktree, binding, requested, out, { desktop, actor, phase } = {}) {
  return withProofLock(receiptPath(worktree), () => runDetachedShard(worktree, binding, requested, out, desktop, actor, phase));
}

function runDetachedShard(worktree, binding, requested, out, desktop, actor, phase) {
  proofSession(worktree, binding);
  const manifest = mutationManifest(requested);
  const { offset, cases, base } = manifest;
  if (phase && (!desktop || cases.length !== 1 || !out)) throw new Error("a Desktop phase requires one exact case and a private checkpoint");
  let batch = { version: 1, binding, offset, mutationLog: [], proofs: [] };
  if (out) {
    const directory = realpathSync(path.dirname(out));
    const relative = path.relative(realpathSync(worktree), directory);
    if (relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
      throw new Error("the mutation checkpoint must be outside the proof worktree");
    }
    if (existsSync(out)) {
      batch = checkedMutationBatch(worktree, JSON.parse(readFileSync(out, "utf8")), binding, manifest);
      if (batch.offset !== offset) throw new Error("mutation checkpoint starts at a different case offset");
    }
  }
  for (const spec of cases.slice(batch.mutationLog.length)) {
    const previous = phase?.previous;
    if (previous && (!Number.isInteger(previous.exitCode) || typeof previous.output !== "string")) {
      throw new Error("invalid private Desktop mutant result");
    }
    const result = runMutant(worktree, spec, { head: binding.head, base, desktop, actor, previous, save: phase?.save });
    proofSession(worktree, binding);
    if (phase?.save) return null;
    const { run, entry } = result;
    batch.mutationLog.push(run);
    batch.proofs.push(run.outcome === "killed" ? entry : null);
    if (out) checkpointMutationBatch(out, batch);
  }
  return checkpointMutationBatch(null, batch);
}

/** The one-case record a cloud lane returned as `line`, checked as an import checks it, with its outcome. */
export function checkPublishedMutation(worktree, line, { binding, case: spec, offset, base }) {
  if (line === null) throw new Error("the run returned no complete mutation proof record");
  let artifact;
  try { artifact = JSON.parse(line); }
  catch { throw new Error("the returned mutation proof record is not readable JSON, so it can't be imported"); }
  const batch = checkedMutationBatch(worktree, artifact, binding, mutationManifest({ cases: [spec], offset, base }));
  return { artifact: checkpointMutationBatch(null, batch), outcome: batch.mutationLog[0].outcome };
}

/** Import a verified shard atomically. A repeated import leaves both the log and current proofs as they were. */
export function importMutationBatch(worktree, artifact, requested) {
  const binding = exportProofSession(worktree);
  const recorded = artifact?.binding;
  if (recorded?.sessionId === binding.sessionId && recorded.head !== binding.head) {
    throw new Error("stale mutation proof: lead commit differs");
  }
  const manifest = mutationManifest(requested);
  if (manifest.base !== undefined && manifest.base !== readSessionRecord(worktree)?.baseCommit) {
    throw new Error("mutation manifest base differs from the lead session's base");
  }
  const { mutationLog, proofs } = checkedMutationBatch(worktree, artifact, binding, manifest);
  let imported = 0;
  update(worktree, (receipt) => {
    checkFields(exportProofSession(worktree), binding, "stale mutation proof: lead source changed during import");
    const latest = new Map(receipt.mutationLog.map((run) => [mutantKey(run), run]));
    for (const [i, run] of mutationLog.entries()) {
      if (receipt.mutationLog.some(saved => isDeepStrictEqual(saved, run))) continue;
      const key = mutantKey(run);
      if (Date.parse(latest.get(key)?.ranAt) > Date.parse(run.ranAt)) {
        throw new Error(`stale mutation entry: a newer run of "${run.mutation}" is already recorded`);
      }
      receipt.mutationLog.push(run);
      if (proofs[i]) replaceProof(receipt, proofs[i]);
      latest.set(key, run);
      imported++;
    }
  });
  return { imported };
}

/**
 * Whether a run belongs with its case's stored proof: the same test, and the same code when both mutate one file. Any
 * other run was superseded (proved again on later code, older case text). Without the hashes they must share a tree.
 */
function runsWithProof(run, proof) {
  if (!run.testSha256 || !proof.testSha256) return recordedTree(run) === recordedTree(proof);
  return run.testSha256 === proof.testSha256 && (run.target !== proof.target || run.targetSha256 === proof.targetSha256);
}

/**
 * Rerun every recorded command, and every expired mutant of each proved case (survivors and extra mutants included), on the
 * current source, so the proofs and a table's mutant inventory hold for it. A changed outcome is reported. A case whose
 * text changed since its proof (a review-fix change) is never re-bound: it needs a new mutation proof. A mutant whose latest
 * run that holds did not pass once restored is rerun too, whether or not its case is proved. A stored proof
 * whose case no longer exists (renamed or removed) proves nothing and is retired, so its runs leave the inventory.
 */
export function refreshProofs(worktree) {
  const receipt = readProofReceipt(worktree);
  const problems = [];
  const exists = (proof) => { try { return caseHash(proof.path, readFileSync(path.join(worktree, proof.path), "utf8"), proof.case) !== null; } catch { return false; } };
  if (!receipt.mutations.every(exists)) update(worktree, (saved) => { saved.mutations = saved.mutations.filter(exists); });
  receipt.mutations = receipt.mutations.filter(exists);
  for (const entry of receipt.commands) if (!entry.imported) recordCommandRun(worktree, { command: entry.command });
  const proofs = Map.groupBy(receipt.mutations, proof => JSON.stringify([proof.path, proof.case]));
  const view = sourceView(worktree, null, sourceIdentity(worktree));
  const held = heldRuns(receipt, view);
  const rerun = receipt.mutationLog.filter((run) => {
    const own = proofs.get(JSON.stringify([run.path, run.case])) ?? [];
    return own.some(proof => runsWithProof(run, proof)) || (run.restoredExit !== 0 && held.get(mutantKey(run)) === run);
  });
  const latest = new Map(rerun.map((run) => [mutantKey(run), run]));
  // A run that did not pass once restored has no outcome to compare with.
  const settled = new Map(rerun.filter((run) => run.restoredExit === 0).map((run) => [mutantKey(run), run.outcome]));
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
    const matching = receipt.mutations.filter(entry => mutantKey(entry) === mutantKey(run));
    if (stillHolds(run, view) && run.restoredExit === 0 && matching.every(proof => loggedProof(receipt, proof, view))) continue;
    try {
      const result = runMutant(worktree, run);
      const before = settled.get(mutantKey(run)) ?? result.outcome;
      if (result.restoredExit !== 0) problems.push(`${label}: mutant "${run.mutation}": the test does not pass once the mutation is restored (exit ${result.restoredExit})`);
      else if (result.outcome !== before) problems.push(`${label}: mutant "${run.mutation}" was ${before} and is now ${result.outcome}`);
      else if (matching.length && result.outcome !== "killed") problems.push(`${label}: mutant "${run.mutation}" is ${result.outcome}, so it proves nothing; record a new mutation proof`);
      else for (const { candidate } of matching) storeProof(worktree, { ...result.entry, ...(candidate === undefined ? { candidate: undefined } : { candidate }) });
    } catch (error) { problems.push(`${label}: ${error.message}`); }
  }
  return { ...readProofReceipt(worktree), problems };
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

/** One file's bytes at `head`, or in the worktree; throws when it is not there. */
function sourceBytes(worktree, head, file) {
  return head ? execFileSync("git", ["-C", worktree, "show", `${head}:${file}`], { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], ...gitOwner() })
    : readFileSync(path.join(worktree, file));
}

/** Files changed against `base` (at `head`, or in the worktree with its untracked files), deletions left out, with a reader for each. */
function changedFiles(worktree, base, head, file) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...gitOwner() });
  const range = head ? [base, head] : [base];
  const scope = file ? ["--", `:(literal)${file}`] : [];
  const entries = git("diff", "--name-status", "-z", "--no-renames", ...range, ...scope).split("\0").filter(Boolean);
  const tracked = [];
  for (let index = 0; index < entries.length; index += 2) if (entries[index] !== "D") tracked.push(entries[index + 1]);
  const untracked = head ? [] : git("ls-files", "--others", "--exclude-standard", "-z", ...scope).split("\0").filter(Boolean);
  return { git, range, files: [...tracked, ...untracked], untracked, read: (file) => sourceBytes(worktree, head, file).toString("utf8") };
}

/** Changed test files against `base` with their changed line numbers and source, at `head` or in the worktree. */
function changedTests(worktree, base, head) {
  const { git, range, files, untracked, read } = changedFiles(worktree, base, head);
  const tests = files.filter(isCollectedTestFile);
  const hunks = tests.length ? addedLineNumbers(git("diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ...range, "--", ...tests)) : new Map();
  return tests.map((file) => {
    const source = read(file);
    const all = { added: source.split("\n").map((_, index) => index + 1), deleted: [] };
    return { file, source, untracked: untracked.includes(file), ...(untracked.includes(file) ? all : hunks.get(file) ?? { added: [], deleted: [] }) };
  });
}

const hasEditText = ({ find, replace }) => typeof find === "string" && typeof replace === "string";
// An old-format run has neither text.
const readableEdit = (run) => hasEditText(run) || (run.find === undefined && run.replace === undefined);

/**
 * Whether a recorded proof is exactly a killed run in the mutation log that passed once restored: same mutant, tree, test
 * and code hashes, authoring record, exit and output. A later run of that mutant that still holds supersedes it, so the
 * latest must be killed and pass once restored too.
 */
function loggedProof(receipt, proof, view) {
  if (!hasEditText(proof)) return false;
  const latest = receipt.mutationLog.filter((run) => mutantKey(run) === mutantKey(proof) && stillHolds(run, view)).at(-1);
  return latest?.outcome === "killed" && latest.restoredExit === 0 && receipt.mutationLog.some((run) => run.path === proof.path && run.case === proof.case && run.target === proof.target && readableEdit(run)
    && isDeepStrictEqual([run.findSha256, run.replaceSha256], editHashes(run)) && run.mutation === proof.mutation && run.findSha256 === sha256(proof.find) && run.replaceSha256 === sha256(proof.replace)
    && run.caseSha256 === proof.caseSha256 && run.testSha256 === proof.testSha256 && run.targetSha256 === proof.targetSha256
    && isDeepStrictEqual(run.authoring, proof.authoring)
    && run.treeSha256 === proof.source?.treeSha256 && run.outcome === "killed" && run.restoredExit === 0 && run.mutatedExit === proof.mutatedExit && run.outputSha256 === proof.outputSha256);
}

// The rendered classes whose verifier proof may stand in. A value candidate asserts a plain value, so its case needs its own mutation proof.
const SUBSTITUTE_CLASSES = new Set(["responsive", "absence", "layout"]);

/**
 * Whether the verifier's test-integrity proof stands in for a case's mutation proof: only for a responsive, absence or
 * layout candidate recomputed from the diff, accepted by the verifier's own check and committed on this tree.
 */
function integritySubstitute(worktree, head, changed, runs, current) {
  const proofs = Array.isArray(runs?.testIntegrityProofs) ? runs.testIntegrityProofs : [];
  if (!proofs.length) return () => false;
  const files = changed.map(({ file, source, added }) => ({ path: file, status: "M", added: added.map((line) => ({ line, text: source.split("\n")[line - 1] ?? "" })) }));
  const sources = new Map(changed.map(({ file, source }) => [file, source]));
  // The class of a candidate depends on what its test imports, so unchanged files are read as the verifier's check reads them.
  const read = (file) => {
    if (!sources.has(file)) try { sources.set(file, sourceBytes(worktree, head, file).toString("utf8")); } catch { sources.set(file, null); }
    return sources.get(file);
  };
  const candidates = testIntegrityCandidates(files, read);
  const prefixes = candidates.map((item) => `${item.id}:`);
  return (file, name) => candidates.some((item) => {
    const own = proofs.filter((proof) => proof?.candidate === item.id);
    if (!SUBSTITUTE_CLASSES.has(item.kind) || item.path !== file || item.case !== name || own.length !== 1) return false;
    let tree = null;
    try { tree = committedSourceIdentity(worktree, own[0].commit).treeSha256; } catch { /* Not a commit here. */ }
    return tree === current.treeSha256 && testIntegrityProblems({ testIntegrityProofs: own }, files.filter((entry) => entry.path === file), read,
      own[0].commit, absoluteGitDir(worktree)).every((problem) => !problem.startsWith(`${item.id}:`) && prefixes.some((prefix) => problem.startsWith(prefix)));
  });
}

function testProofProblems(worktree, base, head, receipt, current, runs, view, snapshots, rulingId) {
  const changed = changedTests(worktree, base, head);
  const exempt = proofExemptions(worktree, { snapshots, head, tests: changed });
  const substitutes = integritySubstitute(worktree, head, changed, runs, current);
  const holds = (proof) => stillHolds(proof, view) && proof.mutatedExit !== 0 && proof.restoredPass === true;
  const authored = (proof) => proof.authoring?.requestId && GRANTS.has(proof.authoring.grant);
  const expired = (label, proof) => `${label}: its mutation proof no longer holds: its test file's shared code or ${proof.target} changed, or it has no hashes of them (proof-receipts.mjs refresh)`;
  const checkedHead = head ?? current.head;
  const exactCommit = checkedHead && committedSourceIdentity(worktree, checkedHead).treeSha256 === current.treeSha256;
  const cloudCases = new Set((receipt.cloudReverts ?? []).filter(proof => exactCommit && proof.head === checkedHead)
    .map(proof => JSON.stringify([proof.path, proof.case])));
  const problems = [];
  const desktopPrefix = rulingId ? providerDataOr(sessionBinding(worktree), "recipes", "prEvidence", {})?.desktopSpecs : null;
  for (const { file, source, added, deleted } of changed) {
    if (desktopProofLeftByRuling(runs, desktopPrefix, rulingId, file)) continue;
    const changes = changedTestCases(file, source, added, deleted);
    if (!changes) {
      if (!exempt.file(file)) problems.push(unreadableTest(file));
      continue;
    }
    const { cases, fileLevel } = changes;
    for (const name of cases) {
      const exemption = exempt.testCase(file, source, name);
      if (outsideCutoff(exemption) || substitutes(file, name) || cloudCases.has(JSON.stringify([file, name]))) continue;
      const candidates = receipt.mutations.filter(entry => entry.path === file && canonicalCaseTitle(file, source, entry.case) === name);
      const proof = candidates.find(entry => holds(entry) && authored(entry) && loggedProof(receipt, entry, view)) ?? candidates.at(-1);
      const label = `test ${file} case "${name}"`;
      if (exemption === ProofExemption.Passed) {
        if (proof && !holds(proof)) problems.push(expired(label, proof));
        continue;
      }
      if (proof && proof.caseSha256 !== caseHash(file, source, name)) problems.push(`${label} changed since its mutation proof; record a new one (proof-receipts.mjs mutation)`);
      else if (!proof) problems.push(`${label} has no mutation proof (proof-receipts.mjs mutation)`);
      else if (!holds(proof)) problems.push(expired(label, proof));
      else if (!authored(proof)) problems.push(`${label}: its mutation proof has no test-authoring record (turn and grant)`);
      else if (!loggedProof(receipt, proof, view)) problems.push(`${label}: its proof (mutant "${proof.mutation}") does not match the mutation log; record it again (proof-receipts.mjs mutation)`);
    }
    if (!fileLevel || cases.length) continue;
    const exemption = exempt.fileLevel(file, source);
    const fileProofs = receipt.mutations.filter((proof) => proof.path === file);
    if (outsideCutoff(exemption) || (exemption === ProofExemption.Passed && !fileProofs.length)) continue;
    if (exemption === ProofExemption.Passed ? !fileProofs.some(holds) : !fileProofs.some((proof) => holds(proof) && authored(proof) && loggedProof(receipt, proof, view))) {
      problems.push(`test ${file} changed outside any case and has no mutation proof that still holds with its test-authoring record (proof-receipts.mjs mutation)`);
    }
  }
  return problems;
}

/** The latest logged run of each mutant that still holds, whatever tree it ran on. */
function heldRuns(receipt, view) {
  return new Map(receipt.mutationLog.filter((run) => stillHolds(run, view)).map((run) => [mutantKey(run), run]));
}

/**
 * The held runs keyed by the test file, case and mutation name a table row gives, with a problem for each name that two
 * different mutants of one case share and each run that did not pass once restored, which shows nothing about its mutant.
 */
function inventoryRuns(receipt, view) {
  const runs = new Map();
  const problems = new Set();
  for (const run of heldRuns(receipt, view).values()) {
    if (run.restoredExit !== 0) problems.add(`mutant "${run.mutation}" of ${run.path} case "${run.case}" did not pass once restored in its latest run; run it again (proof-receipts.mjs refresh)`);
    const row = JSON.stringify([run.path, run.case, run.mutation]);
    if (runs.has(row)) problems.add(`two different mutants of ${run.path} case "${run.case}" are named "${run.mutation}" in the mutation log; record one of them again under a new name (proof-receipts.mjs mutation)`);
    runs.set(row, run);
  }
  return { runs, problems: [...problems] };
}

/** Whether the table the gate reads is a regular file reached through no symlink, as decision-table-gate.mjs requires. */
const containedFile = (file) => existsSync(file) && lstatSync(file).isFile() && realpathSync(file) === file;

/** Write the session decision table's `## Mutant Inventory` from the mutation log's latest run of each mutant that still holds. */
export function writeMutantInventory(worktree) {
  const current = sourceIdentity(worktree);
  const { runs, problems } = inventoryRuns(readProofReceipt(worktree), sourceView(worktree, null, current));
  if (problems.length) throw new Error(problems.join("\n"));
  const rows = [...runs.values()];
  const table = sessionDecisionTable(realpathSync(worktree));
  mkdirSync(path.dirname(table), { recursive: true });
  if (existsSync(table) && !containedFile(table)) throw new Error(`${path.basename(table)}: decision table is not a contained regular file`);
  const note = `Latest run per mutant that still holds, written on tree ${current.treeSha256.slice(0, 12)} (proof-receipts.mjs inventory).`;
  writeFileSync(table, withMutantInventory(existsSync(table) ? readFileSync(table, "utf8") : "", rows, note));
  return { table, rows: rows.map(({ path: file, case: name, mutation, outcome }) => ({ path: file, case: name, mutation, outcome })) };
}

/** Scope missing inventory runs by the ruling only. A push alone cannot excuse a post-ruling inventory entry. */
function cutoffInventoryCases(worktree, head, snapshots, missing) {
  if (!snapshots.length || !missing.length) return () => false;
  const sources = new Map();
  for (const file of new Set(missing.map((row) => row.path))) {
    if (!isCollectedTestFile(file)) continue;
    try { sources.set(file, sourceBytes(worktree, head, repoPath(file, "test path")).toString("utf8")); }
    catch { /* An unreadable test cannot establish a cutoff exemption. */ }
  }
  const tests = [...sources.keys()].map((file) => ({ file }));
  const exempt = proofExemptions(worktree, { snapshots, head, tests });
  return ({ path: file, case: name }) => {
    const source = sources.get(file);
    if (source === undefined || !outsideCutoff(exempt.testCase(file, source, name))) return false;
    return caseText(file, source, name) !== null;
  };
}

/** Compare the table with the latest runs that still hold, preserving checks on logged outcomes. */
function mutantInventoryProblems(worktree, receipt, view, { head, cutoffSnapshots }) {
  let rows = null;
  try {
    const table = sessionDecisionTable(realpathSync(worktree));
    rows = containedFile(table) ? mutantInventoryRows(readFileSync(table, "utf8")) : null;
  } catch { rows = null; }
  const { runs, problems } = inventoryRuns(receipt, view);
  if (problems.length) return problems;
  if (rows === null) {
    return receipt.mutations.length || runs.size
      ? ["the session decision table has no ## Mutant Inventory section for the mutation log's runs that still hold (proof-receipts.mjs inventory)"] : [];
  }
  const key = (entry) => JSON.stringify([entry.path, entry.case, entry.mutation]);
  const listed = new Set(rows.map(key));
  const outsideScope = cutoffInventoryCases(worktree, head, cutoffSnapshots, rows.filter((row) => !runs.has(key(row))));
  for (const row of rows) {
    const run = runs.get(key(row));
    if (!run) {
      if (!outsideScope(row)) problems.push(`the decision table's mutant inventory lists "${row.mutation}" for ${row.path} case "${row.case}", for which the mutation log has no run that still holds`);
    }
    else if (run.outcome !== row.outcome) problems.push(`the decision table says "${row.mutation}" for ${row.path} case "${row.case}" was ${row.outcome}; the mutation log shows ${run.outcome}`);
  }
  for (const [name, run] of runs) {
    if (!listed.has(name)) problems.push(`the mutation log ran "${run.mutation}" for ${run.path} case "${run.case}" and the run still holds, but the decision table's mutant inventory does not list it`);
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
 * mutation proof. Diff-scoped checks start at the common ancestor with the base
 * branch. With `head` the committed tree is checked. Otherwise the check reads the worktree.
 * `accepted.passed` names heads that already passed the handoff gate.
 */
export function proofGateProblems(worktree, { base, head, bodyText = "", ticketText: suppliedTicket, rulingsText, runs = {}, accepted = {} } = {}) {
  const record = readSessionRecord(worktree);
  const problems = flagKeyProblems(record).map((problem) => `flag keys: ${problem}`);
  const ticket = sessionLiveTicket(record ?? {});
  if (suppliedTicket == null && ticket) problems.push(`the live ticket ${ticket}'s body was not supplied (--ticket <file>); its commands and bug-report signal cannot be checked`);
  const ticketText = suppliedTicket ?? "";
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  const fullHead = head ? git("rev-parse", "--verify", "--end-of-options", `${head}^{commit}`) : null;
  const comparisonBase = git("merge-base", "--", fullHead ?? "HEAD", base);
  const current = fullHead ? committedSourceIdentity(worktree, fullHead) : sourceIdentity(worktree);
  const receipt = readProofReceipt(worktree);
  const signal = BUG_REPORT.test(ticketText) || BUG_SUMMARY.test(record?.summary ?? "");
  const kind = planClassifiesBugFix(worktree) ? "bug-fix" : receipt.kind?.value ?? (signal ? null : "feature");
  if (kind === null) problems.push("the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)");
  const featureProblem = kind === "feature" && signal && receipt.kind ? acceptanceProblem(receipt.kind.accepted, ticket) : null;
  if (featureProblem) problems.push(`the work is recorded as a feature over the ticket's bug-report signal: ${featureProblem} (proof-receipts.mjs accept --for feature)`);
  if (kind === "bug-fix") problems.push(...reproductionProblems(receipt, current, ticketText, ticket));
  problems.push(...commandProblems(receipt, [...found(operatorCommands(bodyText), "body"), ...found(operatorCommands(ticketText), "ticket"),
    ...runbookCommands(worktree, comparisonBase, fullHead)], current, ticket));
  const view = sourceView(worktree, fullHead, current);
  const snapshots = acceptedSnapshots(worktree, { comparisonBase, head: fullHead, ...accepted });
  const cutoffSnapshots = snapshots.filter(({ exemption }) => outsideCutoff(exemption));
  problems.push(...testProofProblems(worktree, comparisonBase, fullHead, receipt, current, runs, view, snapshots,
      targetedTestsRuling(runs, { ticketText, rulingsText }).id),
    ...mutantInventoryProblems(worktree, receipt, view, { head: fullHead, cutoffSnapshots }));
  return problems;
}

/** Each added or changed test at a committed head with no current red proof in the receipts or `runs`, for reports that never refuse. */
export function unprovenTests(worktree, { base, head, runs = {} }) {
  const receipt = readProofReceipt(worktree);
  const current = committedSourceIdentity(worktree, head);
  const snapshots = acceptedSnapshots(worktree, { comparisonBase: base, head, passed: passedGateHeads(worktree) });
  return testProofProblems(worktree, base, head, receipt, current, runs, sourceView(worktree, head, current), snapshots);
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

/** The ticket text the proof gate reads: the session ticket's body and each member ticket's, or null when no ticket file was given. */
export function proofTicketText(ticketFile, memberFiles = []) {
  if (!ticketFile) return null;
  return [ticketFile, ...memberFiles].map((file) => readFileSync(file, "utf8")).join("\n\n");
}

/** The last head that passed the handoff gate, as a list for `accepted.passed`; empty when none is recorded. */
export function passedGateHeads(worktree) {
  const head = readProofReceipt(worktree).gatePassed?.head;
  return typeof head === "string" && /^[a-f0-9]{40}$/.test(head) ? [head] : [];
}

/** Record a passing handoff gate's head, when the source it passed is exactly that commit; otherwise keep the last one. */
export function recordGatePass(worktree, source) {
  let committed = null;
  try { committed = committedSourceIdentity(worktree, source?.head).treeSha256; } catch { return null; }
  if (committed !== source.treeSha256) return null;
  return update(worktree, (receipt) => { receipt.gatePassed = { head: source.head, at: new Date().toISOString() }; }).gatePassed;
}

if (isEntryPoint(import.meta.url)) {
  const [action] = process.argv.slice(2);
  const { values } = parseArgs({ args: process.argv.slice(3), options: { ...Object.fromEntries(["worktree", "kind", "source", "parent", "surface", "data", "steps",
    "parent-evidence", "fix-evidence", "parent-command", "fix-command", "missing", "reason", "by", "run", "timeout", "path", "case", "target", "mutation",
    "find", "replace", "command", "request", "grant", "base", "head", "body", "ticket", "runs", "ruling", "rulings", "for", "in",
    "proof-session", "candidate", "cases", "cases-json", "from", "out"].map((name) => [name, { type: "string" }])),
    member: { type: "string", multiple: true } } });
  try {
    const worktree = required(values.worktree, "--worktree");
    const timeoutSeconds = values.timeout ? Number(values.timeout) : undefined;
    const read = (file) => file ? readFileSync(file, "utf8") : "";
    const manifest = () => {
      if (Boolean(values.cases) === Boolean(values["cases-json"])) throw new Error("name exactly one of --cases or --cases-json");
      return JSON.parse(values.cases ? read(values.cases) : Buffer.from(values["cases-json"], "base64url").toString("utf8"));
    };
    const proofBinding = () => JSON.parse(required(values["proof-session"], "--proof-session"));
    const actions = {
      value: () => recordValueProof(worktree, proofBinding(), { ...values, mutation: values.mutation ?? values.candidate, timeoutSeconds }),
      "export-evidence": () => {
        const artifact = exportRunnerEvidence(worktree, proofBinding());
        writeAtomic(required(values.out, "--out"), artifact, { createParent: false });
        return { commands: artifact.commands.length, values: artifact.values.length };
      },
      "import-evidence": () => importRunnerEvidence(worktree, JSON.parse(read(required(values.from, "--from")))),
      classify: () => classifyWork(worktree, values),
      repro: () => recordReproduction(worktree, { ...values, parentEvidence: values["parent-evidence"], fixEvidence: values["fix-evidence"],
        parentCommand: values["parent-command"], fixCommand: values["fix-command"] }),
      "cannot-reproduce": () => recordCannotReproduce(worktree, values),
      accept: () => (values.for ?? "cannot-reproduce") === "feature" ? acceptFeature(worktree, values)
        : values.for === undefined || values.for === "cannot-reproduce" ? acceptCannotReproduce(worktree, values)
        : (() => { throw new Error("--for must be cannot-reproduce or feature"); })(),
      quoted: () => recordQuotedCommand(worktree, values),
      command: () => recordCommandRun(worktree, { command: values.run, timeoutSeconds }),
      mutation: () => (values["proof-session"] !== undefined
        ? runDetachedMutations(worktree, JSON.parse(values["proof-session"]), manifest(), values.out)
        : recordMutationProof(worktree, { ...values, timeoutSeconds })),
      "import-mutation": () => importMutationBatch(worktree, JSON.parse(read(required(values.from, "--from"))), manifest()),
      refresh: () => refreshProofs(worktree),
      show: () => readProofReceipt(worktree),
      inventory: () => writeMutantInventory(worktree),
      check: () => {
        const problems = proofGateProblems(worktree, { base: required(values.base, "--base"), head: values.head, bodyText: read(values.body),
          ticketText: proofTicketText(values.ticket, values.member ?? []), rulingsText: values.rulings ? read(values.rulings) : undefined, runs: values.runs ? JSON.parse(read(values.runs)) : {},
          accepted: { passed: passedGateHeads(worktree) } });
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
