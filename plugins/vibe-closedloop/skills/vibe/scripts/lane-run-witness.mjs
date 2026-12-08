import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { absoluteGitDir, git } from "../../../lib/vibe/scripts/session-record.mjs";
import { sameSource, sourceIdentity, withStableSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { replayedJobStatus, WORKFLOW_WITNESS } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";

import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { LANE_LOG_MAX_BYTES } from "./lane-witness-check.mjs";
import { attestedNativeLanes, nativeLaneRows, nativeWitnessPath } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";
import { hasAdmittedHeavySlot, regularJson, writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
export { witnessProblem } from "./lane-witness-check.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
export { E2E_SELECTION_KEYS } from "./native-run-boundary.mjs";
import { E2E_SELECTION_KEYS, readDesktopRunnerSelectors } from "./native-run-boundary.mjs";
import { displaylessElectronLaunch, isDesktopE2eLane, requireDisplaylessElectronHarness } from "./displayless-electron.mjs";
import { RUNNER_HOST } from "../../handoff/scripts/e2e-tier.mjs";

const COMMIT = /^[a-f0-9]{40}$/;
const NO_DIFF = createHash("sha256").digest("hex");
const RUN_BOUNDARY = fileURLToPath(new URL("./native-run-boundary.mjs", import.meta.url));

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

/** Execute the repository's own lane runner and retain only selector state and the unique new ledger row. */
export function captureNativeRun(worktree, source, { argv, command }, { attach, transport }) {
  if (source.diffSha256 !== NO_DIFF) throw new Error("the native runner needs a clean checkout at the requested head");
  const before = new Set(nativeLaneRows(worktree, source.head).map(({ id }) => id));
  const env = { ...process.env };
  // The one-step witness retains its prior whole-suite intent. Independent capture records the tester's own selection.
  if (attach) for (const key of E2E_SELECTION_KEYS) env[key] = "";
  const dir = witnessDirectory(worktree);
  const selection = path.join(dir, "selectors.json");
  const launch = displaylessElectronLaunch(process.execPath, [RUN_BOUNDARY, selection, ...argv], env);
  let selectors;
  try {
    const result = withStableSource(worktree, (current) => {
      if (!sameSource(source, current)) throw new Error("SOURCE-MOVED before the native runner started");
      return spawnSync(launch.bin, launch.args, { cwd: worktree, env: launch.env, stdio: "inherit" });
    }, { head: source.head });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
    selectors = readDesktopRunnerSelectors(selection);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  const own = nativeLaneRows(worktree, source.head).filter(({ row, id }) => row.gitDir === gitDir && !before.has(id));
  if (own.length !== 1) throw new Error("the native run did not leave a unique fresh ledger row in this worktree");
  const [{ id, line }] = own;
  const receipt = { head: source.head, row: id, command, displayless: true, selectors, selectorAtRunner: true };
  if (transport) {
    transport({ ...receipt, ledgerLine: line });
    return 0;
  }
  writeAtomic(nativeWitnessPath(worktree, id, true), receipt);
  if (attach) attachNativeRun(worktree, source.head, id, command);
  else process.stdout.write(`NATIVE-CAPTURE ${id}\n`);
  return 0;
}

/** Attach captured execution evidence after GitHub has the matching clean-head attestation. Runs no tests. */
export function attachNativeRun(worktree, head, id, command) {
  const receipt = regularJson(nativeWitnessPath(worktree, id, true));
  if (receipt.selectorAtRunner !== true || receipt.head !== head || receipt.row !== id || receipt.command !== command ||
      !attestedNativeLanes(worktree, head).some(candidate => candidate.id === id)) {
    throw new Error("the native capture and GitHub local-ci/validated attestation do not match the requested head");
  }
  writeAtomic(nativeWitnessPath(worktree, id), receipt);
  return 0;
}

/** Execute a local lane and return the evidence the lane recorder can attach directly. */
export function witnessedLaneRun(values, source) {
  const command = values.command.trim();
  const desktop = isDesktopE2eLane(command);
  if (desktop) requireDisplaylessElectronHarness();
  const outcomes = values.outcomes && path.resolve(values.outcomes);
  if (outcomes && existsSync(outcomes)) throw new Error(`--outcomes ${outcomes} already exists; move an earlier run's report away, so the file is the one this run writes`);
  const stem = path.join(witnessDirectory(values.worktree), "lane");
  const startedAt = new Date().toISOString();
  const selection = desktop ? `${stem}.selectors.json` : null;
  const launch = desktop ? displaylessElectronLaunch(process.execPath, [RUN_BOUNDARY, selection, "sh", "-c", command]) : null;
  const effectiveEnv = { ...process.env };
  const gitTree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  const log = openSync(`${stem}.log`, "wx", 0o600);
  let result;
  process.stdout.write(`witness ${stem}.json\n`);
  try {
    result = withStableSource(values.worktree, (current) => {
      if (!sameSource(source, current)) throw new Error("SOURCE-MOVED before lane startup");
      const options = { cwd: values.worktree, stdio: ["ignore", log, log] };
      return launch
        ? spawnSync(launch.bin, launch.args, { ...options, env: launch.env })
        : spawnSync(command, { ...options, shell: true });
    }, { head: source.head });
    if (selection && (result.status === 0 || existsSync(selection))) {
      for (const [key, value] of Object.entries(readDesktopRunnerSelectors(selection))) {
        if (value === null) delete effectiveEnv[key];
        else effectiveEnv[key] = value;
      }
    }
  } finally {
    closeSync(log);
    if (selection) rmSync(selection, { force: true });
  }
  if (result.error) throw result.error;
  const environment = witnessEnvironment(values.env ?? [], effectiveEnv);
  const witness = { command, head: source.head, gitTree, source, environment, exitCode: result.status ?? 1, log: evidenceFingerprint(`${stem}.log`, LANE_LOG_MAX_BYTES),
    ...(outcomes && existsSync(outcomes) ? { outcomes: evidenceFingerprint(outcomes) } : {}), startedAt, finishedAt: new Date().toISOString() };
  writeFileSync(`${stem}.json`, `${JSON.stringify(witness, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return { status: result.status, signal: result.signal, recorded: { witness: evidenceFingerprint(`${stem}.json`), environment } };
}

/** Stream the heavy-host output to the caller and retain the exact bytes beside the runner's completion facts. */
export async function witnessWorkflowRun({ bin, args, witnessNonce }, worktree, source, command) {
  const dir = witnessDirectory(worktree);
  const logPath = path.join(dir, "lane.log");
  const fd = openSync(logPath, "wx", 0o600);
  const child = spawn(bin, args, { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
  const decoder = new StringDecoder("utf8");
  let trailingOutput = "";
  let status, signal;
  try {
    child.stdout.on("data", (chunk) => {
      trailingOutput = (trailingOutput + decoder.write(chunk)).slice(-128 * 1024);
      writeSync(fd, chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      writeSync(fd, chunk);
      process.stderr.write(chunk);
    });
    [status, signal] = await once(child, "close");
  } finally { closeSync(fd); }
  const prefix = WORKFLOW_WITNESS + (witnessNonce ? `${witnessNonce} ` : "");
  const marker = (trailingOutput + decoder.end()).split("\n").filter((line) => line.startsWith(prefix)).at(-1);
  if (!marker) {
    if (status === 0) throw new Error("the remote workflow completed without a run witness; update the runner's installed plugin");
    return { status, signal };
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
  return { status, signal, recorded: { witness: evidenceFingerprint(witnessPath), environment: result.environment } };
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
export function remoteRun(values, source, cloudEvidence) {
  if (values["cloud-result"] !== undefined) {
    if (["ran-on", "proof-commit", "git-tree"].some((key) => values[key] !== undefined) || values.source) {
      throw new Error("--cloud-result is the complete remote identity and cannot be combined with --ran-on or --source");
    }
    if (source.diffSha256 !== NO_DIFF) throw new Error("a cloud lane result needs a clean worktree so the validated commit is the recorded source");
    let result;
    try { result = JSON.parse(readEvidence(cloudEvidence.path, cloudEvidence).text); }
    catch (error) { throw new Error(`cloud lane result is not readable JSON: ${error.message}`); }
    let report;
    try { report = JSON.parse(readFileSync(values.report, "utf8")); }
    catch { throw new Error("a cloud lane result needs the verified JSON workflow --report"); }
    const expected = report?.matches?.filter((item) => item?.command === values.command.trim()) ?? [];
    const repository = githubRepository(git(values.worktree, ["config", "--get", "remote.origin.url"]));
    const lane = Array.isArray(result?.lanes) ? result.lanes.find((item) => item?.command === values.command.trim()) : null;
    if (!repository || result?.repository !== repository || githubRepository(result?.provenance?.origin ?? "") !== repository) {
      throw new Error("cloud lane result repository differs from this worktree's GitHub origin");
    }
    if (result?.commit !== source.head || result?.provenance?.commit !== source.head || result?.provenance?.remote !== "true") {
      throw new Error("cloud lane result commit/provenance differs from the clean recorded source");
    }
    if (expected.length !== 1 || lane?.name !== expected[0].name || !isDeepStrictEqual(result?.laneSource, report.source)) {
      throw new Error("cloud lane result differs from the verified workflow lane name/source");
    }
    if (!RUNNER_HOST.test(result?.provenance?.host ?? "") || lane?.passed !== true || lane?.exitCode !== 0 || values.result !== "pass") {
      throw new Error("cloud lane result needs a named passing lane and a valid remote host");
    }
    const tree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
    return { host: result.provenance.host, repository, proofCommit: source.head, gitTree: tree,
      command: values.command.trim(), lane: lane.name, source: "cloud-worker" };
  }
  if (["ran-on", "proof-commit", "git-tree"].every((key) => values[key] === undefined)) return null;
  if (values.source) throw new Error("record --ran-on binds by Git tree; it never takes --source");
  if (!RUNNER_HOST.test(values["ran-on"] ?? "") || !COMMIT.test(values["proof-commit"] ?? "") || !COMMIT.test(values["git-tree"] ?? "")) {
    throw new Error("record of a remote run needs --ran-on <host name>, --proof-commit <full sha> and --git-tree <full Git tree hash>");
  }
  if (source.diffSha256 !== NO_DIFF) throw new Error("record --ran-on needs a clean worktree: uncommitted inputs are not the proof's Git tree");
  const tree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  if (tree !== values["git-tree"]) throw new Error(`record --git-tree ${values["git-tree"]} is not HEAD's Git tree ${tree}`);
  return { host: values["ran-on"], proofCommit: values["proof-commit"], gitTree: tree, command: values.command.trim() };
}

/** Run inside the heavy slot and return evidence captured against the caller's requested tree. */
function witnessSlotLane([action, head, tree, nonce, encoded]) {
  if (action !== "slot-run" || !COMMIT.test(head ?? "") || !/^[a-f0-9]{64}$/.test(tree ?? "")
    || !/^[a-f0-9-]{36}$/.test(nonce ?? "") || !encoded) throw new Error("invalid fleet lane witness request");
  const worktree = process.cwd();
  if (!hasAdmittedHeavySlot(worktree)) throw new Error("fleet lane worker requires verified heavy-slot admission");
  const source = sourceIdentity(worktree, head);
  if (source.head !== head || source.treeSha256 !== tree) throw new Error("fleet lane source differs from the requested tree");
  const command = Buffer.from(encoded, "base64url").toString("utf8");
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
