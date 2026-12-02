import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import { absoluteGitDir, git } from "../../../lib/vibe/scripts/session-record.mjs";
import { sameSource, withStableSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { replayedJobStatus, WORKFLOW_WITNESS } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";

import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { environmentalSkipProblem, readLaneOutcomes } from "./lane-outcomes.mjs";
import { RUNNER_HOST } from "../../handoff/scripts/e2e-tier.mjs";

const COMMIT = /^[a-f0-9]{40}$/;
const NO_DIFF = createHash("sha256").digest("hex");
const LANE_LOG_MAX_BYTES = 100 * 1024 * 1024;

/** A unique private directory even when multiple lanes start together. */
function witnessDirectory(worktree) {
  const root = path.join(absoluteGitDir(worktree), "vibe-lane-witnesses");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(path.join(root, "run-"));
}

/** The values of the named environment keys this run sees, sorted by key; an unset key is null. */
function witnessEnvironment(keys, env = process.env) {
  // These existing controls can turn a full E2E lane into a subset without changing the command.
  const selectors = ["E2E_CHANGED_SPECS", "E2E_SMOKE_TAG", "E2E_QUARANTINE_TAG", "E2E_SHARD", "DESKTOP_E2E_SPECS", "DESKTOP_E2E_PROJECTS"];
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
  const command = values.command.trim();
  const outcomes = values.outcomes && path.resolve(values.outcomes);
  if (outcomes && existsSync(outcomes)) throw new Error(`--outcomes ${outcomes} already exists; move an earlier run's report away, so the file is the one this run writes`);
  const stem = path.join(witnessDirectory(values.worktree), "lane");
  const startedAt = new Date().toISOString();
  const environment = witnessEnvironment(values.env ?? []);
  const gitTree = git(values.worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  const log = openSync(`${stem}.log`, "wx", 0o600);
  let exitCode;
  try {
    exitCode = withStableSource(values.worktree, (current) => {
      if (!sameSource(source, current)) throw new Error("SOURCE-MOVED before lane startup");
      return { status: spawnSync(command, { cwd: values.worktree, shell: true, stdio: ["ignore", log, log] }).status ?? 1 };
    }, { head: source.head }).status;
  } finally { closeSync(log); }
  const witness = { command, head: source.head, gitTree, source, environment, exitCode, log: evidenceFingerprint(`${stem}.log`, LANE_LOG_MAX_BYTES),
    ...(outcomes && existsSync(outcomes) ? { outcomes: evidenceFingerprint(outcomes) } : {}), startedAt, finishedAt: new Date().toISOString() };
  writeFileSync(`${stem}.json`, `${JSON.stringify(witness, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  process.stdout.write(`witness ${stem}.json\n`);
  return exitCode;
}

/** Stream the heavy-host output to the caller and retain the exact bytes beside the runner's completion facts. */
export async function witnessWorkflowRun({ bin, args }, worktree, source, command) {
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
  const marker = (trailingOutput + decoder.end()).split("\n").filter((line) => line.startsWith(WORKFLOW_WITNESS)).at(-1);
  if (!marker) {
    if (status === 0) throw new Error("the remote workflow completed without a run witness; update the runner's installed plugin");
    return { status, signal };
  }
  const result = JSON.parse(marker.slice(WORKFLOW_WITNESS.length));
  const gitTree = git(worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  if (result.head !== source.head || result.gitTree !== gitTree || result.command !== command ||
      !Number.isInteger(result.exitCode) || replayedJobStatus(result.exitCode) !== status || !result.environment || Array.isArray(result.environment) ||
      Object.values(result.environment).some((value) => typeof value !== "string")) {
    throw new Error("the remote workflow's run witness differs from the requested source, command or exit");
  }
  const witnessPath = path.join(dir, "lane.json");
  writeFileSync(witnessPath, JSON.stringify({ ...result, source, log: evidenceFingerprint(logPath, LANE_LOG_MAX_BYTES) }), { mode: 0o600, flag: "wx" });
  return { status, signal, recorded: { witness: evidenceFingerprint(witnessPath), environment: result.environment } };
}

/** Why a lane record no longer matches its run witness, or null when its head, tree, command and environment do. */
export function witnessProblem(record) {
  if (record?.ranOn?.source === "cloud-worker" && record.result === "pass") return cloudWitnessProblem(record);
  if (!record?.witness) {
    if (record?.result !== "env-skip" && (record?.recordedBy !== "record" || record.result !== "pass")) return null;
    return "it has no run witness";
  }
  let witness;
  try {
    witness = JSON.parse(readEvidence(record.witness.path, record.witness).text);
    const log = record.ranOn ? record.runLog : witness.log;
    if (!log?.sha256 || log.sha256 !== witness.log?.sha256 || evidenceFingerprint(log.path, LANE_LOG_MAX_BYTES).sha256 !== log.sha256) {
      return "its witness log changed or cannot be read";
    }
    if (record.result === "env-skip") {
      const { sha256, path: file } = record.envSkip.outcomes;
      if (sha256 !== witness.outcomes?.sha256 || evidenceFingerprint(file).sha256 !== sha256) return "outcomes differ from its witness";
      const problem = environmentalSkipProblem(record.envSkip.timedOut, readLaneOutcomes(file));
      if (problem) return problem;
    }
  } catch (error) {
    return `its witness or log changed or cannot be read: ${error.message}`;
  }
  if (witness.head !== (record.ranOn?.proofCommit ?? record.head) || record.head !== record.source?.head) return "head differs from its witness";
  if (witness.source?.treeSha256 !== record.source?.treeSha256 || (record.ranOn && witness.gitTree !== record.ranOn.gitTree)) return "tree differs from its witness";
  if (witness.command !== record.command || (record.ranOn && witness.command !== record.ranOn.command)) return "command differs from its witness";
  if (!isDeepStrictEqual(witness.environment ?? {}, record.environment ?? {})) return "environment differs from its witness";
  if (record.result === "pass" && witness.exitCode !== 0) return `the witnessed run exited ${witness.exitCode}, not a pass`;
  return null;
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

/** A cloud workflow recipe carries its environment in the committed recipe, and its log hash in the host result. */
function cloudWitnessProblem({ cloudEvidence, runLog, ranOn, source, head, command, environment }) {
  try {
    const result = JSON.parse(readEvidence(cloudEvidence.path, cloudEvidence).text);
    if (result.commit !== head || head !== ranOn.proofCommit || head !== source.head) return "head differs from its witness";
    if (result.provenance?.gitTree !== ranOn.gitTree) return "tree differs from its witness";
    if (result.provenance.host !== ranOn.host || result.repository !== ranOn.repository) return "runner differs from its witness";
    const lane = result.lanes.find((item) => item.name === ranOn.lane);
    if (lane?.command !== command || command !== ranOn.command) return "command differs from its witness";
    if (environment && Object.keys(environment).length) return "environment differs from its witness";
    if (lane.exitCode !== 0) return `the witnessed run exited ${lane.exitCode}, not a pass`;
    const streams = [...Object.values(lane.privateStreams ?? {}), lane.combinedOutput].filter(Boolean);
    if (!streams.some((stream) => stream.sha256 === runLog.sha256) ||
        evidenceFingerprint(runLog.path, LANE_LOG_MAX_BYTES).sha256 !== runLog.sha256) return "its log differs from the witnessed cloud output";
    return null;
  } catch (error) { return `its witness or log changed or cannot be read: ${error.message}`; }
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
