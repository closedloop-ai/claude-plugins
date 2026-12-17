import { runLaneGroup, rootSetupGitEnvironment } from "./cloud-validation-host.mjs";
import { workflowLaneDefinitions } from "./workflow-lane-definitions.mjs";
import { isCollectedTestFile, isE2ePath } from "../../../skills/vibe/scripts/test-files.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import path from "node:path";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";

const CI = ".github/workflows/ci.yml";
const BUILDER = "tools/vibe-closedloop-build";
const WORDS = "plugins/vibe/skills/fleet-orchestrator/scripts/instruction-words.mjs";
export const BATCH_SCRIPT = "plugins/vibe/lib/vibe/scripts/cloud-pre-pr-batch.mjs";
export const BATCH_LANE = "pre-pr-batch";
export const BATCH_MARKER = { name: "pre-pr-batch", start: "VIBE_PRE_PR_BEGIN", end: "VIBE_PRE_PR_END" };
export const BATCH_PATCH_MARKER = { name: "edition-patch", start: "VIBE_EDITION_PATCH_BEGIN", end: "VIBE_EDITION_PATCH_END" };
const EDITION = "plugins/vibe-closedloop";
const SHA = /^[a-f0-9]{40}$/;
const MAX_FILES = 250;
const LANE_SIZE = 12;
const LANE_MS = 360_000;
const BATCH_MS = 23 * 60_000;
const SAFE = /^(?:[\w.-]+\/)*[\w.-]+$/;
const setupError = firstError => ({ outcome: "setup-error", firstError });
const testFile = file => typeof file === "string" && SAFE.test(file) && path.posix.normalize(file) === file &&
  !file.split("/").some(part => [".", ".."].includes(part)) && isCollectedTestFile(file) && !isE2ePath(file);

const unsupported = problem => ({ problem });

/** Resolve the pushed candidate and bound inputs before creating a hosted session. */
export function prePrRequest(request, { tree, tracked, baseExists }) {
  const batch = request.batch;
  if (!batch || typeof batch !== "object" || Array.isArray(batch) || !SHA.test(request.commit ?? "") ||
      !SHA.test(batch.tree ?? "") || tree !== batch.tree) return unsupported("Name the candidate commit and its exact Git tree.");
  if (["account", "user", "laneUser", "uid", "gid", "install", "env", "envValues", "lanes", "laneSource", "cloudProof"]
      .some(key => Object.hasOwn(request, key)) || Object.keys(batch).some(key => !["tree", "base", "tests", "reverts", "edition"].includes(key))) {
    return unsupported("Use the environment's probed validation account and the committed CI installs. Supply only batch fields.");
  }
  if (!batch.base || !/^[\w.-]{1,40}$/.test(batch.base.release ?? "") || !SHA.test(batch.base.commit ?? "") ||
      !baseExists || batch.base.commit === request.commit) return unsupported("Name a base release and its locally available commit.");
  if (![undefined, "verify", "prepare"].includes(batch.edition)) return unsupported("Edition must be verify or prepare.");
  const { tests, reverts = [] } = batch;
  if (!Array.isArray(tests) || tests.length > MAX_FILES || (!tests.length && batch.edition !== "prepare") ||
      tests.some(file => !testFile(file) || !tracked.has(file) || !batchTestRoute(file))) {
    return unsupported("Supply supported, committed test files only, within the batch file limit.");
  }
  if (!Array.isArray(reverts) || reverts.length > 40 || reverts.some(pair => !pair || !tracked.has(pair.file) ||
      !SAFE.test(pair.file) || pair.file === pair.test || !tests.includes(pair.test) ||
      Object.keys(pair).some(key => !["file", "test"].includes(key)))) return unsupported("Each revert needs a tracked path and one selected test.");
  return { plan: { commit: request.commit, tree, base: batch.base, tests: [...new Set(tests)].sort(), reverts, edition: batch.edition } };
}

/** Keep the launch payload bounded by sending only compressed, immutable plan data. */
export function encodePrePrPlan(plan) {
  return deflateRawSync(JSON.stringify(plan)).toString("base64url");
}

/** Read the identity-bound receipt from the validation host's retained stream. */
export function readPrePrReceipt(stream, plan) {
  try {
    const source = stream.sections?.find(({ name }) => name === BATCH_MARKER.name)?.file ?? stream.file;
    const rows = readFileSync(source, "utf8").split("\n");
    const begin = rows.indexOf(BATCH_MARKER.start);
    if (begin < 0 || rows[begin + 2] !== BATCH_MARKER.end) return null;
    const receipt = JSON.parse(rows[begin + 1]);
    return receipt.commit === plan.commit && receipt.tree === plan.tree &&
      receipt.base.commit === plan.base.commit && receipt.base.release === plan.base.release ? receipt : null;
  } catch { return null; }
}

