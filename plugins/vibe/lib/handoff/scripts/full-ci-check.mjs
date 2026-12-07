// Surface the whole lanes owed for a pull request head containing the fetched default branch.
// Workflow repositories declare their jobs in vibe-handoff-paths.json. pnpm/Turbo workspaces declare package tests
// and compatibility scripts in their manifests. Focused tests remain useful for development and push checks warn.
//
// Usage: full-ci-check.mjs report --worktree <path> writes the reports pre-pr-lanes.mjs takes with --report and prints
//        one UNRUN line per missing lane. Run package lanes on an allowed host with pre-pr-lanes.mjs run, or use
//        witness on the runner and record its evidence. Replay workflow jobs with run --fleet-where remote.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkoutBitbucket } from "../../vibe/scripts/code-host.mjs";
import { hostCiDefinition, pipelineEvidenceProblem } from "../../vibe/scripts/bitbucket-ci.mjs";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { readGitInventory } from "../../vibe/scripts/git-inventory.mjs";
import { fetchedDefaultBranch } from "../../vibe/scripts/fetched-default.mjs";
import { workflowLaneDefinitions, workspacePackages } from "../../vibe/scripts/workflow-lane-definitions.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { globMatcher } from "../../../skills/vibe/scripts/e2e-requirement.mjs";
import { laneRunCommit, witnessProblem } from "../../../skills/vibe/scripts/lane-run-witness.mjs";
import { LANE_RECORDS_FILE } from "../../../skills/vibe/scripts/lane-outcomes.mjs";
import { attestedNativeLanes } from "./native-lane-evidence.mjs";
import { quotedRulingOverride } from "./gate-override.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

// The operator's 2026-12-02 9:10 PM CST ruling requires adequate testing before PR create.
// The 11:58 PM CST ruling makes full CI and e2e checks advisory on existing PRs.
export const FULL_CI_GATE_SINCE = "2026-12-03T03:10:00Z";

/** Whether push-check asks the pre-PR checks of a row whose pull request was created at `createdAt` (null: none yet). */
export function pushCheckAsksPrePrChecks(createdAt) {
  return createdAt !== null && Date.parse(createdAt) >= Date.parse(FULL_CI_GATE_SINCE);
}

/** The override check name: `Vibe gate override: <ticket>: ci lanes: <reason quoting the ruling>`. */
export const CI_LANES_OVERRIDE = "ci lanes";

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const PNPM_WORKSPACE = "pnpm-workspace.yaml";
const COMPATIBILITY_TASK = "test:compatibility";
const NAMES = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;
const fullTest = (name) => `pnpm turbo run test --filter=${name} --force`;
const compatibilityTest = (name) => `pnpm --filter=${name} ${COMPATIBILITY_TASK}`;

/** Identify the exact full-task commands so local lane runs capture their own witness. */
export function fullPackageLaneCommand(command) {
  const name = /(?:^|\s)--filter=([^\s]+)/.exec(command)?.[1];
  return Boolean(name && NAMES.test(name) && [fullTest(name), compatibilityTest(name)].includes(command));
}

function gitStatus(worktree, args) {
  const result = spawnSync("git", ["-C", worktree, ...args], { stdio: "ignore" });
  if (result.error) throw result.error;
  return result.status;
}

function defaultAncestryNotice(worktree, head, fetched) {
  if (!fetched || gitStatus(worktree, ["merge-base", "--is-ancestor", fetched.oid, head]) === 0) return null;
  return `PR head ${head.slice(0, 12)} does not contain fetched ${fetched.ref.replace(/^refs\/remotes\//, "")} ${fetched.oid.slice(0, 12)}. Merge or rebase onto it and rerun the lanes`;
}

/** Whether the committed source uses pnpm and Turbo to define package test lanes. */
export function declaresPackageLanes(worktree, head) {
  const has = (file) => gitStatus(worktree, ["cat-file", "-e", `${head}:${file}`]) === 0;
  return has(PNPM_WORKSPACE) && (has("turbo.json") || has("turbo.jsonc"));
}

