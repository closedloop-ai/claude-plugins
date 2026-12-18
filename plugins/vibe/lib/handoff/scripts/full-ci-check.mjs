// Surface the lanes owed for a pull request's committed head.
// Workflow repositories declare their jobs in vibe-handoff-paths.json. pnpm/Turbo workspaces declare package tests
// and compatibility scripts in their manifests. Focused tests remain useful for development.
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
import { githubRepository } from "../../vibe/scripts/github-remote.mjs";
import { workflowLaneDefinitions, workspacePackages } from "../../vibe/scripts/workflow-lane-definitions.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { globMatcher } from "../../../skills/vibe/scripts/e2e-requirement.mjs";
import { laneRunCommit, PACKAGE_SELECTION_KEYS, witnessProblem } from "../../../skills/vibe/scripts/lane-run-witness.mjs";
import { mergedMainRecordCheck } from "../../../skills/vibe/scripts/merged-main-proof.mjs";
import { LANE_RECORDS_FILE } from "../../../skills/vibe/scripts/lane-outcomes.mjs";
import { nativeReceiptCoversPackage, verifiedNativeReceipts, workflowReceiptPasses } from "./native-lane-evidence.mjs";
import { quotedRulingOverride } from "./gate-override.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { deferredPolicyAdvisory } from "../../vibe/scripts/policy-advisory-deferred.mjs";
import { changedTestLanes } from "./changed-test-lanes.mjs";

/** The override check name: `Vibe gate override: <ticket>: ci lanes: <reason quoting the ruling>`. */
export const CI_LANES_OVERRIDE = "ci lanes";

/** Recovery instructions shared by CI readiness and pre-PR lane checks. */
export const MERGED_MAIN_PROOF_NOTICE = "Run lanes on a detached merged-main proof and use pre-pr-lanes.mjs record --merged-main <fetched default SHA> with its run witness. Merge the default branch only if git merge-tree reports a conflict";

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
  return `PR head ${head.slice(0, 12)} does not contain fetched ${fetched.ref.replace(/^refs\/remotes\//, "")} ${fetched.oid.slice(0, 12)}. ${MERGED_MAIN_PROOF_NOTICE}`;
}

/** Whether the committed source uses pnpm and Turbo to define package test lanes. */
export function declaresPackageLanes(worktree, head) {
  const has = (file) => gitStatus(worktree, ["cat-file", "-e", `${head}:${file}`]) === 0;
  return has(PNPM_WORKSPACE) && (has("turbo.json") || has("turbo.jsonc"));
}

function mergedLaneEvidence(worktree, head, records) {
  const verify = mergedMainRecordCheck(worktree, head);
  const verified = new Set();
  let proof;
  for (const record of records) {
    if (record?.ranOn?.mergedMain === undefined || record.result !== "pass" || record.targeted !== undefined) continue;
    const result = verify(record);
    if (result.problem) continue;
    proof = result.proof;
    verified.add(record);
  }
  return { proof, verified };
}

/** Derive changed tests or whole tasks from committed workspace manifests and the candidate diff. */
export function packageLaneRequirements(worktree, head) {
  const { proof } = mergedLaneEvidence(worktree, head, laneRecords(worktree).records);
  return packageRequirements(worktree, head, proof);
}