/** Select a concrete runner per tracked file; package test scripts can ignore positional selectors. */
export function batchTestRoute(file) {
  if (/\.py$/.test(file)) return { key: "python", job: "test", directory: "." };
  const tool = /^tools\/([^/]+)\//.exec(file)?.[1];
  if (tool === "vibe-bench" || /^tools\/(?:shared|vibe-release-smoke)\//.test(file)) {
    return { key: "benchmark", job: "vibe-eval-t0", directory: "tools/vibe-bench" };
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

/** Keep timeout and setup states separate from completed test results. */
export function batchTestResult(key, result) {
  const text = result.stdoutTail ?? "";
  const stderr = result.stderrTail ?? "";
  if (result.timeoutBudgetSeconds !== undefined || result.diagnosis === "ETIMEDOUT") {
    return { outcome: "timeout", counts: {}, firstError: result.diagnosis ?? "test process timed out" };
  }
  const counts = Object.fromEntries(["passed", "failed", "skipped"].map(label => {
    const tap = { passed: "pass", failed: "fail", skipped: "skipped" }[label];
    const match = key === "python" ? [...text.matchAll(new RegExp(`(\\d+) ${label}\\b`, "g"))].at(-1)
      : [...text.matchAll(new RegExp(`^# ${tap} (\\d+)$`, "gm"))].at(-1);
    return [label, Number(match?.[1] ?? 0)];
  }));
  if (key === "vitest") {
    try {
      const json = JSON.parse(text);
      Object.assign(counts, { passed: json.numPassedTests ?? 0, failed: json.numFailedTests ?? 0, skipped: json.numPendingTests ?? 0 });
    } catch { /* The setup error remains in stderr. */ }
  }
  const first = (stderr + "\n" + text).split(/\r?\n/).find(line =>
    /\b(?:Error|Exception|ERROR|FAILED)\b|^not ok\b/.test(line));
  const outcome = result.exitCode === 0 && counts.passed > 0 ? "pass"
    : counts.failed > 0 ? "fail" : "setup-error";
  return { outcome, counts, ...(outcome !== "pass" ? { firstError: redactSecrets(first ?? result.diagnosis ??
    "test process produced no result").slice(0, 500) || "test process produced no result" } : {}) };
}

/** Reverts operate on one path in the disposable checkout and always restore that path. */
export function criterionRevert({ file, test }, base, candidate, git, execute) {
  try {
    git(["restore", "--source=" + base, "--worktree", "--", file]);
    const run = execute(test);
    return { ...run, outcome: run.outcome === "fail" ? "expected-failure"
      : run.outcome === "pass" ? "unexpected-pass" : run.outcome };
  } finally {
    git(["restore", "--source=" + candidate, "--worktree", "--", file]);
  }
}

/** Run a test only after an exact file match when using a substring-based runner. */
export function batchTestInvocation(route, file, read, execute) {
  const relative = path.posix.relative(route.directory, file);
  if (route.key === "python") return execute(["uv", "run", "--no-sync", "pytest", relative], route.directory);
  if (route.key !== "vitest") {
    const strip = route.key === "benchmark" ? ["--experimental-strip-types"] : [];
    return execute(["node", ...strip, "--test", "--test-reporter=tap", "./" + relative], route.directory);
  }
  const manifest = JSON.parse(read(route.directory + "/package.json"));
  if (!/^vitest run(?: --config [\w./-]+)?$/.test(manifest.scripts?.test ?? "")) {
    return { exitCode: 78, diagnosis: "The CI package test command does not support exact file selection." };
  }
  const config = manifest.scripts.test.split(/\s+/).slice(2);
  const binary = "./node_modules/.bin/vitest";
  const listed = execute([binary, "list", ...config, "--filesOnly", "--json", relative], route.directory);
  if (listed.exitCode !== 0) return listed;
  let files;
  try { files = JSON.parse(listed.stdoutTail).map(row => row.file); }
  catch { /* Unverified collection must never become a full run. */ }
  if (files?.length !== 1 || !files[0]?.endsWith("/" + relative) && files[0] !== relative) {
    return { exitCode: 78, diagnosis: "The CI runner did not collect exactly the requested file." };
  }
  return execute([binary, "run", ...config, "--reporter=json", relative], route.directory);
}

/** Run the batch inside the existing non-root validation host and emit one private receipt. */
export function runPrePrBatch(plan, root = process.cwd(), now = Date.now) {
  const started = now();
  const deadline = started + BATCH_MS;
  const initialMask = process.umask(0o022);
  const env = rootSetupGitEnvironment(process.env, root);
  const gitBytes = args => execFileSync("git", ["--literal-pathspecs", ...args],
    { cwd: root, env, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  const git = args => gitBytes(args).trimEnd();
  const read = file => gitBytes(["show", `${plan.commit}:${file}`]);
  const receipt = { commit: plan.commit, tree: plan.tree, base: plan.base, account: userInfo().username, steps: [] };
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
      if (!install({ job: "tools-ts", tool: "vibe-closedloop-build" })) return { outcome: "unrun", firstError: "edition install did not finish" };
      const before = git(["ls-files", "--others", "--exclude-standard", "--", EDITION]);
      if (before) return setupError("generated edition has untracked paths before regeneration");
      try {
        const build = command(["npm", "run", "build"], BUILDER);
        if (build.outcome !== "pass") return build;
        const newFiles = git(["ls-files", "--others", "--exclude-standard", "--", EDITION]);
        const diff = gitBytes(["diff", "--binary", "HEAD", "--", EDITION]);
        if (plan.edition === "prepare") {
          if (newFiles) {
            // Include additions in the patch without retaining modifications to the index.
            const added = newFiles.split("\n");
            git(["add", "-N", "--", ...added]);
            try { patch = gitBytes(["diff", "--binary", "HEAD", "--", EDITION]); }
            finally { git(["reset", "--quiet", "HEAD", "--", ...added]); }
          } else patch = diff;
        }
        const changed = Boolean(newFiles || diff);
        return changed && plan.edition === "verify"
          ? { outcome: "drift", changed, firstError: "generated edition differs from the bound tree" }
          : { outcome: "pass", changed };
      } finally {
        git(["restore", "--source=HEAD", "--worktree", "--", EDITION]);
        const generated = git(["ls-files", "--others", "--exclude-standard", "--", EDITION]);
        if (generated) git(["clean", "-f", "--", ...generated.split("\n")]);
      }
    });
    const groups = Map.groupBy(plan.tests, file => JSON.stringify(batchTestRoute(file)));
    const results = new Map();
    const execute = (file, until) => {
      const route = batchTestRoute(file);
      return batchTestResult(route.key, batchTestInvocation(route, file, read, (argv, dir) => run(argv, dir, until)));
    };
    for (const [route, files] of groups) {
      const owner = JSON.parse(route);
      const installed = install(owner);
      for (let index = 0; index < files.length; index += LANE_SIZE) {
        const selected = files.slice(index, index + LANE_SIZE);
        const lane = owner.directory + ":" + owner.key + ":" + (1 + index / LANE_SIZE);
        const until = Math.min(deadline, now() + LANE_MS);
        for (const file of selected) {
          const row = record({ kind: "test", lane, file }, () => !installed
            ? { outcome: "unrun", firstError: "required CI installs did not finish" } : now() >= until
              ? { outcome: "timeout", counts: {}, firstError: "lane budget exhausted before execution" } : execute(file, until));
          results.set(file, row.outcome);
        }
      }
    }
    for (const pair of plan.reverts) record({ kind: "revert", ...pair }, () => results.get(pair.test) !== "pass"
      ? { outcome: "unrun", firstError: "test must pass on the candidate before reverting its file" }
      : criterionRevert(pair, plan.base.commit, plan.commit, git, file => execute(file, deadline)));
    if (plan.edition !== "prepare" || plan.tests.length) record({ kind: "instruction-words" }, () => {
      const report = run(["node", WORDS, "--base", plan.base.commit, "--head", plan.commit], ".");
      const match = /^added (\d+) removed (\d+) net (-?\d+)$/m.exec(report.stdoutTail ?? "");
      if (!match || report.exitCode) return { outcome: "setup-error", firstError: redactSecrets(report.stderrTail || "instruction words unavailable").split("\n")[0] };
      const [, added, removed, net] = match.map(Number);
      return { outcome: net > 0 ? "heavier" : "pass", counts: { added, removed, net } };
    });
    record({ kind: "restoration" }, () => git(["status", "--porcelain", "--untracked-files=no"])
      ? { outcome: "setup-error", firstError: "tracked checkout was not restored" } : { outcome: "pass" });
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