/** Derive whole tasks from committed workspace manifests and the diff against the fetched default. */
export function packageLaneRequirements(worktree, head) {
  if (!declaresPackageLanes(worktree, head)) return null;
  const fetched = fetchedDefaultBranch((...args) => git(worktree, args));
  const problem = fetched ? defaultAncestryNotice(worktree, head, fetched) : "fetch the default branch before checking package test lanes";
  if (problem) return { problem, lanes: [] };

  const patterns = (workspacePackages(git(worktree, ["show", `${head}:${PNPM_WORKSPACE}`])) ?? ["**"])
    .map((pattern) => ({ exclude: pattern.startsWith("!"), glob: globMatcher(pattern.replace(/^!/, "").replace(/^\.\//, "").replace(/\/$/, "")) }));
  const matches = (directory) => patterns.some(({ exclude, glob }) => !exclude && glob.test(directory))
    && !patterns.some(({ exclude, glob }) => exclude && glob.test(directory));
  const changed = git(worktree, ["diff", "--name-only", "--no-renames", "-z", fetched.oid, head, "--"]).split("\0").filter(Boolean);
  if (!changed.length) return { lanes: [] };
  const directories = readGitInventory(worktree, ["ls-tree", "-r", "--name-only", "-z", head])
    .split("\0").filter((file) => file.endsWith("/package.json")).map((file) => path.posix.dirname(file)).filter(matches);
  const workspace = new Set(directories);
  const touched = new Set();
  for (const file of changed) {
    // A nested workspace package owns its own paths.
    for (let directory = path.posix.dirname(file); directory !== "."; directory = path.posix.dirname(directory)) {
      if (!workspace.has(directory)) continue;
      touched.add(directory);
      break;
    }
  }
  const lanes = [];
  for (const directory of [...touched].sort()) {
    const { name, scripts } = capturedJson(git(worktree, ["show", `${head}:${directory}/package.json`]));
    const test = typeof scripts?.test === "string" && scripts.test.trim();
    const compatibility = typeof scripts?.[COMPATIBILITY_TASK] === "string" && scripts[COMPATIBILITY_TASK].trim();
    if (!test && !compatibility) continue;
    if (!NAMES.test(name ?? "")) throw new Error(`invalid workspace package name in ${directory}/package.json`);
    if (test) {
      const scriptsInOrder = test.split(/\s*&&\s*/u);
      const sublanes = scriptsInOrder.length > 1 && scriptsInOrder.every((step) => /^pnpm test:[a-z0-9:-]+$/u.test(step))
        ? scriptsInOrder.map((step) => step.slice("pnpm ".length)) : [];
      lanes.push({ name: `${name}#test`, command: fullTest(name), ...(sublanes.length ? { sublanes, packageName: name } : {}) });
    }
    if (compatibility) lanes.push({ name: `${name}#${COMPATIBILITY_TASK}`, command: compatibilityTest(name) });
  }
  return { lanes };
}

/**
 * Witness commands from passing repository test lane rows. The common Git directory allows the tester
 * to use another worktree at the same SHA. In-graph names list complete workspace package names.
 */
function ledgerLanePasses(worktree, head, required) {
  const passes = new Set();
  for (const { row } of attestedNativeLanes(worktree, head)) {
    const executed = new Set(row.lanes.filter(lane => lane.mode === "executed").map(({ lane }) => lane));
    for (const name of executed) {
      if (!name.startsWith("turbo test ")) {
        if (fullPackageLaneCommand(name)) passes.add(name);
        continue;
      }
      const packages = name.slice("turbo test ".length).split(" ");
      if (packages.every((name) => NAMES.test(name))) packages.forEach((name) => passes.add(fullTest(name)));
    }
    for (const { command, packageName, sublanes } of required) {
      if (sublanes?.every((script) => {
        const suffix = `pnpm --filter ${packageName} run ${script}`;
        const prerequisite = `pnpm --filter ${packageName} run build:prereqs && `;
        const variants = row.laneSet.filter((lane) => {
          const shell = lane.replace(/^(?:[A-Z][A-Z0-9_]*='[^']*' )+/u, "");
          return shell === suffix || shell === prerequisite + suffix;
        });
        return completeSuiteVariants(variants, executed);
      })) passes.add(command);
    }
  }
  return passes;
}

/** A split suite needs each advertised matrix leg, while a single unsharded run covers it in full. */
function completeSuiteVariants(variants, executed) {
  if (!variants.length || !variants.every(lane => executed.has(lane))) return false;
  const shards = variants.map(lane => /(?:^| )[A-Z0-9_]*SHARD='(\d+)\/(\d+)'(?= )/u.exec(lane));
  if (shards.every(shard => !shard)) return true;
  const total = Number(shards[0]?.[2]);
  return total > 0 && variants.length === total && new Set(shards.map(shard => Number(shard?.[1]))).size === total
    && shards.every(shard => Number(shard?.[2]) === total && Number(shard?.[1]) >= 1 && Number(shard?.[1]) <= total);
}

function missingPackageLanes(worktree, head, lanes, ledger) {
  if (!lanes.length) return lanes;
  const executed = ledgerLanePasses(worktree, head, lanes);
  const records = ledger.records.filter((record) => record?.head === head && laneRunCommit(record) === head
    && record.result === "pass" && record.targeted === undefined);
  const source = committedSourceIdentity(worktree, head);
  return lanes.filter(({ command }) => !executed.has(command) && !records.some((record) => record.command === command
    && record.source?.head === head && record.source.treeSha256 === source.treeSha256
    && record.source.diffSha256 === source.diffSha256 && record.witness && !witnessProblem(record)));
}

/** The package requirements and remaining work. This computation never runs a test or writes a record. */
export function packageLaneStatus(worktree, head) {
  const requirements = packageLaneRequirements(worktree, head);
  if (!requirements) return null;
  const ledger = requirements.lanes.length ? laneRecords(worktree) : { records: [] };
  return { ...requirements, problem: [requirements.problem, ledger.problem].filter(Boolean).join("\n") || null,
    missing: missingPackageLanes(worktree, head, requirements.lanes, ledger) };
}

/** Readiness text for the same package lanes at PR create and in advisory checks. */
export function packageLaneNotice(worktree, head) {
  const status = packageLaneStatus(worktree, head);
  if (status?.problem) return status.problem;
  if (!status?.missing.length) return null;
  return `PR head ${head.slice(0, 12)} needs witnessed whole package lanes: ${status.missing.map(({ command }) => command).join(", ")}. `
    + `Run full-ci-check.mjs report --worktree ${worktree} for the required commands`;
}

/** The declared workflow's path and lanes at `head`, or null when the repository declares no github-workflow lane source there. */
export function declaredWorkflowLanes(worktree, head) {
  let source;
  try { source = capturedJson(git(worktree, ["show", `${head}:vibe-handoff-paths.json`])).laneSource; }
  catch { return null; }
  if (source?.kind !== "github-workflow" || typeof source.path !== "string") return null;
  return { path: source.path, lanes: workflowLaneDefinitions(git(worktree, ["show", `${head}:${source.path}`])) };
}

/** The lane records pre-pr-lanes.mjs keeps in the worktree's git dir. */
function laneRecords(worktree) {
  const file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]).trim(), LANE_RECORDS_FILE);
  try {
    const records = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(records)) throw new Error("expected a JSON array");
    return { records };
  } catch (error) {
    return { records: [], ...(error.code === "ENOENT" ? {} : { problem: `lane ledger ${file} could not be read: ${error.message}` }) };
  }
}

/** The declared workflow lanes with no witnessed passing run of `head`'s tree, as `[{ name, command }]`; [] when none are declared. */
export function unrunCiLanes(worktree, head, { exactCommit = false, declared = declaredWorkflowLanes(worktree, head), records } = {}) {
  if (!declared) return [];
  records ??= laneRecords(worktree).records;
  if (!records.length) return declared.lanes;
  const tree = committedSourceIdentity(worktree, head).treeSha256;
  return declared.lanes.filter(({ command }) => !records.some((record) => record?.command === command && record.result === "pass"
    && (!exactCommit || (record.head === head && record.source?.head === head && laneRunCommit(record) === head))
    && record.targeted === undefined && record.source?.treeSha256 === tree && !witnessProblem(record)));
}

function workflowLaneStatus(worktree, head, { bodyText = "", binding = null, branch } = {}) {
  const bitbucket = checkoutBitbucket(worktree);
  const declared = hostCiDefinition(bitbucket?.kind, worktree, head, declaredWorkflowLanes);
  const fetched = declared ? fetchedDefaultBranch((...args) => git(worktree, args)) : null;
  const problem = defaultAncestryNotice(worktree, head, fetched);
  if (problem) return { declared, problem, missing: [] };
  if (bitbucket) {
    const pipeline = pipelineEvidenceProblem(bitbucket, declared, head, branch ?? git(worktree, ["branch", "--show-current"]).trim());
    const covered = pipeline && quotedRulingOverride(typeof bodyText === "function" ? bodyText() : bodyText, binding, CI_LANES_OVERRIDE);
    return { declared, bitbucket: true, problem: covered ? null : pipeline, missing: [] };
  }
  const ledger = declared ? laneRecords(worktree) : { records: [] };
  return { declared, problem: ledger.problem ?? null,
    missing: unrunCiLanes(worktree, head, { exactCommit: Boolean(fetched), declared, records: ledger.records }) };
}

/** Get the chat decision lanes, or the existing evidence requirement for direct Bitbucket publication. */
export function prCiLaneStatus(worktree, head, options) {
  const workflow = workflowLaneStatus(worktree, head, options);
  if (workflow.bitbucket) {
    return { problem: workflow.problem ?? packageLaneNotice(worktree, head), missing: [] };
  }
  const packages = packageLaneStatus(worktree, head);
  return {
    problem: [...new Set([workflow.problem, packages?.problem].filter(Boolean))].join("\n") || null,
    missing: [...workflow.missing.map((lane) => ({ ...lane, kind: "workflow" })),
      ...(packages?.missing ?? []).map((lane) => ({ ...lane, kind: "package" }))],
  };
}

/** The push-check advisory. It only reads bodyText when CI evidence is missing. */
export function fullCiProblem(worktree, head, { bodyText = "", binding = null, branch } = {}) {
  const { problem, missing: unrun } = workflowLaneStatus(worktree, head, { bodyText, binding, branch });
  if (problem) return problem;
  if (!unrun.length || quotedRulingOverride(typeof bodyText === "function" ? bodyText() : bodyText, binding, CI_LANES_OVERRIDE)) {
    return packageLaneNotice(worktree, head);
  }
  return `every CI workflow job runs in full on the exact head before a pull request, and ${unrun.length} have no witnessed passing run of ${head.slice(0, 12)}: `
    + `${unrun.map(({ name }) => name).join(", ")}; full-ci-check.mjs report --worktree ${worktree} names each job's run, `
    + `or add "Vibe gate override: <ticket>: ${CI_LANES_OVERRIDE}: <the quoted ruling>"`;
}

/** Write the declared workflow's lane report for `head` (the JSON pre-pr-lanes.mjs takes as --report) into the git dir. */
export function writeWorkflowLaneReport(worktree, head) {
  const declared = declaredWorkflowLanes(worktree, head);
  if (!declared) throw new Error("the repository declares no github-workflow lane source in vibe-handoff-paths.json");
  const content = git(worktree, ["show", `${head}:${declared.path}`]);
  const file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]).trim(), "vibe-ci-lane-report.json");
  writeFileSync(file, `${JSON.stringify({ source: { kind: "github-workflow", path: declared.path, commit: head, sha256: createHash("sha256").update(content).digest("hex") },
    matches: declared.lanes.map(({ name, command }) => ({ name, command })) }, null, 2)}\n`);
  return file;
}

