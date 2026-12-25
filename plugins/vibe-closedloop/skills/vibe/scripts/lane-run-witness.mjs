import { fleetSlotFor } from "../../../lib/vibe/scripts/fleet-slot-classifier.mjs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import { absoluteGitDir, git } from "../../../lib/vibe/scripts/session-record.mjs";
import { sameSource, sourceIdentity, withStableSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { replayedJobStatus, WORKFLOW_WITNESS } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";

import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { LANE_LOG_MAX_BYTES } from "./lane-witness-check.mjs";
import { fleetSlotRefusal } from "../../../lib/vibe/scripts/owned-state.mjs";
export { witnessProblem } from "./lane-witness-check.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { hostPayloadLaunch } from "./displayless-electron.mjs";
import { RUNNER_HOST } from "../../handoff/scripts/e2e-tier.mjs";
import { parseTargetedSpecs, targetedCommand, targetedEnvironmentProblem } from "./lane-targeted-command.mjs";
import { cloudStepAlias } from "./lane-cloud-receipt.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

export const E2E_SELECTION_KEYS = Object.freeze([
  "E2E_CHANGED_SPECS", "E2E_SMOKE_TAG", "E2E_SHARD",
  "DESKTOP_E2E_CHANGED_SPECS", "DESKTOP_E2E_SMOKE_TAG", "DESKTOP_E2E_SHARD",
  "DESKTOP_E2E_SPECS", "DESKTOP_E2E_PROJECTS",
]);

export const PACKAGE_SELECTION_KEYS = Object.freeze(["VITEST_SHARD", "NODE_TEST_SHARD", "AFFECTED_SCRIPT_SUITES"]);

const WHOLE_PACKAGE_COMMAND = /^pnpm (?:turbo run test --filter=\S+ --force|--filter=\S+ test:compatibility)$/u;
const NO_DIFF = createHash("sha256").digest("hex");
const COMMIT = /^[a-f0-9]{40}$/;

/** The actual tested commit, including an external proof commit when the local record names a same-tree head. */
export function laneRunCommit(record) {
  return record?.ranOn ? record.ranOn.proofCommit : record?.head;
}

/** A unique private directory even when multiple lanes start together. */
function witnessDirectory(worktree) {
  const root = path.join(absoluteGitDir(worktree), "vibe-lane-witnesses");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(path.join(root, "run-"));
}

/** The values of the named environment keys this run sees, sorted by key; an unset key is null. */
export function witnessEnvironment(keys, env = process.env) {
  const selectors = [...E2E_SELECTION_KEYS, "E2E_QUARANTINE_TAG"];
  return Object.fromEntries([...new Set([...keys, ...selectors.filter((key) => env[key] !== undefined)])]
    .sort().map((key) => [key, env[key] ?? null]));
}

/** A record's declared environment from `--env KEY=VALUE` or `--env KEY` for a key captured as unset. */
export function declaredEnvironment(pairs) {
  return Object.fromEntries(pairs.map((pair) => {
    const at = pair.indexOf("=");
    const key = at < 0 ? pair : pair.slice(0, at);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid --env key: ${key}`);
    if (at < 0) return [key, null];
    return [pair.slice(0, at), pair.slice(at + 1)];
  }).sort(([left], [right]) => left.localeCompare(right)));
}

/** Runs the lane command in the worktree and keeps its log, source, command, environment and exit code beside the records. */
export function witnessRun(values, source) {
  return witnessedLaneRun(values, source).status ?? 1;
}

/** Execute a local lane and return the evidence the lane recorder can attach directly. */
export function witnessedLaneRun(values, source) {
  const command = values.command.trim();
  const targetedSpecs = values["targeted-specs"] === undefined ? null : parseTargetedSpecs(values["targeted-specs"]);
  const targeted = targetedSpecs && targetedCommand(command, targetedSpecs);
  const selectionProblem = targeted && targetedEnvironmentProblem(process.env);
  if (selectionProblem) throw new Error(selectionProblem);
  const outcomes = values.outcomes && path.resolve(values.outcomes);
  if (outcomes && existsSync(outcomes)) throw new Error(`--outcomes ${outcomes} already exists; move an earlier run's report away, so the file is the one this run writes`);
  const stem = path.join(witnessDirectory(values.worktree), "lane");
  const startedAt = new Date().toISOString();
  const launch = hostPayloadLaunch("sh", ["-c", targeted?.command ?? command], { cwd: values.worktree });
  const gitTree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  const log = openSync(`${stem}.log`, "wx", 0o600);
  let result;
  process.stdout.write(`witness ${stem}.json\n`);
  try {
    result = withStableSource(values.worktree, (current) => {
      if (!sameSource(source, current)) throw new Error("SOURCE-MOVED before lane startup");
      const options = { cwd: values.worktree, stdio: ["ignore", log, log] };
      return spawnSync(launch.bin, launch.args, { ...options, env: launch.env });
    }, { head: source.head });
  } finally {
    closeSync(log);
  }
  if (result.error) throw result.error;
  const packageKeys = WHOLE_PACKAGE_COMMAND.test(command) ? PACKAGE_SELECTION_KEYS : [];
  const environment = witnessEnvironment([...(values.env ?? []), ...packageKeys], launch.env);
  if (targeted) environment[targeted.selector] = targeted.value;
  const logFile = `${stem}.log`;
  const desktopReport = command.includes("DESKTOP_TEST_NOT_COLLECTED") ? readEvidence(logFile, undefined, LANE_LOG_MAX_BYTES) : null;
  const warnings = desktopReport?.text.match(/^DESKTOP_TEST_NOT_COLLECTED: Desktop Node CI does not collect [\w./-]+$/gm) ?? [];
  for (const warning of warnings) process.stderr.write(warning + "\n");
  const witness = { command, head: source.head, gitTree, source, environment, exitCode: result.status ?? 1,
    log: desktopReport?.fingerprint ?? evidenceFingerprint(logFile, LANE_LOG_MAX_BYTES), ...(warnings.length ? { warnings } : {}),
    ...(targeted ? { targetedSpecs, executedCommand: targeted.command } : {}),
    ...(outcomes && existsSync(outcomes) ? { outcomes: evidenceFingerprint(outcomes) } : {}), startedAt, finishedAt: new Date().toISOString() };
  writeFileSync(`${stem}.json`, `${JSON.stringify(witness, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return { status: result.status, signal: result.signal, recorded: { witness: evidenceFingerprint(`${stem}.json`), environment } };
}

/** Keep the fleet output visible and distinguish host capacity from a coordinator's duplicate-work refusal. */
export async function streamFleetLane({ bin, args }, worktree, { stdin = "inherit", onStdout = () => {}, onOutput = () => {} } = {}) {
  const child = spawn(bin, args, { cwd: worktree, stdio: [stdin, "pipe", "pipe"] });
  const decoder = new StringDecoder("utf8");
  let stderrTail = "";
  child.stdout.on("data", (chunk) => {
    onStdout(chunk);
    onOutput(chunk);
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + decoder.write(chunk)).slice(-4096);
    onOutput(chunk);
    process.stderr.write(chunk);
  });
  const [status, signal] = await once(child, "close");
  const retryable = status === 75 && /^slot-lock: (?:admission deadline exceeded for |heavy cap \d+ reached\b)/m.test(stderrTail + decoder.end());
  return { status, signal, retryable };
}

/** Retain the exact heavy-host output beside the runner's completion facts. */
export async function witnessWorkflowRun(invocation, worktree, source, command) {
  const { witnessNonce } = invocation;
  const dir = witnessDirectory(worktree);
  const logPath = path.join(dir, "lane.log");
  const fd = openSync(logPath, "wx", 0o600);
  const decoder = new StringDecoder("utf8");
  let trailingOutput = "";
  let execution;
  try {
    execution = await streamFleetLane(invocation, worktree, {
      stdin: "ignore",
      onStdout: (chunk) => { trailingOutput = (trailingOutput + decoder.write(chunk)).slice(-2 * 1024 * 1024); },
      onOutput: (chunk) => writeSync(fd, chunk),
    });
  } finally { closeSync(fd); }
  const { status } = execution;
  const prefix = WORKFLOW_WITNESS + (witnessNonce ? `${witnessNonce} ` : "");
  const marker = (trailingOutput + decoder.end()).split("\n").filter((line) => line.startsWith(prefix)).at(-1);
  if (!marker) {
    if (status === 0) throw new Error("the remote workflow completed without a run witness; update the runner's installed plugin");
    return execution;
  }
  const result = JSON.parse(marker.slice(prefix.length));
  const gitTree = git(worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  if (result.head !== source.head || result.gitTree !== gitTree || result.command !== command ||
      (witnessNonce && result.source?.treeSha256 !== source.treeSha256) ||
      !Number.isInteger(result.exitCode) || replayedJobStatus(result.exitCode) !== status || !result.environment || Array.isArray(result.environment) ||
      Object.values(result.environment).some((value) => value !== null && typeof value !== "string")) {
    throw new Error("the remote workflow's run witness differs from the requested source, command or exit");
  }
  const witnessPath = path.join(dir, "lane.json");
  writeFileSync(witnessPath, JSON.stringify({ ...result, source, log: evidenceFingerprint(logPath, LANE_LOG_MAX_BYTES) }), { mode: 0o600, flag: "wx" });
  return { ...execution, recorded: { witness: evidenceFingerprint(witnessPath), environment: result.environment } };
}

/**
 * The fingerprint of the transported remote log. Witness verification compares it to the runner's original hash.
 */
export function remoteRunLog(values) {
  if (!values["run-log"]) {
    throw new Error("a remote pass needs --run-log <the run's log, copied from the host that ran it>: its log plus the HEAD and tree captured when it ran are the run witness");
  }
  return evidenceFingerprint(values["run-log"], LANE_LOG_MAX_BYTES);
}

/**
 * The remote run a `record --ran-on` names, or null without it. Its proof commit is provenance only: the
 * binding is the clean local HEAD's Git tree, so the row's source identity is this content's.
 */
export function remoteRun(values, source, cloudEvidence, mergedMain) {
  if (values["cloud-result"] !== undefined) {
    if (["ran-on", "proof-commit", "git-tree"].some((key) => values[key] !== undefined) || values.source || mergedMain) {
      throw new Error("--cloud-result is the complete remote identity and cannot be combined with --ran-on or --source");
    }
    if (source.diffSha256 !== NO_DIFF) throw new Error("a cloud lane result needs a clean worktree so the validated commit is the recorded source");
    let result;
    try { result = JSON.parse(readEvidence(cloudEvidence.path, cloudEvidence).text); }
    catch (error) { throw new Error(`cloud lane result is not readable JSON: ${error.message}`); }
    const command = values.command.trim();
    const alias = cloudStepAlias(values.worktree, source.head, command);
    const cloudCommand = alias ?? command;
    let report;
    if (!alias) {
      try { report = JSON.parse(readFileSync(values.report, "utf8")); }
      catch { throw new Error("a cloud lane result needs the verified JSON workflow --report"); }
    }
    const expected = report?.matches?.filter(item => item?.command === command) ?? [];
    const repository = githubRepository(git(values.worktree, ["config", "--get", "remote.origin.url"]));
    const found = Array.isArray(result?.lanes) ? result.lanes.filter(item => item?.command === cloudCommand) : [];
    const lane = found.length === 1 ? found[0] : null;
    if (!repository || result?.repository !== repository || githubRepository(result?.provenance?.origin ?? "") !== repository) {
      throw new Error("cloud lane result repository differs from this worktree's GitHub origin");
    }
    if (result?.commit !== source.head || result?.provenance?.commit !== source.head || result?.provenance?.remote !== "true") {
      throw new Error("cloud lane result commit/provenance differs from the clean recorded source");
    }
    if (!alias && (expected.length !== 1 || lane?.name !== expected[0].name || !isDeepStrictEqual(result?.laneSource, report.source))) {
      throw new Error("cloud lane result differs from the verified workflow lane name/source");
    }
    if (!RUNNER_HOST.test(result?.provenance?.host ?? "") || lane?.passed !== true || lane?.exitCode !== 0 || values.result !== "pass") {
      throw new Error("cloud lane result needs a named passing lane and a valid remote host");
    }
    const tree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
    return { host: result.provenance.host, repository, proofCommit: source.head, gitTree: tree,
      command, ...(alias ? { cloudCommand } : {}), lane: lane.name, source: "cloud-worker" };
  }
  if (!mergedMain && ["ran-on", "proof-commit", "git-tree"].every((key) => values[key] === undefined)) return null;
  if (values.source) throw new Error("record --ran-on binds by Git tree; it never takes --source");
  if (!RUNNER_HOST.test(values["ran-on"] ?? "") || !COMMIT.test(values["proof-commit"] ?? "") || !COMMIT.test(values["git-tree"] ?? "")) {
    throw new Error("record of a remote run needs --ran-on <host name>, --proof-commit <full sha> and --git-tree <full Git tree hash>");
  }
  if (source.diffSha256 !== NO_DIFF) throw new Error("record --ran-on needs a clean worktree: uncommitted inputs are not the proof's Git tree");
  const tree = mergedMain?.tree ?? git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  if (tree !== values["git-tree"]) {
    const expected = mergedMain ? "the recomputed merged-main Git tree" : "HEAD's Git tree";
    throw new Error(`record --git-tree ${values["git-tree"]} is not ${expected} ${tree}`);
  }
  return { host: values["ran-on"], proofCommit: values["proof-commit"], gitTree: tree, command: values.command.trim(),
    ...(mergedMain ? { mergedMain: { head: source.head, base: mergedMain.base } } : {}) };
}

/** Run inside the classified slot and return evidence captured against the caller's requested tree. */
function witnessSlotLane([action, head, tree, nonce, encoded]) {
  if (action !== "slot-run" || !COMMIT.test(head ?? "") || !/^[a-f0-9]{64}$/.test(tree ?? "")
    || !/^[a-f0-9-]{36}$/.test(nonce ?? "") || !encoded) throw new Error("invalid fleet lane witness request");
  const worktree = process.cwd();
  // Operator ruling (2026-12-11): vibe never blocks work; it warns, records and continues.
  const command = Buffer.from(encoded, "base64url").toString("utf8");
  const tier = fleetSlotFor({ worktree, commands: [command] });
  const unadmitted = fleetSlotRefusal(worktree, tier === "medium" ? ["medium", "heavy"] : [tier]);
  if (unadmitted) {
    policyAdvisory({ code: "FLEET_LANE_UNADMITTED", worktree,
      found: `the fleet lane worker runs without a verified ${tier}-slot admission (${unadmitted})`, suggest: `start it through fleet.sh <orchDir> <local|remote> slot ${tier}` });
  }
  const source = sourceIdentity(worktree, head);
  if (source.head !== head || source.treeSha256 !== tree) throw new Error("fleet lane source differs from the requested tree");
  const run = witnessedLaneRun({ worktree, command }, source);
  const witness = JSON.parse(readEvidence(run.recorded.witness.path, run.recorded.witness).text);
  process.stdout.write(readEvidence(witness.log.path, witness.log, LANE_LOG_MAX_BYTES).text);
  process.stdout.write(`\n${WORKFLOW_WITNESS}${nonce} ${JSON.stringify({ ...witness, log: undefined })}\n`);
  return replayedJobStatus(witness.exitCode);
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = witnessSlotLane(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`fleet lane witness: ${error.message}\n`); process.exitCode = 1; }
}
