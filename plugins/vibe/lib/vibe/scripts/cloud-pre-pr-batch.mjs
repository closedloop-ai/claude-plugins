import { caseFailed } from "../../handoff/scripts/proof-parsers.mjs";
import { runLaneGroup, rootSetupGitEnvironment } from "./cloud-validation-host.mjs";
import { workflowLaneDefinitions } from "./workflow-lane-definitions.mjs";
import { isCollectedTestFile, isE2ePath } from "../../../skills/vibe/scripts/test-files.mjs";
import { redactLines, redactSecrets } from "./cloud-redaction.mjs";
import { markedLine } from "./cloud-private-streams.mjs";
import { readGitInventory } from "./git-inventory.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import path from "node:path";
import { tmpdir, userInfo } from "node:os";
import { pathToFileURL } from "node:url";

const CI = ".github/workflows/ci.yml";
const WORDS = "plugins/vibe/skills/fleet-orchestrator/scripts/instruction-words.mjs";
export const BATCH_SCRIPT = "plugins/vibe/lib/vibe/scripts/cloud-pre-pr-batch.mjs";
export const BATCH_LANE = "pre-pr-batch";
export const BATCH_MARKER = { name: "pre-pr-batch", start: "VIBE_PRE_PR_BEGIN", end: "VIBE_PRE_PR_END" };
export const BATCH_PATCH_MARKER = { name: "edition-patch", start: "VIBE_EDITION_PATCH_BEGIN", end: "VIBE_EDITION_PATCH_END" };
const SHA = /^[a-f0-9]{40}$/;
const MAX_FILES = 250;
export const FILES_PER_SHARD = 12;
export const SHARDS_AT_ONCE = 2;
const SHARD_RUN_BUDGET_SECONDS = 18 * 60;
const CODEX_SHARD_RUN_BUDGET_SECONDS = 6 * 60;
const CODEX_FILES_PER_SHARD = 4;
const CODEX_BATCH_MS = 8 * 60_000;
export const CODEX_BATCH_TURN_MS = 12 * 60_000;
const LANE_MS = 360_000;
const BATCH_MS = 23 * 60_000;
const SAFE = /^(?:[\w.-]+\/)*[\w.-]+$/;
const setupError = firstError => ({ outcome: "setup-error", firstError });
// These paths go to Git and test runners as literal argv, never to a shell.
const batchPath = file => typeof file === "string" && /^[\w./ '$"-]+$/.test(file) &&
  !path.posix.isAbsolute(file) && path.posix.normalize(file) === file &&
  !file.split("/").some(part => [".", "..", ""].includes(part));
const testFile = file => batchPath(file) && isCollectedTestFile(file) && !isE2ePath(file);

const unsupported = problem => ({ problem });
const batchTestSeconds = route => ({ node: 90, python: 30, benchmark: 120, vitest: 120 })[route.key];

/** Resolve the pushed candidate and bound inputs before creating a hosted session. */
export function prePrRequest(request, { tree, tracked, baseExists, ci }) {
  const batch = request.batch;
  if (!batch || typeof batch !== "object" || Array.isArray(batch) || !SHA.test(request.commit ?? "") ||
      !SHA.test(batch.tree ?? "") || tree !== batch.tree) return unsupported("Name the candidate commit and its exact Git tree.");
  if (["account", "user", "laneUser", "uid", "gid", "install", "env", "envValues", "lanes", "laneSource", "cloudProof"]
      .some(key => Object.hasOwn(request, key)) || Object.keys(batch).some(key => !["tree", "base", "tests", "sourceReaders", "reverts", "edition", "shard"].includes(key))) {
    return unsupported("Use the environment's probed validation account and the committed CI installs. Supply only batch fields.");
  }
  if (!batch.base || !/^[\w.-]{1,40}$/.test(batch.base.release ?? "") || !SHA.test(batch.base.commit ?? "") ||
      !baseExists || batch.base.commit === request.commit) return unsupported("Name a base release and its locally available commit.");
  if (![undefined, "verify", "prepare"].includes(batch.edition)) return unsupported("Edition must be verify or prepare.");
  const { tests, sourceReaders, reverts = [], shard } = batch;
  if (shard && (!Number.isInteger(shard.index) || !Number.isInteger(shard.total) ||
      shard.index < 0 || shard.index >= shard.total || shard.total < 2)) return unsupported("Invalid hosted shard identity.");
  if (!Array.isArray(tests) || tests.length > MAX_FILES || (!tests.length && batch.edition !== "prepare" && shard?.index !== 0) ||
      tests.some(file => !testFile(file) || !tracked.has(file))) {
    return unsupported("Supply supported, committed test files only, within the batch file limit.");
  }
  if (sourceReaders !== undefined && (!Array.isArray(sourceReaders) || sourceReaders.length > MAX_FILES ||
      sourceReaders.some(file => !tests.includes(file)))) return unsupported("Source readers must be selected test files.");
  for (const file of tests) {
    const route = batchTestRoute(file);
    if (!route || (ci !== undefined && batchInstalls(ci, route) === null)) {
      return unsupported(`No committed CI job could be resolved for ${file}.`);
    }
  }
  if (!Array.isArray(reverts) || reverts.length > 40 || reverts.some(pair => !pair || !tracked.has(pair.file) ||
      !batchPath(pair.file) || pair.file === pair.test || !tests.includes(pair.test) ||
      (pair.case !== undefined && (typeof pair.case !== "string" || !pair.case.trim() || pair.case.length > 500)) ||
      Object.keys(pair).some(key => !["file", "test", "case"].includes(key)))) return unsupported("Each revert needs a tracked path and one selected test.");
  return { plan: { commit: request.commit, tree, base: batch.base, tests: [...new Set(tests)].sort(),
    ...(sourceReaders ? { sourceReaders: [...new Set(sourceReaders)].sort() } : {}), reverts, edition: batch.edition,
    ...(shard ? { shard } : {}) } };
}

/**
 * Keep CI installs with their owning files. Budget the recorded regression tests
 * and their reverts together so a shard always sees its own passing baseline.
 */
export function partitionPrePrPlan(plan, provider) {
  const codex = provider === "codex";
  const budget = codex ? CODEX_SHARD_RUN_BUDGET_SECONDS : SHARD_RUN_BUDGET_SECONDS;
  const fileLimit = codex ? CODEX_FILES_PER_SHARD : FILES_PER_SHARD;
  const parts = [];
  const routes = Map.groupBy(plan.tests, file => JSON.stringify(batchTestRoute(file)));
  for (const [key, files] of routes) {
    const route = JSON.parse(key);
    const seconds = batchTestSeconds(route);
    let part = { tests: [], reverts: [] };
    let weight = 0;
    for (const file of files) {
      const reverts = plan.reverts.filter(pair => pair.test === file);
      const cost = seconds * (1 + reverts.length);
      if (part.tests.length && (part.tests.length >= fileLimit || weight + cost > budget)) {
        parts.push(part);
        part = { tests: [], reverts: [] };
        weight = 0;
      }
      part.tests.push(file);
      part.reverts.push(...reverts);
      weight += cost;
    }
    if (part.tests.length) parts.push(part);
  }
  if (parts.length < 2 && !(codex && plan.edition && parts.length)) return [plan];
  // Edition and size evidence do not compete with the test runs for their wall budget.
  parts.unshift({ tests: [], reverts: [] });
  return parts.map((part, index) => ({
    ...plan, ...part, ...(plan.sourceReaders ? { sourceReaders: plan.sourceReaders.filter(file => part.tests.includes(file)) } : {}), edition: index === 0 ? plan.edition : undefined,
    shard: { index, total: parts.length },
  }));
}

/** Reasons the Codex turn or its inline result cannot carry a batch member. */
export function codexBatchLimit(plan) {
  if (plan.edition === "prepare") return "edition prepare returns a patch through the Claude result artifact";
  for (const file of plan.tests) {
    const route = batchTestRoute(file);
    const runs = 1 + plan.reverts.filter(pair => pair.test === file).length;
    if (batchTestSeconds(route) * runs > CODEX_SHARD_RUN_BUDGET_SECONDS) {
      return `${file} and its reverts exceed the Codex turn budget`;
    }
  }
  return null;
}

/**
 * How many shards run together: enough that the last one starts inside the launch window when each earlier one uses its
 * whole budget. Only a pool size the person set caps it, keeping one routine free for another request where it can.
 */
export function shardParallelism(shards, poolSize, timeoutMs) {
  const rounds = Math.max(1, Math.ceil(timeoutMs / (SHARD_RUN_BUDGET_SECONDS * 1000)));
  const needed = Math.max(SHARDS_AT_ONCE, Math.ceil(shards / rounds));
  const parallel = Math.max(1, Math.min(needed, poolSize - 1));
  return { parallel, ...(parallel < needed && shards > parallel * rounds ? { short:
    `${shards} shards at ${parallel} in parallel may not all start within the ${Math.round(timeoutMs / 60_000)} minute launch window; ${needed} in parallel would. Raise the Claude routine pool size to ${needed + 1} or select fewer files` } : {}) };
}

/** Use the provisioned pool concurrently and retain every member's receipt in plan order. */
export async function runPrePrShards(plan, poolSize, execute, { timeoutMs = Infinity, now = Date.now, collect = false, notice = () => {}, provider } = {}) {
  const shards = partitionPrePrPlan(plan, provider);
  const ordered = new Array(shards.length);
  const pending = shards.entries();
  const launchDeadline = now() + timeoutMs;
  const { parallel, short } = provider === "codex" ? { parallel: SHARDS_AT_ONCE } : shardParallelism(shards.length, poolSize, timeoutMs);
  if (short && !collect) notice(short);
  let firstRed = null;
  const workers = Array.from({ length: Math.min(shards.length, parallel) }, async () => {
    for (const [index, shard] of pending) {
      if (!collect && (firstRed !== null || now() >= launchDeadline)) {
        ordered[index] = { passed: false, firstError: firstRed === null
          ? "The batch launch window expired before this shard could start."
          : `Shard ${firstRed + 1} failed before this shard was dispatched.` };
        continue;
      }
      try { ordered[index] = await execute(shard, { launchDeadline }); }
      catch (error) { ordered[index] = { passed: false, firstError: redactSecrets(error.message).slice(0, 1500), ...(error.helperCost ? { helperCost: error.helperCost } : {}) }; }
      if (!ordered[index].passed) firstRed ??= index;
    }
  });
  await Promise.all(workers);
  return {
    passed: ordered.every(result => result.passed && result.batch),
    commit: plan.commit, ...(provider ? { provider } : {}), shards: ordered,
    batch: { commit: plan.commit, tree: plan.tree, base: plan.base,
      ...(plan.sourceReaders ? { sourceReaders: plan.sourceReaders } : {}),
      steps: ordered.flatMap((result, index) => result.batch?.steps.map(step => ({ shard: index + 1, ...step })) ??
        [{ shard: index + 1, kind: "shard", outcome: "unrun", firstError: result.firstError ?? result.advisory ?? "Hosted shard receipt unavailable." }]) },
  };
}

/** Keep the launch payload bounded by sending only compressed, immutable plan data. */
export function encodePrePrPlan(plan) {
  return deflateRawSync(JSON.stringify(plan)).toString("base64url");
}

/** Read the identity-bound receipt from the validation host's retained stream. */
export function readPrePrReceipt(stream, plan) {
  try {
    const text = typeof stream === "string" ? stream : readFileSync(
      stream.sections?.find(({ name }) => name === BATCH_MARKER.name)?.file ?? stream.file, "utf8");
    const receipt = JSON.parse(markedLine(text, BATCH_MARKER));
    const identity = step => JSON.stringify([step.file, step.test, step.case]);
    const allowed = new Set(plan.reverts.map(identity));
    const steps = receipt.steps.filter(step => step.kind === "revert");
    // The publication's filter can take part of a case title for a secret. The plan holds the title itself.
    if (steps.length === plan.reverts.length) for (const [index, step] of steps.entries()) {
      const { case: title } = plan.reverts[index];
      if (title && step.case === redactLines(title)) step.case = title;
    }
    const reverts = steps.map(identity);
    return receipt.commit === plan.commit && receipt.tree === plan.tree &&
      receipt.base.commit === plan.base.commit && receipt.base.release === plan.base.release &&
      JSON.stringify(receipt.sourceReaders) === JSON.stringify(plan.sourceReaders) &&
      receipt.shard?.index === plan.shard?.index && receipt.shard?.total === plan.shard?.total &&
      new Set(reverts).size === reverts.length && reverts.every(key => allowed.has(key)) &&
      receipt.steps.filter(step => step.kind === "test").every(step => plan.tests.includes(step.file)) ? receipt : null;
  } catch { return null; }
}

/** Select a concrete runner per tracked file; package test scripts can ignore positional selectors. */
export function batchTestRoute(file) {
  if (/\.py$/.test(file)) return { key: "python", job: "test", directory: "." };
  const tool = /^tools\/([^/]+)\//.exec(file)?.[1];
  if (tool === "vibe-bench" || /^tools\/(?:shared|vibe-release-smoke)\//.test(file)) {
    return { key: "benchmark", job: "vibe-eval-t0", directory: "tools/vibe-bench" };
  }
  if (tool === "plugin-manifests") {
    return { key: "vitest", job: "plugin-manifest-versions", directory: "tools/plugin-manifests" };
  }
  if (tool) return { key: "vitest", job: "tools-ts", tool, directory: "tools/" + tool };
  if (/^plugins\/.*\.test\.[cm]?js$/.test(file)) return { key: "node", job: "node-tests", directory: "." };
  return null;
}

/** Use only literal install commands and working directories from the selected committed CI job. */
export function batchInstalls(ci, { job, tool }) {
  const lane = workflowLaneDefinitions(ci).find(row => row.job === job && (!tool || row.matrix.tool === tool));
  if (!lane) return null;
  const recipe = JSON.parse(lane.command);
  const python = recipe.job.steps.find(step => step.uses?.startsWith("astral-sh/setup-uv@"))?.with?.["python-version"];
  return recipe.job.steps.flatMap(step => {
    const argv = step.run?.trim().split(/\s+/) ?? [];
    if (!/^(?:npm ci|uv sync --frozen(?: --group \w+)?)$/.test(argv.join(" "))) return [];
    const directory = step["working-directory"] ?? recipe.job.defaults?.run?.["working-directory"] ?? ".";
    if (!SAFE.test(directory) || directory.split("/").includes("..")) return [];
    const env = argv[0] === "uv" && /^\d+(?:\.\d+)*$/.test(python ?? "") ? { UV_PYTHON: python } : {};
    return [{ argv, directory, env }];
  });
}

/** The typecheck and committed-build commands the CI job that owns each changed TypeScript package runs. */
export function batchPackageChecks(ci, changed) {
  const lanes = workflowLaneDefinitions(ci);
  const tools = new Set(changed.flatMap(file => /^tools\/([\w.-]+)\//.exec(file)?.[1] ?? []));
  return [...tools].sort().flatMap(tool => {
    const directory = "tools/" + tool;
    const { job } = batchTestRoute(directory + "/package.json") ?? {};
    const lane = lanes.find(row => row.job === job && (row.matrix.tool === undefined || row.matrix.tool === tool));
    if (!lane) return [];
    const recipe = JSON.parse(lane.command);
    const scripts = recipe.job.steps.flatMap(step =>
      (step["working-directory"] ?? recipe.job.defaults?.run?.["working-directory"]) === directory
        ? [...(step.run ?? "").matchAll(/^\s*npm run (typecheck|build)\s*$/gm)].map(([, script]) => script) : []);
    return [...new Set(scripts)].filter(script => script === "typecheck" || lane.matrix.dist)
      .map(script => ({ job, tool, directory, script }));
  });
}

/** Resolve the published plugin root and its builder from the committed CI matrix. */
export function batchEdition(ci) {
  const entries = workflowLaneDefinitions(ci).filter(({ job, matrix }) =>
    job === "tools-ts" && /^plugins\/[\w.-]+$/.test(matrix.dist ?? "") && /^[\w.-]+-build$/.test(matrix.tool ?? ""));
  if (entries.length !== 1) return null;
  const { matrix: { tool, dist } } = entries[0];
  return { job: entries[0].job, tool, dist, directory: "tools/" + tool };
}

/** Read the runner's counts while preserving timeout, setup and parse failures. */
export function batchTestResult(key, result, caseName) {
  const text = result.stdoutTail ?? "";
  const stderr = result.stderrTail ?? "";
  if (result.timeoutBudgetSeconds !== undefined || result.diagnosis === "ETIMEDOUT") {
    return { outcome: "timeout", counts: {}, firstError: result.diagnosis ?? "test process timed out" };
  }
  const releaseFetch = (stderr + "\n" + text).match(/test-release-fetch-failed:[a-f0-9]{40}:([^\r\n]+)/);
  if (releaseFetch) {
    return { outcome: "unrun", firstError: redactSecrets(releaseFetch[1]).slice(0, 500) };
  }
  let counts;
  let diagnostics = text;
  if (key === "vitest" && !result.setupFailed) {
    let source = "stdout";
    if (result.reportPath) {
      try {
        diagnostics = readFileSync(result.reportPath, "utf8");
        source = "the report file";
      } catch (error) {
        if (error.code !== "ENOENT") {
          return { outcome: "unparsable", firstError: "Could not read the Vitest JSON report file." };
        }
      }
    }
    try {
      const json = JSON.parse(diagnostics);
      counts = { passed: json?.numPassedTests, failed: json?.numFailedTests, skipped: json?.numPendingTests };
      if (!Object.values(counts).every(count => Number.isInteger(count) && count >= 0)) {
        throw new Error("invalid test counts");
      }
    } catch {
      return { outcome: "unparsable", firstError: `Could not parse Vitest JSON from ${source}.` };
    }
  } else {
    counts = Object.fromEntries(["passed", "failed", "skipped"].map(label => {
      const tap = { passed: "pass", failed: "fail", skipped: "skipped" }[label];
      const match = key === "python" ? [...text.matchAll(new RegExp(`(\\d+) ${label}\\b`, "g"))].at(-1)
        : [...text.matchAll(new RegExp(`^# ${tap} (\\d+)$`, "gm"))].at(-1);
      return [label, Number(match?.[1] ?? 0)];
    }));
  }
  const lines = (stderr + "\n" + diagnostics).split(/\r?\n/);
  const failure = lines.findIndex(line => /^(?:E\s+|not ok\b)|\b(?:[A-Za-z]*Error|Exception|ERROR|FAILED)\b/.test(line));
  const first = lines[failure];
  const outcome = result.exitCode === 0 && counts.passed > 0 ? "pass"
    : counts.failed > 0 ? "fail" : "setup-error";
  const attributed = Boolean(caseName && outcome === "fail" &&
    caseFailed([diagnostics, stderr].join("\n"), caseName, ""));
  return { outcome, counts, ...(caseName ? { attributed } : {}), ...(outcome !== "pass" ? { firstError: redactSecrets(first ?? result.diagnosis ??
    "test process produced no result").slice(0, 500) || "test process produced no result",
    ...(failure < 0 ? {} : { failureWindow: redactSecrets(lines.slice(Math.max(0, failure - 2), failure + 18).join("\n")).slice(0, 2000) }) } : {}) };
}

/** Reverts operate on one path in the disposable checkout and always restore that path. */
export function criterionRevert({ file, test, case: caseName }, base, candidate, git, execute) {
  try {
    git(["restore", "--source=" + base, "--worktree", "--", file]);
    const run = execute(test, caseName);
    return { ...run, outcome: run.outcome === "fail" && (!caseName || run.attributed) ? "expected-failure"
      : run.outcome === "pass" ? "unexpected-pass" : run.outcome };
  } finally {
    git(["restore", "--source=" + candidate, "--worktree", "--", file]);
  }
}

/** Run only the exact requested test file and carry any requested Vitest report to the parser. */
export function batchTestInvocation(route, file, read, execute, reportPath, caseName) {
  const relative = path.posix.relative(route.directory, file);
  const literal = caseName?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (route.key === "python") return execute(["uv", "run", "--no-sync", "pytest",
    caseName ? `${relative}::${caseName}` : relative], route.directory);
  if (route.key !== "vitest") {
    const strip = route.key === "benchmark" ? ["--experimental-strip-types"] : [];
    return execute(["node", ...strip, "--test", "--test-reporter=tap", ...(literal ? ["--test-name-pattern", `^${literal}$`] : []), "./" + relative], route.directory);
  }
  const manifest = JSON.parse(read(route.directory + "/package.json"));
  if (!/^vitest run(?: --config [\w./-]+)?$/.test(manifest.scripts?.test ?? "")) {
    return { exitCode: 78, setupFailed: true, diagnosis: "The CI package test command does not support exact file selection." };
  }
  const config = manifest.scripts.test.split(/\s+/).slice(2);
  const binary = "./node_modules/.bin/vitest";
  // The optional JSON output path must never consume the positional test filter.
  const listed = execute([binary, "list", relative, ...config, "--filesOnly", "--json"], route.directory);
  if (listed.exitCode !== 0) return { ...listed, setupFailed: true };
  let files;
  try { files = JSON.parse(listed.stdoutTail).map(row => row.file); }
  catch { /* Unverified collection must never become a full run. */ }
  if (files?.length !== 1 || !files[0]?.endsWith("/" + relative) && files[0] !== relative) {
    return { exitCode: 78, setupFailed: true, diagnosis: "The CI runner did not collect exactly the requested file." };
  }
  const output = reportPath ? ["--outputFile=" + reportPath] : [];
  const result = execute([binary, "run", ...config, "--reporter=json", ...output, ...(literal ? ["--testNamePattern", `(?:^| )${literal}$`] : []), relative], route.directory);
  return { ...result, reportPath };
}

/** Run the batch inside the existing non-root validation host and emit one private receipt. */
export function runPrePrBatch(plan, root = process.cwd(), now = Date.now) {
  const started = now();
  const deadline = started + (plan.provider === "codex" ? CODEX_BATCH_MS : BATCH_MS);
  const initialMask = process.umask(0o022);
  // A nested Node suite must report as its own test run, including when the batch is itself under test.
  const { NODE_TEST_CONTEXT: _parentTest, ...standalone } = process.env;
  const env = rootSetupGitEnvironment(standalone, root);
  const gitBytes = args => execFileSync("git", ["--literal-pathspecs", ...args],
    { cwd: root, env, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  const git = args => gitBytes(args).trimEnd();
  const read = file => gitBytes(["show", `${plan.commit}:${file}`]);
  const untracked = directory => readGitInventory(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", directory], {
    run: (binary, argv, { encoding, timeoutMs, maxBuffer }) =>
      execFileSync(binary, argv, { env, encoding, timeout: timeoutMs, maxBuffer }),
  }).split("\0").filter(Boolean);
  const receipt = { commit: plan.commit, tree: plan.tree, base: plan.base, account: userInfo().username, ...(plan.sourceReaders ? { sourceReaders: plan.sourceReaders } : {}), ...(plan.shard ? { shard: plan.shard } : {}), steps: [] };
  const section = (marker, data) => process.stdout.write(`${marker.start}\n${data}\n${marker.end}\n`);
  let patch;
  const record = (step, action) => {
    const time = now();
    let result;
    try { result = action(); }
    catch (error) { result = { outcome: "setup-error", firstError: redactSecrets(error.message.split("\n")[0]) }; }
    const row = { ...step, ...result, seconds: (now() - time) / 1000 };
    receipt.steps.push(row);
    return row;
  };
  const run = (argv, directory, until = deadline, stepEnv = {}) => {
    if (now() >= until) return { exitCode: 124, timeoutBudgetSeconds: 0, diagnosis: "step budget exhausted before execution" };
    return runLaneGroup(argv[0], argv.slice(1), {
      cwd: path.join(root, directory), env: { ...env, ...stepEnv }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
    }, { timeout: Math.min(LANE_MS, until - now()) });
  };
  const command = (argv, directory, stepEnv) => {
    const result = run(argv, directory, deadline, stepEnv);
    return { outcome: result.timeoutBudgetSeconds !== undefined ? "timeout" : result.exitCode === 0 ? "pass" : "setup-error",
      ...(result.exitCode ? { firstError: redactSecrets((result.stderrTail || result.diagnosis || "command failed").trim().split("\n")[0]) } : {}) };
  };
  try {
    const binding = record({ kind: "checkout" }, () => git(["rev-parse", "HEAD"]) === plan.commit &&
      git(["rev-parse", "HEAD^{tree}"]) === plan.tree && !git(["status", "--porcelain", "--untracked-files=no"])
      ? { outcome: "pass" } : { outcome: "setup-error", firstError: "checkout does not match the requested commit and tree" });
    if (binding.outcome !== "pass") return receipt;
    const ci = read(CI);
    const setups = new Map();
    const install = route => {
      const key = route.job + "/" + (route.tool ?? "");
      if (setups.has(key)) return setups.get(key);
      const steps = batchInstalls(ci, route);
      const ok = steps !== null && steps.every(({ argv, directory, env }) => {
        const identity = argv.join(" ") + " in " + directory;
        if (!setups.has(identity)) setups.set(identity, record({ kind: "install", name: identity }, () => command(argv, directory, env)).outcome === "pass");
        return setups.get(identity);
      });
      setups.set(key, ok);
      return ok;
    };
    if (plan.edition) record({ kind: "edition", mode: plan.edition }, () => {
      const edition = batchEdition(ci);
      if (!edition) return setupError("the CI matrix does not identify one edition builder");
      if (!install(edition)) return { outcome: "unrun", firstError: "edition install did not finish" };
      const before = untracked(edition.dist);
      if (before.length) return setupError("generated edition has untracked paths before regeneration");
      try {
        const build = command(["npm", "run", "build"], edition.directory);
        if (build.outcome !== "pass") return build;
        const newFiles = untracked(edition.dist);
        const diff = gitBytes(["diff", "--binary", "HEAD", "--", edition.dist]);
        if (plan.edition === "prepare") {
          if (newFiles.length) {
            // Include additions in the patch without retaining modifications to the index.
            const added = newFiles;
            git(["add", "-N", "--", ...added]);
            try { patch = gitBytes(["diff", "--binary", "HEAD", "--", edition.dist]); }
            finally { git(["reset", "--quiet", "HEAD", "--", ...added]); }
          } else patch = diff;
        }
        const changed = Boolean(newFiles.length || diff);
        return changed && plan.edition === "verify"
          ? { outcome: "drift", changed, firstError: "generated edition differs from the bound tree" }
          : { outcome: "pass", changed };
      } finally {
        git(["restore", "--source=HEAD", "--worktree", "--", edition.dist]);
        const generated = untracked(edition.dist);
        if (generated.length) git(["clean", "-f", "--", ...generated]);
      }
    });
    if ((!plan.shard || plan.shard.index === 0) && (plan.edition !== "prepare" || plan.tests.length)) {
      const changed = git(["diff", "--name-only", "--no-renames", plan.base.commit, plan.commit, "--", "tools"]).split("\n").filter(Boolean);
      const edition = plan.edition && batchEdition(ci)?.tool;
      for (const check of batchPackageChecks(ci, changed)) {
        const { tool, directory, script } = check;
        if (script === "build" && tool === edition) continue; // The edition step above already compared this build.
        record({ kind: "package-check", package: directory, script }, () => {
          if (!install(check)) return { outcome: "unrun", firstError: "required CI installs did not finish" };
          const state = () => git(["status", "--porcelain", "--", "plugins"]);
          const before = script === "build" ? state() : "";
          const result = run(["npm", "run", script], directory);
          const after = script === "build" ? state() : "";
          if (after !== before) {
            git(["restore", "--source=HEAD", "--worktree", "--", "plugins"]);
            const made = untracked("plugins");
            if (made.length) git(["clean", "-f", "--", ...made]);
          }
          if (result.timeoutBudgetSeconds !== undefined) return { outcome: "timeout", firstError: result.diagnosis };
          if (result.exitCode) {
            const lines = redactSecrets([result.stdoutTail, result.stderrTail, result.diagnosis].filter(Boolean).join("\n")).split("\n");
            const at = Math.max(0, lines.findIndex(line => /\berror\b/i.test(line)));
            return { outcome: "fail", firstError: (lines[at] || "command failed").slice(0, 500), failureWindow: lines.slice(at, at + 20).join("\n").slice(0, 2000) };
          }
          return after === before ? { outcome: "pass" }
            : { outcome: "drift", firstError: `the committed build differs from npm run build in ${directory}`, failureWindow: after.slice(0, 2000) };
        });
      }
    }
    const groups = Map.groupBy(plan.tests, file => JSON.stringify(batchTestRoute(file)));
    const results = new Map();
    const execute = (file, until, caseName) => {
      const route = batchTestRoute(file);
      const invoke = reportPath => batchTestResult(route.key,
        batchTestInvocation(route, file, read, (argv, dir) => run(argv, dir, until), reportPath, caseName), caseName);
      if (route.key !== "vitest") return invoke();
      const directory = mkdtempSync(path.join(tmpdir(), "vibe-vitest-"));
      try { return invoke(path.join(directory, "report.json")); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    };
    for (const [route, files] of groups) {
      const owner = JSON.parse(route);
      const installed = install(owner);
      const lane = owner.directory + ":" + owner.key;
      for (const file of files) {
        const row = record({ kind: "test", lane, file }, () => !installed
          ? { outcome: "unrun", firstError: "required CI installs did not finish" } : execute(file, deadline));
        results.set(file, row.outcome);
      }
    }
    for (const pair of plan.reverts) record({ kind: "revert", ...pair }, () => results.get(pair.test) !== "pass"
      ? { outcome: "unrun", firstError: "test must pass on the candidate before reverting its file" }
      : criterionRevert(pair, plan.base.commit, plan.commit, git, (file, name) => execute(file, deadline, name)));
    if ((!plan.shard || plan.shard.index === 0) && (plan.edition !== "prepare" || plan.tests.length)) record({ kind: "instruction-words" }, () => {
      const report = run(["node", WORDS, "--base", plan.base.commit, "--head", plan.commit], ".");
      const match = /^added (\d+) removed (\d+) net (-?\d+)$/m.exec(report.stdoutTail ?? "");
      if (!match || report.exitCode) return { outcome: "setup-error", firstError: redactSecrets(report.stderrTail || "instruction words unavailable").split("\n")[0] };
      const [, added, removed, net] = match.map(Number);
      return { outcome: net > 0 ? "heavier" : "pass", counts: { added, removed, net } };
    });
    record({ kind: "restoration" }, () => {
      const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
      return dirty ? { ...setupError("tracked checkout was not restored"), failureWindow: redactSecrets(dirty).slice(0, 2000) }
        : { outcome: "pass" };
    });
    return receipt;
  } catch (error) {
    record({ kind: "batch" }, () => ({ outcome: "setup-error", firstError: redactSecrets(error.message.split("\n")[0]) }));
    return receipt;
  } finally {
    process.umask(initialMask);
    receipt.seconds = (now() - started) / 1000;
    if (patch) {
      const bytes = Buffer.from(patch);
      receipt.editionPatch = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      section(BATCH_PATCH_MARKER, bytes.toString("base64"));
    }
    section(BATCH_MARKER, JSON.stringify(receipt));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const plan = JSON.parse(inflateRawSync(Buffer.from(process.argv[2], "base64url"), { maxOutputLength: 256 * 1024 }).toString("utf8"));
  const report = runPrePrBatch(plan);
  if (report.steps.some(step => !["pass", "expected-failure"].includes(step.outcome))) process.exitCode = 1;
}