function main(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { worktree: { type: "string" } } });
  if (positionals[0] !== "report" || !values.worktree) throw new Error("usage: full-ci-check.mjs report --worktree <path>");
  const head = git(values.worktree, ["rev-parse", "HEAD"]).trim();
  if (checkoutBitbucket(values.worktree)) {
    const problem = fullCiProblem(values.worktree, head);
    if (problem) process.stdout.write(`UNRUN ${problem}\n`);
    else process.stdout.write(`PASS Bitbucket CI for ${head}\n`);
    return problem ? 1 : 0;
  }
  const packages = packageLaneStatus(values.worktree, head);
  if (packages?.problem) throw new Error(packages.problem);
  const { declared, problem, missing: unrun } = workflowLaneStatus(values.worktree, head);
  if (problem) throw new Error(problem);
  if (packages?.lanes.length) {
    const file = path.join(git(values.worktree, ["rev-parse", "--absolute-git-dir"]).trim(), "vibe-package-lane-report.txt");
    writeFileSync(file, packages.lanes.map(({ command }) => `    ${command}\n`).join(""));
    process.stdout.write(`REPORT ${file}\n`);
    for (const { name, command } of packages.missing) process.stdout.write(`UNRUN ${name}: ${command}\n`);
  }
  if (!declared && packages) return packages.missing.length ? 1 : 0;
  process.stdout.write(`REPORT ${writeWorkflowLaneReport(values.worktree, head)}\n`);
  for (const { name } of unrun) process.stdout.write(`UNRUN ${name}\n`);
  return unrun.length || packages?.missing.length ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}