function packageRequirements(worktree, head, proof) {
  const fetched = fetchedDefaultBranch((...args) => git(worktree, args));
  const problem = proof ? null : fetched ? defaultAncestryNotice(worktree, head, fetched) : "fetch the default branch before checking package test lanes";
  const comparison = proof?.tree ?? head;
  const targeted = !problem && changedTestLanes(worktree, proof?.base ?? fetched?.oid, comparison);
  if (targeted) return { lanes: targeted, targeted: true };
  if (!declaresPackageLanes(worktree, comparison)) return null;
  const base = proof?.base ?? fetched?.oid;
  if (!base) return { problem, lanes: [] };

  const patterns = (workspacePackages(git(worktree, ["show", `${comparison}:${PNPM_WORKSPACE}`])) ?? ["**"])
    .map((pattern) => ({ exclude: pattern.startsWith("!"), glob: globMatcher(pattern.replace(/^!/, "").replace(/^\.\//, "").replace(/\/$/, "")) }));
  const matches = (directory) => patterns.some(({ exclude, glob }) => !exclude && glob.test(directory))
    && !patterns.some(({ exclude, glob }) => exclude && glob.test(directory));
  let changed;
  try {
    changed = git(worktree, ["diff", "--name-only", "--no-renames", "-z",
      ...(problem ? [`${base}...${head}`] : [base, comparison]), "--"]).split("\0").filter(Boolean);
  } catch (error) {
    if (!problem) throw error;
    return { problem, lanes: [] };
  }
  if (!changed.length) return { ...(problem ? { problem } : {}), lanes: [] };
  const directories = readGitInventory(worktree, ["ls-tree", "-r", "--name-only", "-z", comparison])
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
    const { name, scripts } = capturedJson(git(worktree, ["show", `${comparison}:${directory}/package.json`]));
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
  return { ...(problem ? { problem } : {}), lanes };
}

/** Credit the committed packages and declared suites covered by an authenticated native receipt. */
function nativeLanePasses(worktree, head, required) {
  const receipts = verifiedNativeReceipts(worktree, head);
  return new Set(required.filter(({ name, sublanes }) => {
    const [packageName, script] = name.split("#");
    return receipts.some(receipt => nativeReceiptCoversPackage(receipt, { packageName, script, sublanes }));
  }).map(({ command }) => command));
}

function missingPackageLanes(worktree, head, lanes, ledger, targeted, merged) {
  if (!lanes.length) return lanes;
  const executed = targeted ? new Set() : nativeLanePasses(worktree, head, lanes);
  const records = ledger.records.filter((record) => record?.head === head && (laneRunCommit(record) === head || merged.has(record))
    && record.result === "pass" && record.targeted === undefined
    // The exact changed-test command clears the CI shard selectors itself.
    && (targeted || PACKAGE_SELECTION_KEYS.every(key => record.environment?.[key] === null || record.environment?.[key] === "")));
  const source = committedSourceIdentity(worktree, head);
  return lanes.filter(({ command }) => !executed.has(command) && !records.some((record) => record.command === command
    && record.source?.head === head && record.source.treeSha256 === source.treeSha256
    && record.source.diffSha256 === source.diffSha256 && record.witness && (merged.has(record) || !witnessProblem(record))));
}

/** The package requirements and remaining work. This computation never runs a test or writes a record. */
export function packageLaneStatus(worktree, head) {
  const ledger = laneRecords(worktree);
  const evidence = mergedLaneEvidence(worktree, head, ledger.records);
  const requirements = packageRequirements(worktree, head, evidence.proof);
  if (!requirements) return null;
  return { ...requirements, problem: [requirements.problem, requirements.lanes.length && ledger.problem].filter(Boolean).join("\n") || null,
    missing: missingPackageLanes(worktree, head, requirements.lanes, ledger, requirements.targeted, evidence.verified) };
}

/** Readiness text for the same package lanes at PR create and in advisory checks. */
export function packageLaneNotice(worktree, head) {
  const status = packageLaneStatus(worktree, head);
  if (status?.problem) return status.problem;
  if (!status?.missing.length) return null;
  return `PR head ${head.slice(0, 12)} needs witnessed ${status.targeted ? "changed tests" : "whole package lanes"}: ${status.missing.map(({ command }) => command).join(", ")}. `
    + `Run full-ci-check.mjs report --worktree ${worktree} for the required commands`;
}

/** The declared workflow's path and lanes at `head`, or null when the repository declares no github-workflow lane source there. */
export function declaredWorkflowLanes(worktree, head) {
  let source;
  try { source = capturedJson(git(worktree, ["show", `${head}:vibe-handoff-paths.json`])).laneSource; }
  catch { return null; }
  if (source?.kind !== "github-workflow" || typeof source.path !== "string") return null;
  const content = git(worktree, ["show", `${head}:${source.path}`]);
  return {
    path: source.path,
    source: { kind: source.kind, path: source.path, commit: head, sha256: createHash("sha256").update(content).digest("hex") },
    lanes: workflowLaneDefinitions(content),
  };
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
  if (workflowReceiptPasses(worktree, head, declared)) return [];
  records ??= laneRecords(worktree).records;
  if (!records.length) return declared.lanes;
  const tree = committedSourceIdentity(worktree, head).treeSha256;
  const { verified } = mergedLaneEvidence(worktree, head, records);
  const equivalent = new Set([head]);
  if (exactCommit) {
    const gitTree = git(worktree, ["rev-parse", `${head}^{tree}`]).trim();
    let revision = head;
    // Credit the original receipt, without rebinding it, when a first-parent merge added no bytes.
    for (;;) {
      const [, first, second] = git(worktree, ["rev-list", "--parents", "-n", "1", revision]).trim().split(" ");
      if (!second || git(worktree, ["rev-parse", `${first}^{tree}`]).trim() !== gitTree) break;
      equivalent.add(first);
      revision = first;
    }
  }
  const cloudCheckout = records.some(record => record?.ranOn?.source === "cloud-worker") ? cloudWorkflowCheckout(worktree, head) : null;
  return declared.lanes.filter(({ name, command }) => !records.some((record) => record?.command === command && record.result === "pass"
    && (!exactCommit || (equivalent.has(record.head) && record.source?.head === record.head
      && (laneRunCommit(record) === record.head || verified.has(record))))
    && record.targeted === undefined && record.source?.treeSha256 === tree
    && (record.ranOn?.source === "cloud-worker" ? cloudCheckout : record.witness)
    && (verified.has(record) || !witnessProblem(record, { workflow: {
      ...cloudCheckout, lane: name, source: { ...declared.source, commit: record.head },
    } }))));
}

function cloudWorkflowCheckout(worktree, head) {
  try {
    const repository = githubRepository(git(worktree, ["config", "--get", "remote.origin.url"]));
    return repository ? { repository, gitTree: git(worktree, ["rev-parse", "--verify", `${head}^{tree}`]).toString().trim() } : null;
  } catch { return null; }
}

function workflowLaneStatus(worktree, head, { bodyText = "", binding = null, branch } = {}) {
  const bitbucket = checkoutBitbucket(worktree);
  const declared = hostCiDefinition(bitbucket?.kind, worktree, head, declaredWorkflowLanes);
  const fetched = declared ? fetchedDefaultBranch((...args) => git(worktree, args)) : null;
  if (bitbucket) {
    const pipeline = pipelineEvidenceProblem(bitbucket, declared, head, branch ?? git(worktree, ["branch", "--show-current"]).trim());
    const covered = pipeline && quotedRulingOverride(typeof bodyText === "function" ? bodyText() : bodyText, binding, CI_LANES_OVERRIDE);
    return { declared, bitbucket: true, problem: covered ? null : pipeline, missing: [] };
  }
  const ledger = declared ? laneRecords(worktree) : { records: [] };
  const { proof } = mergedLaneEvidence(worktree, head, ledger.records);
  const base = proof?.base ?? (!defaultAncestryNotice(worktree, head, fetched) ? fetched?.oid : null);
  return { declared, problem: ledger.problem ?? null,
    missing: changedTestLanes(worktree, base, proof?.tree ?? head) ? []
      : unrunCiLanes(worktree, head, { exactCommit: Boolean(fetched), declared, records: ledger.records }) };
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

/** Describe missing CI evidence for a pull request head. Read bodyText only when evidence is missing. */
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
  const file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]).trim(), "vibe-ci-lane-report.json");
  writeFileSync(file, `${JSON.stringify({ source: declared.source,
    matches: declared.lanes.map(({ name, command }) => ({ name, command })) }, null, 2)}\n`);
  return file;
}

function main(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { worktree: { type: "string" } } });
  if (positionals[0] !== "report" || !values.worktree) throw new Error("usage: full-ci-check.mjs report --worktree <path>");
  const head = git(values.worktree, ["rev-parse", "HEAD"]).trim();
  const warn = (found) => deferredPolicyAdvisory({ code: "CI_LANES_UNPROVEN", worktree: values.worktree, found: `${found} for ${head}`,
    suggest: "run each UNRUN lane on this exact head or record its witnessed run, then report again" });
  if (checkoutBitbucket(values.worktree)) {
    const problem = fullCiProblem(values.worktree, head);
    if (problem) {
      process.stdout.write(`UNRUN ${problem}\n`);
      warn(problem);
    } else process.stdout.write(`PASS Bitbucket CI for ${head}\n`);
    return 0;
  }
  const packages = packageLaneStatus(values.worktree, head);
  const { declared, problem, missing: unrun } = workflowLaneStatus(values.worktree, head);
  for (const found of new Set([packages?.problem, problem].filter(Boolean))) {
    process.stdout.write(`UNRUN ${found}\n`);
    warn(found);
  }
  if (packages?.lanes.length) {
    const file = path.join(git(values.worktree, ["rev-parse", "--absolute-git-dir"]).trim(), "vibe-package-lane-report.txt");
    writeFileSync(file, packages.lanes.map(({ command }) => `    ${command}\n`).join(""));
    process.stdout.write(`REPORT ${file}\n`);
    for (const { name, command } of packages.missing) process.stdout.write(`UNRUN ${name}: ${command}\n`);
  }
  const workflow = !((!declared || packages?.targeted) && packages);
  if (workflow) {
    process.stdout.write(`REPORT ${writeWorkflowLaneReport(values.worktree, head)}\n`);
    for (const { name } of unrun) process.stdout.write(`UNRUN ${name}\n`);
  }
  const owed = [...(packages?.missing ?? []), ...(workflow ? unrun : [])].map(({ name }) => name);
  if (owed.length) warn(`${owed.length} CI lanes have no witnessed passing run: ${owed.join(", ")}`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}
