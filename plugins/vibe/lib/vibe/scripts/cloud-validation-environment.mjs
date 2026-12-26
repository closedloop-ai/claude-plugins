import { e2eIdentityMeasurement } from "./cloud-e2e-identity.mjs";
import { bootstrapCommand, cloudRecipe, recipeProvider, toolingRoot } from "./cloud-validation-recipes.mjs";
import { capturedJson } from "./captured-json.mjs";
import { ARTIFACT_MARKER, DIAGNOSTIC_LABEL, FAILURES_LABEL, LANE_FAILURES_LABEL, MACHINE_OUTCOMES, MISSING_RESULT_BRANCH, OUTCOMES_MARKER, PUBLICATION_MARKER, TEST_FAILURES_LABEL, probeFailureLine } from "./cloud-outcome-artifact.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { recoverValidationReservation, withCloudValidationAdmission } from "./cloud-validation-admission.mjs";
import { withFailureDiagnosticStatus, withValidationReportLock } from "./cloud-validation-report.mjs";
import { TERMINAL } from "./cloud-receipts.mjs";
import { canonicalCloudArgv, cloudTurboTasks, cloudTypecheckArgv, HOST_SETUP_WARNING, routeArgv, TOOL_REPO, validTool } from "./cloud-validation-host.mjs";
import { restoreValidationRun } from "./cloud-routines.mjs";
import { CLOUD_CAPABILITIES_LANE, CLOUD_CAPABILITIES_COMMAND } from "./cloud-check-command.mjs";
import { checkEnvironmentPin, checkOrganizationPin, claudeIdentity } from "./cloud-account-pin.mjs";
import { cloudcheckProofIdentity } from "./cloudcheck-proof.mjs";
import { regularJson, writeAtomic } from "./owned-state.mjs";
import { isManagedWebLane } from "./cloud-validation-container.mjs";
import { isClaudeEvalCommand } from "./cloud-session-eval.mjs";
import { HOST_LANE_PROGRESS, hostLaneBatches } from "./cloud-host-lifecycle.mjs";
import { policyAdvisory } from "./policy-advisory.mjs";
import { reportResultCommits } from "./cloud-result-commit.mjs";
import { CLOUD_PERMISSION_DENIED, HOST_BATCH_UNAVAILABLE } from "./cloud-validation-log.mjs";
import { cloudToolModules, pinnedToolSetup } from "./cloud-tool-modules.mjs";

export const CLOUD_PORT_RANGE_UNAVAILABLE = "CLOUD_PORT_RANGE_UNAVAILABLE";
export const CLOUD_LANES_UNAVAILABLE = "CLOUD_LANES_UNAVAILABLE";
const HEAVY_SLOT = "fleet.sh <orchDir> remote slot heavy";

const PROOF_SCHEMA = "vibe.cloud-runtime-proof/1";
// Reuse a probe across a workday's validations while allowing for changes within the same environment ID.
export const PROOF_MAX_MS = 8 * 60 * 60_000;
// An expired proof still lets validate renew it and lets a refusal name its expiry, so its file goes only after a week.
const PROOF_KEEP_MS = 7 * 24 * 60 * 60_000;
const SHA = /^[a-f0-9]{40}$/;
const PROOF_KEYS = ["workspace", "nonRoot", "ports", "chromium", "gitUtc"];
const OPTIONAL_PROOF_KEYS = ["controlNamespace", "controlPortPairs", "chromium1254", "docker", "dockerBootstrap", "display", "zsh", "uv", "python313", "node24", "pnpm"];
const API_TEST = cloudRecipe.apiTestPattern ? new RegExp(cloudRecipe.apiTestPattern) : null;
export { TOOL_REPO, validTool } from "./cloud-validation-host.mjs";
export const HOST_MODULE = "cloud-validation-host.mjs";
const BATCH_PROTOCOL = "^export const HOST_BATCH_PROTOCOL = 1;";
const INTERRUPTED_OUTPUT_PROTOCOL = /^export const HOST_INTERRUPTED_OUTPUT_PROTOCOL = 1;$/m;
const VALIDATE_COMMAND = `node ${toolingRoot}/lib/vibe/scripts/cloud-worker.mjs validate`;
const PROBE_REQUEST_FILE = "--request cloud-capabilities-request.json";
const PROBE_COMMAND = `${VALIDATE_COMMAND} ${PROBE_REQUEST_FILE}`;
// `validate` answers from a saved passing result while it is current. This one always measures.
const MEASURE_AGAIN_COMMAND = `node ${toolingRoot}/lib/vibe/scripts/cloud-worker.mjs check --probe ${PROBE_REQUEST_FILE}`;
const PROBE_REQUEST = 'with `lanes: [{"name":"cloud-capabilities"}]`';
const CONTROL_PORTS = /(?:--filter(?:=|\s+)|-F\s+)(?:@repo\/)?control\b|\bpkgs-a\b|\bweb-stack-env\b/i;
const AFFECTED = new Map([
  ["controlNamespace", CONTROL_PORTS],
  ["workspace", /(?:\bdesktop\b|\btest:renderer\b|renderer-tests)/i],
  ["nonRoot", /(?:\bpnpm\s+typecheck\b|upload-sourcemaps|--filter(?:=|\s+)(?:@repo\/)?(?:app|control)\b|\bturbo\s+(?:run\s+)?typecheck\b|\bpkgs-a\b|\btest:lint\b|\bweb-stack-env\b)/i],
  ["ports", /(?:--filter(?:=|\s+)(?:@repo\/)?control\b|\bpkgs-a\b|\bweb-stack-env\b|\bdesktop\b)/i],
  ["chromium", /(?:\bbranches-plays\b|test:storybook|playwright|\bdesktop\b)/i],
  ["gitUtc", /(?:test:gardener|\bgardener\b)/i],
]);

const digest = (value) => createHash("sha256").update(value).digest("hex");

/** Name the requested tooling source and the inputs for a replacement capability run. `again` replaces a proof that is still current. */
function probeRecovery(tool, { again = false } = {}) {
  const checkout = validTool(tool)
    ? `the ${TOOL_REPO} checkout at commit ${tool.commit} from ${tool.ref}`
    : "the exact tooling checkout";
  return `Run \`${again ? MEASURE_AGAIN_COMMAND : PROBE_COMMAND}\` ${PROBE_REQUEST} using ${checkout} as the request's worktree and the same pinned account and environment`;
}

const proofDirectory = (home) => path.join(home, ".codex", "vibe", "cloud", "runtime-proof");
const pinScopes = ({ environmentId, accountUuid, organizationUuid }) => [environmentId, accountUuid, organizationUuid ?? ""];
const proofScope = (pin) => digest([pin.environmentId, pin.accountUuid, pin.organizationUuid].filter(Boolean).join("\0"));
const PROOF_FILE = /^[a-f0-9]{64}(?:\.[a-f0-9]{64})?\.json$/;
const sameTool = (left, right) => left.commit === right?.commit && left.ref === right?.ref;

/** The newest proof of an account and environment. It is the only file a vibe before 1.1.241 reads and writes. */
const latestProofPath = (home, pin) => path.join(proofDirectory(home), `${proofScope(pin)}.json`);

/** The proof of one tooling commit and ref. An older vibe skips this file name. */
const toolProofPath = (home, pin, tool) =>
  path.join(proofDirectory(home), `${proofScope(pin)}.${digest([tool.commit, tool.ref].join("\0"))}.json`);

const repositoryProofPath = (home, pin, repository) => path.join(path.dirname(proofDirectory(home)), "repository-proof",
  digest([...pinScopes(pin), repository].join("\0")) + ".json");

export const localTime = at => new Date(at).toLocaleString("en-US", {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});

/** One renewal of a pinned tooling proof runs at a time on this machine. Another tooling commit does not wait for it. */
export const toolProofLock = (home, pin, tool) => `${toolProofPath(home, pin, tool)}.renewal.lock`;

/** The proof for a second repository: `current`, `expired` or `unusable`, with the reason. `again`: only a new measurement helps. */
export function cloudRepositoryProof(repository, { home, pin, env, account, tool, now = Date.now() }) {
  const unusable = reason => ({ state: "unusable", reason });
  if (!pin) return unusable("the Claude account and environment are not pinned with `cloud-worker.mjs pin`");
  const problem = checkEnvironmentPin(env, pin, account);
  if (problem) return unusable(problem.message);
  const aged = (at, subject) => now - at <= PROOF_MAX_MS ? { state: "current" }
    : { state: "expired", reason: `${subject} expired at ${localTime(at + PROOF_MAX_MS)}` };
  if (tool) {
    const proofs = proofsFor(home, pin, now);
    const proof = proofs.find(row => sameTool(row.tool, tool));
    const wanted = `commit ${tool.commit} from ${tool.ref}`;
    if (!proof) {
      const [other] = proofs;
      return unusable(other ? `the capability proof is for commit ${other.tool.commit} from ${other.tool.ref}, not for ${wanted}`
        : `there is no capability proof for tooling ${wanted}`);
    }
    if (!proof.checks?.workspace) return { ...unusable(`the capability probe of ${localTime(proof.at)} could not use its workspace`), again: true };
    return aged(proof.at, `the capability proof for tooling ${wanted}`);
  }
  let prior;
  try { prior = regularJson(repositoryProofPath(home, pin, repository)); } catch { /* No verified checkout. */ }
  if (!prior?.sessionId || prior.repository !== repository || !Number.isFinite(prior.at) || now < prior.at) {
    return unusable("no validation of that repository is recorded there");
  }
  return aged(prior.at, "its last recorded validation");
}

/** Require evidence from the pinned Claude environment before asking it to fetch a second repository. */
export function requireCloudRepository(repository, options) {
  const { state, reason, again } = cloudRepositoryProof(repository, options);
  if (state === "current") return;
  const fix = options.tool ? probeRecovery(options.tool, { again })
    : `Run \`${VALIDATE_COMMAND} --request <request for ${repository}>\` on the same pinned account and environment first`;
  const error = new Error(`CLOUD_GIT_ACCESS_UNAVAILABLE: no verified Claude cloud checkout of ${repository} in the pinned environment: ${reason}. ${fix}.`);
  error.code = "CLOUD_GIT_ACCESS_UNAVAILABLE";
  throw error;
}

/** Remember a provider-bound, verified primary checkout for a later secondary Git fetch. */
export function recordCloudRepository({ home, pin, account }, result, receipt) {
  const at = Date.parse(receipt.startedAt);
  if (!pin || result.verification === "unverified" || result.provenance?.remote !== "true" ||
      result.provenance.commit !== receipt.commit || !result.provenance.gitTree || !result.repository ||
      receipt.status !== "completed" || !receipt.sessionId || receipt.accountUuid !== pin.accountUuid ||
      receipt.organizationUuid !== pin.organizationUuid || !Number.isFinite(at) ||
      !receipt.environment || checkEnvironmentPin(receipt.environment, pin, account)) return;
  writeAtomic(repositoryProofPath(home, pin, result.repository), { repository: result.repository, sessionId: receipt.sessionId, at });
}

function readProof(home, file, now) {
  let record;
  try { record = regularJson(file); } catch { return null; }
  if (record?.schema !== PROOF_SCHEMA || typeof record.environmentId !== "string" || typeof record.accountUuid !== "string" ||
    !validTool(record.tool) || ![latestProofPath(home, record), toolProofPath(home, record, record.tool)].includes(file) || typeof record.sessionId !== "string" || !record.sessionId ||
    !Number.isFinite(record.at) || record.at > now) return null;
  return record;
}

const proofFiles = (home) => readdirSync(proofDirectory(home)).filter((name) => PROOF_FILE.test(name));

/** Every readable proof of this account and environment, newest first. Each caller picks its tooling commit and ref. */
function proofsFor(home, pin, now) {
  let files;
  try { files = proofFiles(home); } catch { return []; }
  const scope = proofScope(pin) + ".";
  return files.filter((name) => name.startsWith(scope)).map((name) => readProof(home, path.join(proofDirectory(home), name), now))
    .filter(Boolean).sort((left, right) => right.at - left.at);
}

/** Store a measurement beside the proofs of other tooling. Only a measurement of the same tooling replaces one that is newer. */
function storeProof(home, record) {
  const now = Math.max(Date.now(), record.at);
  const latest = latestProofPath(home, record);
  const held = readProof(home, latest, now);
  const same = held && sameTool(held.tool, record.tool);
  // An older vibe has its proof only in this file, so give that proof its own file before replacing it.
  if (held && !same && now - held.at <= PROOF_KEEP_MS) {
    const own = toolProofPath(home, held, held.tool);
    if (!(readProof(home, own, now)?.at >= held.at)) writeAtomic(own, held);
  }
  writeAtomic(toolProofPath(home, record, record.tool), record);
  if (!held || same || held.at <= record.at) writeAtomic(latest, record);
  // The newest measurement of each environment stays at any age: the setup check reads which tools it found.
  for (const name of proofFiles(home).filter((file) => file.split(".").length === 3)) {
    const file = path.join(proofDirectory(home), name);
    if (now - readProof(home, file, now)?.at > PROOF_KEEP_MS) rmSync(file, { force: true });
  }
}

/** Inspect other records only for a refusal reason. They cannot admit a lane. */
function missingProof(home, { environmentId, currentAccount, pin, now }) {
  const directory = proofDirectory(home);
  let files;
  try { files = proofFiles(home); }
  catch (error) { return error.code === "ENOENT" ? null : "the capability proof records could not be read"; }
  if (!files.length) return null;
  if (!pin) return "the requested environment and Claude account are not pinned";
  const mismatches = [pin.environmentId !== environmentId && "the requested environment differs from the pinned environment",
    !currentAccount ? "the current Claude account could not be verified" : currentAccount !== pin.accountUuid && "the signed-in account differs from the pinned account"].filter(Boolean);
  if (mismatches.length) return mismatches.join(". ");
  const records = files.map((name) => readProof(home, path.join(directory, name), now)).filter(Boolean);
  if (!records.length || records.some((row) => row.environmentId === environmentId && row.accountUuid === currentAccount)) {
    return "the capability proof for the requested environment and account could not be verified";
  }
  const sameEnvironment = records.some((row) => row.environmentId === environmentId);
  const sameAccount = records.some((row) => row.accountUuid === currentAccount);
  if (sameEnvironment && !sameAccount) return "there is no capability proof for the signed-in account in the requested environment";
  if (sameAccount && !sameEnvironment) return "there is no capability proof for the requested environment on the signed-in account";
  return "there is no capability proof that pairs the requested environment with the signed-in account";
}

/**
 * The last capability measurement for this exact environment and signed-in account at any age, and whether it is still
 * fresh enough for admission. Only admission needs a fresh one; a stale one still shows which tools the setup installed.
 */
export function lastSetupMeasurement(home, pin, accountUuid, environmentId, now = Date.now()) {
  if (!pin || pin.environmentId !== environmentId || pin.accountUuid !== accountUuid) return null;
  const [proof] = proofsFor(home, pin, now);
  return proof ? { checks: proof.checks ?? {}, at: proof.at, fresh: now - proof.at <= PROOF_MAX_MS, ...(proof.nodeMajor ? { nodeMajor: proof.nodeMajor } : {}), ...(proof.e2eIdentity ? { e2eIdentity: proof.e2eIdentity } : {}) } : null;
}

function laneCommands(lane) {
  if (!lane.workflow) return [lane.command];
  const { workflow, job } = JSON.parse(lane.command);
  return job.steps.flatMap((step) => {
    if (!step.run) return [];
    const directory = step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"];
    return directory && directory === cloudRecipe.apiDirectory ? [step.run.replace(/(^|\n)(\s*)pnpm\s+/g, `$1$2pnpm --dir ${directory} `)] : [step.run];
  });
}

/** A syntax-only Node check reads the source as input without loading the package or its runtime. */
export function syntaxOnlyLane(command) {
  if (typeof command !== "string" || !/^node\s+(?:--check|-c)\s/.test(command)) return false;
  try { return routeArgv(command).length === 3; } catch { return false; }
}

function commandScope(command, read) {
  let argv;
  try { argv = routeArgv(command,bootstrapCommand); } catch { return command; }
  const operation = cloudTypecheckArgv(argv,read);
  const end = operation.indexOf("--");
  argv = canonicalCloudArgv(operation.slice(0,end < 0 ? undefined : end));
  if (syntaxOnlyLane(command)) return "";
  // Package names and arbitrary input paths do not turn syntax, lint or Python commands into browser runs.
  if (argv[0] !== "pnpm") return argv[0] === "node" && argv[1] === "--test" ? argv.slice(2).map(file=>path.basename(file)).join(" ") : argv[0];
  const scopes = [], operations = [];
  for (let i=1;i<argv.length;i++) {
    const match = /^(--filter|--dir|-C)(?:=(.*))?$/.exec(argv[i]);
    if (!match) { operations.push(argv[i]); continue; }
    const value = match[2] ?? argv[++i];
    if (!value) continue;
    let target = value;
    if (match[1] !== "--filter" && read && /^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/.test(value) && !value.split("/").includes("..")) {
      try { target = JSON.parse(read(value.replace(/^\.\//,"")+"/package.json"))?.name ?? value; } catch { /* Unresolved selectors retain their original meaning. */ }
    }
    scopes.push("--filter",target);
  }
  if (operations[0] === "run" || operations[0] === "exec") operations.shift();
  const turboTasks=cloudTurboTasks(operation,read);
  const typecheck = operations[0] === "typecheck" || turboTasks.includes("typecheck");
  const runnable = operations[0] === "turbo" ? turboTasks : operations.slice(0,1);
  const exercisesPackage = runnable.some(task => /^(?:test(?:$|:)|playwright|vitest|renderer-tests|branches-plays|web-stack-env)/.test(task));
  return [typecheck ? "pnpm typecheck" : "pnpm",...(exercisesPackage ? scopes : []),...runnable].join(" ");
}

/** Declare prerequisites for each lane from its resolved command and pinned repository files. */
export function describeCloudLanes(lanes, { read, commit } = {}) {
  const packages = lanes.flatMap(({ command, prerequisite }) =>
    prerequisite ? [/^pnpm --filter (\S+) build$/.exec(command)?.[1]].filter(Boolean) : []);
  const requiresSetup = lanes.some(({ prerequisite }) => prerequisite);
  return lanes.map((lane) => {
    const ordinary = !lane.prerequisite && !lane.capabilityProbe && !lane.cloudFrozen;
    const steps = laneCommands(lane);
    const commands = steps.map(command => {
      try { return canonicalCloudArgv(routeArgv(command, bootstrapCommand)).join(" "); } catch { return command; }
    });
    // Only committed workflow job identities carry execution semantics in their names.
    const operations = steps.map(command => commandScope(command,read));
    const scope = (lane.workflow ? [lane.name, ...operations] : operations).join(" ");
    const capabilities = ordinary ? [...AFFECTED].filter(([, pattern]) => pattern.test(scope)).map(([kind]) => kind) : [];
    if (capabilities.includes("controlNamespace")) capabilities.push("controlPortPairs", "nonRoot", "ports");
    if (capabilities.includes("chromium")) capabilities.push("chromium1254");
    if (ordinary && requiresSetup && !syntaxOnlyLane(lane.command) && !lane.command.startsWith("e2e/")) capabilities.push("workspace");
    // A containerized lane starts the daemon itself when none runs (cloud-validation-e2e.mjs dockerStartCommand, default
    // storage driver then vfs), so the measured bootstrap admits it; a daemon already running at lane start is not required.
    if (lane.containerPnpm || (lane.cloudE2E && isManagedWebLane(lane))) capabilities.push("dockerBootstrap");
    else if (lane.cloudE2E) capabilities.push("display");
    const needsEnv = ordinary && !lane.databaseSetup && commands.some((command) => API_TEST?.test(command));
    if (needsEnv || lane.ciRuntime) capabilities.push("nonRoot");
    if (lane.docker === true || lane.ciRuntime?.services) capabilities.push("dockerBootstrap");
    return { ...lane, prerequisites: { packages: ordinary ? packages : [], capabilities: [...new Set(capabilities)],
      env: needsEnv ? { kind: "api-test" } : null } };
  });
}

/** Select typed host requirements, preserving special exact-tooling and independent probe paths. */
export function requiredCloudEnvironment(lanes) {
  const described = lanes.every(({ prerequisites }) => prerequisites) ? lanes : describeCloudLanes(lanes);
  return described.filter(({ prerequisites }) => prerequisites.capabilities.length || prerequisites.env)
    .map(({ name, prerequisites }) => ({ name, ...prerequisites }));
}

/** Name the command that stopped a measured capability, including the component check of a composite capability. */
function capabilityRefusal(key, failures) {
  const components = { dockerBootstrap: { compose: "docker compose version", vfsDaemon: "dockerd (vfs)",
    vfsHello: "docker run --rm hello-world (vfs)" }, display: { electronVersion: "xvfb-run electron --version",
    electronWindow: "xvfb-run Electron window smoke" } };
  const component = Object.entries(components[key] ?? {}).find(([name]) => failures[name]);
  const entry = component ? failures[component[0]] : failures[key];
  if (!entry) return key;
  const step = [component?.[1], entry.reason].filter(Boolean).join(": ") || "probe command";
  const exit = entry.exitCode === null ? "no process exit" : `exit ${entry.exitCode}`;
  const stderr = entry.tail.join(" | ").replace(/\s+/g, " ");
  return `${key}: ${step} (${exit})${stderr ? `: ${stderr}` : ""}`;
}

/**
 * Check dependent lanes before provider I/O against the exact account image and committed host runner proof. Operator
 * ruling (2026-12-11): vibe never blocks work, so a lane without proof is reported through `advise` ({ code, found,
 * suggest }) with its route, and the validation continues; a lane that truly lacks the capability fails in the cloud.
 */
export function admitCloudEnvironment(lanes, { home, environmentId, pin, currentAccount, tool, now = Date.now(), advise = () => {} }) {
  const affected = requiredCloudEnvironment(lanes);
  if (affected.length === 0) return lanes.some(lane => lane.mutationSetup) ? { tool, affected } : null;
  const pinned = pin && pin.environmentId === environmentId && pin.accountUuid === currentAccount;
  const proofs = pinned ? proofsFor(home, pin, now) : [];
  const bound = proofs.length > 0;
  const record = proofs.find(row => sameTool(row.tool, tool));
  const exact = record !== undefined;
  const expiresAt = exact ? record.at + PROOF_MAX_MS : null;
  const proof = exact && now <= expiresAt ? record : null;
  const line = probeFailureLine(proof?.failureLine, { redact: redactSecrets });
  const failures = line ? JSON.parse(line.slice(FAILURES_LABEL.length + 1)) : {};
  const refusedControl = affected.filter(({ capabilities }) => capabilities.includes("controlPortPairs") &&
    (proof?.checks?.controlNamespace !== true || proof.checks.controlPortPairs !== true));
  if (refusedControl.length) {
    const detail = failures.controlPortPairs ? capabilityRefusal("controlPortPairs", failures)
      : failures.controlNamespace ? capabilityRefusal("controlNamespace", failures)
      : "the exact host probe has no successful fixed-range dual-stack pair measurement";
    advise({ code: CLOUD_PORT_RANGE_UNAVAILABLE, found: `isolated control port pairs unavailable. ${refusedControl.map(({ name }) => name).join(", ")}: ${detail}`,
      suggest: `run in the remote heavy slot (${HEAVY_SLOT}); the cloud lane still runs and fails if the host cannot bind the pair` });
  }
  const absent = () => exact ? `capability proof expired at ${localTime(expiresAt)}`
    : bound ? "the recorded capability proof is for different tooling. Match the tooling commit and ref"
    : missingProof(home, { environmentId, currentAccount, pin, now });
  const desktopMutation = lanes.find(lane => lane.desktopMutation);
  if (desktopMutation && proof?.checks?.display !== true) {
    const detail = proof ? capabilityRefusal("display", failures) : absent() || "no current display proof for the pinned account, environment and tooling";
    throw new Error(`CLOUD_E2E_UNAVAILABLE: Desktop mutation lane ${desktopMutation.name} needs the displayless Electron capability: ${detail}. ${probeRecovery(tool, { again: Boolean(proof) })}.`);
  }
  const noDetails = new Set();
  const problems = affected.flatMap(({ name, capabilities }) => {
    const missing = capabilities.filter((key) => proof?.checks?.[key] !== true).map((key) => {
      const detail = capabilityRefusal(key, failures);
      if (proof && detail === key) noDetails.add(key);
      return detail;
    });
    const lane = lanes.find((entry) => entry.name === name);
    if (lane.workflow) missing.unshift("non-root workflow step execution");
    return missing.length ? [`${name} (${missing.join(", ")})`] : [];
  });
  if (problems.length && tool === undefined) {
    advise({ code: CLOUD_LANES_UNAVAILABLE, found: `${problems.join("; ")} need the capability probe's proof. The request names no runtimeTool, so they run without the managed host`,
      suggest: `${probeRecovery(tool)}, then set runtimeTool.commit and runtimeTool.ref to the recorded commit and ref, or run in the remote heavy slot (${HEAVY_SLOT})` });
    return null;
  }
  if (problems.length && !proof) {
    if (exact) {
      advise({ code: CLOUD_LANES_UNAVAILABLE, found: `${problems.join("; ")}: ${absent()}`,
        suggest: `rerun the cloud-capabilities lane. ${probeRecovery(tool)}` });
    } else {
      const detail = absent();
      const reason = detail ? `: ${detail}` : " have no current exact environment, account and tooling proof";
      advise({ code: CLOUD_LANES_UNAVAILABLE, found: `${problems.join("; ")}${reason}`,
        suggest: `${probeRecovery(tool)}, or run in the remote heavy slot (${HEAVY_SLOT})` });
    }
  } else if (problems.length) {
    const detail = noDetails.size ? `. The capability probe did not return command details for ${[...noDetails].join(", ")}. ${probeRecovery(tool, { again: true })} to collect them` : "";
    advise({ code: CLOUD_LANES_UNAVAILABLE, found: `${problems.join("; ")}${detail}`, suggest: `run in the remote heavy slot (${HEAVY_SLOT})` });
  }
  // The host owns the container lifecycle. Desktop keeps its separate committed workflow and displayless pre-suite steps.
  const container = (lane) => lane.containerPnpm || Boolean(lane.cloudE2E);
  const web = lanes.some(isManagedWebLane);
  const hostContainer = (lane) => isManagedWebLane(lane) || (web && lane.containerPnpm);
  const setup = (lane) => lane.prerequisite === true;
  if (!web && lanes.every((lane) => container(lane) || setup(lane))) return null;
  if (lanes.some((lane) => lane.capabilityProbe || lane.cloudFrozen || (container(lane) && !hostContainer(lane)))) {
    throw new Error("submit frozen-render, containerized or Desktop E2E, or exact-tooling capability probes separately from non-root application lanes");
  }
  return { tool, affected };
}

/** Preflight the same literal argv contract as the selected host. Workflow and specialized lanes own their own entry points. */
export function cloudHostArgvAdvisories(lanes, { managed = false, bootstrap, commas = true } = {}) {
  const web = managed && lanes.some(isManagedWebLane);
  return lanes.flatMap(lane => {
    if (lane.mutationSetup || lane.workflow || lane.cloudFrozen || lane.capabilityProbe || lane.mainSync ||
        (web && (isManagedWebLane(lane) || lane.containerPnpm))) return [];
    try {
      routeArgv(lane.command, managed ? bootstrap : undefined, lane.name, lane.docker === true, { commas });
      return [];
    } catch (error) {
      if (error.code !== "CLOUD_HOST_ARGV") throw error;
      const recipeBootstrap = !managed && bootstrapCommand !== undefined && lane.command === bootstrapCommand;
      return [{ code: error.code, lane, found: `${managed ? "Managed" : "Fallback"} runner: ${error.message}`,
        suggest: recipeBootstrap ? "set runtimeTool.commit and runtimeTool.ref to the commit and ref of a passed capability probe, so the managed runner on Claude cloud uses the committed provider recipe" : error.fix }];
    }
  });
}

/** Recheck live account and exact runtime proof before using a protected lane. */
export function validationRuntimeAdmission(lanes, { home, env, ledger, currentAccount, tool, advise }) {
  if (requiredCloudEnvironment(lanes).length === 0 && !lanes.some(lane => lane.mutationSetup)) return null;
  const pin = ledger().environmentPin;
  let account;
  if (pin) {
    try { account = claudeIdentity(currentAccount({ home })); } catch { /* Match no account; refuse by lane name. */ }
    if (account) {
      const problem = checkEnvironmentPin(env, pin, account);
      if (problem) throw problem;
    }
  }
  return admitCloudEnvironment(lanes, { home, environmentId: env.id, pin, currentAccount: account?.accountUuid, tool, advise });
}

/** Persist only a canonical completed capability lane's exact tool, performing account and observed checks. */
export function confirmCloudEnvironment({ home, pin, environmentId, tool, sessionId, completed, outcome, now = Date.now() }) {
  if (!pin || pin.environmentId !== environmentId || !validTool(tool) || typeof sessionId !== "string" || !sessionId || !completed) return false;
  let evidence = null;
  if (outcome?.name === "cloud-capabilities" && outcome.exitCode === 0) {
    const lines = String(outcome.stdoutTail ?? "").split("\n").filter((line) => line.startsWith("CLOUD_HOST_RUNTIME "));
    if (lines.length === 1) {
      try { evidence = capturedJson(lines[0].slice("CLOUD_HOST_RUNTIME ".length)); } catch { /* A malformed report expires its prior proof. */ }
    }
  }
  const valid = evidence?.commit === tool.commit && evidence.checks
    && Object.keys(evidence.checks).every((key) => [...PROOF_KEYS, ...OPTIONAL_PROOF_KEYS].includes(key) && typeof evidence.checks[key] === "boolean")
    && PROOF_KEYS.every((key) => typeof evidence.checks[key] === "boolean");
  const checks = valid ? evidence.checks : Object.fromEntries([...PROOF_KEYS, ...OPTIONAL_PROOF_KEYS].map((key) => [key, false]));
  const failureLine = probeFailureLine(outcome?.stdoutTail, { redact: redactSecrets });
  const e2eIdentity = valid ? e2eIdentityMeasurement(evidence.e2eIdentity) : null;
  storeProof(home, { schema: PROOF_SCHEMA, ...pin, tool, sessionId, at: now, checks,
    ...(valid && Number.isSafeInteger(evidence.nodeMajor) && evidence.nodeMajor > 0 ? { nodeMajor: evidence.nodeMajor } : {}),
    ...(e2eIdentity ? { e2eIdentity } : {}), ...(failureLine ? { failureLine } : {}) });
  return Boolean(valid);
}

function canonicalProbe(lanes) {
  return lanes?.some(lane => lane.capabilityProbe === true && !lane.workflow &&
    lane.name === CLOUD_CAPABILITIES_LANE && lane.command === CLOUD_CAPABILITIES_COMMAND);
}

/** Admit batches from the verified runner source before dispatch. */
export function supportsHostBatches(source) {
  return new RegExp(BATCH_PROTOCOL, "m").test(source);
}

/** New hosts can use a checkpointed phase for a single ordinary lane. */
export function supportsInterruptedOutput(source) {
  return supportsHostBatches(source) && INTERRUPTED_OUTPUT_PROTOCOL.test(source);
}

/** A missing or unreadable pinned host must be replaced at the source of its capability proof. */
export function hostToolUnavailable(tool, detail) {
  const code = "CLOUD_HOST_TOOL_UNAVAILABLE";
  const commit = SHA.test(tool?.commit ?? "") ? tool.commit : "(invalid commit)";
  throw Object.assign(new Error(`${code}: runtimeTool ${commit} cannot run this plan: ${detail}. ${probeRecovery()} at an updated tooling commit, then set runtimeTool.commit and runtimeTool.ref to that proof's commit and ref.`), { code });
}

/** Check the immutable files that the managed plan will load before sending it to the provider. */
export function verifyCloudHostProtocol(tool, lanes, { reporter, read }) {
  const web = lanes.some(isManagedWebLane);
  const root = `${toolingRoot}/lib/vibe/scripts/`;
  const fail = detail => hostToolUnavailable(tool, detail);
  const source = file => {
    try { return read(root + file); }
    catch (error) { fail(`${file} could not be read (${redactSecrets(error.message).slice(0, 220)})`); }
  };
  const sources = cloudToolModules([HOST_MODULE], source);
  const modules = [...sources.keys()].slice(1);
  const host = sources.get(HOST_MODULE);
  const protocol = name => new RegExp(`^export const ${name} = 1;`, "m").test(host);
  if (lanes.some(lane => lane.mutationSetup) && !protocol("HOST_MUTATION_SETUP_PROTOCOL")) {
    fail("the host cannot install the pinned mutation runner in the lane checkout");
  }
  if (lanes.some(lane => lane.proofBase !== undefined) && !protocol("HOST_PROOF_BASE_PROTOCOL")) {
    fail("the host cannot stage proof bases in the lane checkout");
  }
  if (lanes.some(lane => lane.docker === true) && !protocol("HOST_DOCKER_BOOTSTRAP_PROTOCOL")) {
    fail('the host cannot apply the validate lane "docker" field');
  }
  if (lanes.some(lane => isClaudeEvalCommand(lane.command)) && !protocol("HOST_SESSION_EVAL_PROTOCOL")) {
    fail("the host cannot run the Claude eval as the session's signed-in user");
  }
  const batch = supportsHostBatches(host);
  const recoverInterrupted = supportsInterruptedOutput(host);
  const managedReporter = protocol("HOST_MACHINE_OUTCOME_PROTOCOL");
  const ciRuntime = lanes.some(lane => lane.ciRuntime) && protocol("HOST_CI_RUNTIME_PROTOCOL");
  if (!ciRuntime) {
    for (const { ciRuntime: step } of lanes.filter(lane => lane.ciRuntime?.services)) {
      policyAdvisory({ code: "CLOUD_CI_SERVICES_UNAVAILABLE", found: "the pinned cloud host lacks CI runtime support",
        suggest: `GitHub Actions workflow ${step.file}, job ${step.job}, at the validation commit` });
    }
  }
  let bootstrap;
  if (recipeProvider) {
    let recipe;
    try { recipe = read(`${toolingRoot}/provider/provider.json`); }
    catch (error) { fail(`the pinned provider recipe could not be read (${redactSecrets(error.message).slice(0, 220)})`); }
    try { bootstrap = JSON.parse(recipe)?.data?.recipes?.bootstrap?.command; }
    catch { /* The preflight cannot attest a bootstrap from an unreadable declaration. */ }
  }
  if (web) {
    for (const name of ["HOST_MANAGED_WEB_PROTOCOL", "HOST_PLAYWRIGHT_REPORT_PROTOCOL"]) {
      if (!protocol(name)) fail(`the host lacks ${name} = 1 for managed web reporting`);
    }
    if (!protocol("HOST_CI_SELECTION_PROTOCOL") &&
        lanes.some(lane => isManagedWebLane(lane) && !["e2e/run-containerized.sh -- --list", "pnpm e2e:containerized"].includes(lane.command))) {
      fail("the host lacks HOST_CI_SELECTION_PROTOCOL = 1 for this web selection");
    }
  }
  const reporterModules = reporter && managedReporter
    ? [...cloudToolModules(["cloud-outcome-writer.mjs"], source).keys()] : undefined;
  return { batch, ...(protocol("HOST_COMMA_ARGV_PROTOCOL") ? {} : { refusesCommas: true }), modules, planFile: /^const HOST_PLAN_FILE = /m.test(host), reporter: managedReporter, reporterModules, ...(bootstrap ? { bootstrap } : {}),
    ...(ciRuntime ? { ciRuntime } : {}), ...(recoverInterrupted ? { recoverInterrupted } : {}) };
}

/** Save measured capability output in the current account without treating a different login as evidence. */
export function recordRuntimeFromValidation({ lanes, ledger, currentAccount, home, branch, restore = false }, result, finished) {
  if (!canonicalProbe(lanes)) return;
  const outcome = result.lanes.find(({ name }) => name === "cloud-capabilities");
  if (!outcome) return;
  const { environmentPin: pin, runs } = ledger();
  // The run ledger keeps only recent runs. A saved receipt names its own account, environment and start time.
  const launch = runs.find((run) => run.runId === finished.runId && run.routineId === finished.routineId)
    ?? (restore ? { ...finished, environmentId: finished.environment?.id } : undefined);
  const at = Date.parse(launch?.startedAt);
  if (!pin || launch?.accountUuid !== pin.accountUuid || launch?.environmentId !== pin.environmentId ||
    launch.organizationUuid !== pin.organizationUuid ||
    finished.status !== "completed" || (launch.sessionId && launch.sessionId !== finished.sessionId) ||
    !Number.isFinite(at) || checkEnvironmentPin({ id: pin.environmentId }, pin, currentAccount({ home }))) return;
  const tool = { commit: result.commit, ref: finished.proof?.ref ?? `refs/heads/${branch}` };
  if (restore && (result.passed !== true || result.verification === "unverified" || Date.now() - at > PROOF_MAX_MS ||
    proofsFor(home, pin, Date.now()).some((proof) => sameTool(proof.tool, tool) && proof.at >= at))) return;
  confirmCloudEnvironment({ home, pin, environmentId: finished.environment?.id, sessionId: finished.sessionId, completed: true, now: at, tool, outcome });
}

/** Render the fixed immutable runtime plan with no caller-supplied shell commands. */
export function cloudHostInstruction({ tool, affected, recoverInterrupted, ciRuntime, reporterModules, planFile = true,
  modules = [...cloudToolModules([HOST_MODULE], name => readFileSync(new URL(name, import.meta.url), "utf8")).keys()].slice(1) },
{ lanes, commit, reporter = null, key = reporter?.key ?? digest(JSON.stringify({ commit, lanes })), laneSeconds, install = null, legacyPath }) {
  const capability = (name, kind) => affected.some((entry) => entry.name === name && entry.capabilities.includes(kind));
  const managedWeb = lanes.some(isManagedWebLane);
  const batches = hostLaneBatches(lanes, laneSeconds);
  const plan = {
    commit,
    lanes: lanes.map((lane) => ({ name: lane.name, command: lane.command, prerequisite: lane.prerequisite === true,
      ...(lane.databaseSetup ? { databaseSetup: lane.databaseSetup } : {}),
      ...(lane.mutationSetup ? { mutationSetup: lane.mutationSetup } : {}),
      ...(lane.proofBase !== undefined ? { proofBase: lane.proofBase } : {}),
      ...(lane.docker === true ? { docker: true } : {}),
      ...(lane.ciRuntime && ciRuntime ? { ciRuntime: lane.ciRuntime } : {}),
      ...(managedWeb && (lane.containerPnpm || isManagedWebLane(lane)) ? { container: true } : {}),
      browser: capability(lane.name, "chromium"), isolateControlPorts: capability(lane.name,"controlNamespace"), apiTest: !(lane.ciRuntime && ciRuntime) && affected.some(({ name, env }) => name === lane.name && env?.kind === "api-test") })),
    ...(batches.length > 1 || batches[0]?.length > 1 || (recoverInterrupted && batches.length) ? { batches, batchKey: key } : {}),
    ...(install ? { install } : {}),
    ...(legacyPath ? { legacyPath } : {}),
    ...(reporter ? { reporter: { tool: tool.commit, root: toolingRoot, ...reporter, files: reporterModules ?? reporter.files } } : {}),
  };
  const dir = `/tmp/vibe-validation-host-${key.slice(0, 16)}`;
  const target = `${dir}/${HOST_MODULE}`;
  const files = [HOST_MODULE, ...modules];
  if (recipeProvider) files.push([HOST_MODULE + ".provider.json", `${toolingRoot}/provider/provider.json`]);
  const prepare = [pinnedToolSetup({ dir, ...tool, remote: TOOL_REPO, root: `${toolingRoot}/lib/vibe/scripts`, files })];
  return cloudHostCommands(target, plan, prepare, { managedWeb, hostSha: tool.commit, planFile });
}

/** Build setup and lane phase commands for either transport. */
export function cloudHostSteps(target, plan, planFile = true) {
  const phases = plan.batches ? [...plan.batches.map((_, index) => `lanes-${index}`), "report"] : ["lanes"];
  const input = target + ".input.json";
  const codex = plan.provider === "codex";
  // Older pinned runners also use os.tmpdir(). Point their existing temp contract at writable Git state.
  const invoke = codex ? 'gitdir=$(git rev-parse --absolute-git-dir) && TMPDIR="$gitdir" node' : "node";
  const setup = [
    ...(planFile ? [
      `node -e 'require("node:fs").writeFileSync(process.argv[1],process.argv[2],{flag:"wx",mode:0o600})' ${input} '${JSON.stringify(plan, null, 2).replaceAll("'", "'\"'\"'")}'`,
      `${invoke} ${target} --plan ${input}`,
    ] : [`${invoke} ${target} '${JSON.stringify(plan).replaceAll("'", "'\"'\"'")}'`]),
  ];
  return { setup, lanes: phases.map(phase => `${invoke} ${target} ${phase}`), invoke };
}

/** Render the host plan for the prose-based cloud transport. */
export function cloudHostCommands(target, plan, prepare, { managedWeb = false, hostSha = null, planFile = true } = {}) {
  const batches = plan.batches;
  const steps = cloudHostSteps(target, plan, planFile);
  const { invoke } = steps;
  const codex = plan.provider === "codex";
  const toolingDirectory = path.posix.dirname(target);
  const setup = command => codex
    // Keep the plan writer's JSON argument on its own command so readers can recover the exact plan.
    ? `{\n${command}\n} || { status=$?; printf 'CLOUD_HOST_SETUP_UNAVAILABLE: could not stage %s (exit %s)\\n' '${toolingDirectory}' "$status" >&2; exit "$status"; }`
    : command;
  return [
    managedWeb ? "This request uses the verified managed lane runner for containerized web E2E. Run only the supplied runner commands. Never write a lane script or run a lane by hand. If setup cannot complete, report the exact failure and mark the lanes unrun."
      : "This request uses the verified non-root lane runner. Execute the following commands once, in order. If setup cannot complete, report the exact failure and mark the lanes unrun.",
    `Host script: ${target}, from ${hostSha ? `verified tooling commit ${hostSha}` : "the verified bundled tooling"}. It runs these commands:`,
    ...plan.lanes.map(({ name, command }) => `- ${name}: ${command}`),
    ...prepare.map(setup),
    // Run as its own call with its output visible. It writes its own output and exit files, since it usually outlasts the
    // Bash tool's 10-minute wait, and a shell redirect that hid a fetched runner's output was refused as undermining oversight.
    ...steps.setup.map((command, index) => planFile && index === 0 ? setup(command) : command),
    ...steps.lanes,
    `Keep setup warnings in the run log. If the runner output mentions ${HOST_SETUP_WARNING}, read the matching lines alone from its .out files.`,
    ...(batches ? [
      `Run each command above as its own Bash call, in order. If the tooling check fails, stop and preserve its exact stderr and exit code in your final message. Setup writes ${target}.setup.exit, each lanes-N call writes ${target}.lanes-N.exit, and report writes ${target}.exit. If the Bash tool backgrounds a call, wait for its exit file with a foreground \`until\` loop before starting the next call. After each lane batch, use grep to read just the ${HOST_LANE_PROGRESS} lines from its .out file in a separate tool call, so every finished lane has a checkpoint in the run log.`,
      `If the Bash task confirms a lane batch was interrupted or the batch exits with a runner error, read the ${HOST_LANE_PROGRESS} lines from ${target}.progress, then run \`${invoke} ${target} report-interrupted\` once instead of the remaining phases. The checkpoints and the recovered report are partial results. Keep them in the run log, and keep raw lane output private. Do not kill, restart or replace any runner call.`,
    ] : [`Run each command above as its own Bash call, in order. The first runner call sets up the environment and writes ${target}.setup.out, then its exit code to ${target}.setup.exit; the second runs the requested lanes from the saved plan and writes ${target}.out, then ${target}.exit. When the Bash tool moves a runner call to the background, keep waiting in this turn: poll that call's exit file with a foreground \`until\` loop in later calls until it exists, then read its output file. Start the second call only after ${target}.setup.exit exists. ${managedWeb ? "Keep waiting while the runner is active. If the Bash task reports an interruption, follow the recovery instruction below." : `Never end the turn, rerun a runner call or report lanes unrun while an exit file is missing. If a runner call is stopped before its exit file appears, read ${target}.progress, which holds each finished step's wall time, and report it.`}`,
      ...(managedWeb ? [`Never kill, signal, stop or restart a started lane or runner. Do not cancel the Bash task or start a replacement command. If the Bash task confirms the lanes runner was interrupted and ${target}.exit is missing, run \`node ${target} report-interrupted\` once. It reports recorded results and marks interrupted lanes not-run. It cannot start any lane. Never supply a replacement exit code or edit a lane record.`] : []),
    ]),
    // The runner prints its record first, but its timing lines come before it in the output file, and the
    // condensed run log cut the record off there (cse_01H58iaeEVzoR7WVfUQooHjt); one call that prints only the record
    // keeps it whole whatever the agent writes afterwards.
    ...(plan.reporter ? [`After ${target}.exit exists, run \`grep -m1 -E '^(${OUTCOMES_MARKER}|${ARTIFACT_MARKER}|${PUBLICATION_MARKER}) ' ${target}.out\` as its own Bash call, exactly as written, so the runner's result record reaches the run log whole. Keep that entire line in your final message.`,
      `If the runner printed a ${TEST_FAILURES_LABEL} line, read it with \`grep -m1 '^${TEST_FAILURES_LABEL} ' ${target}.out\` in its own Bash call and copy the complete line after the result in the final message.`,
      `If the pinned reporter wrote a separate preflight or legacy diagnostic line, read it with \`grep -m1 -E '^(${LANE_FAILURES_LABEL}|${DIAGNOSTIC_LABEL}) ' ${target}.out\` in its own Bash call and copy it after the result line.`,
      "Claim validation success only when the reporter produces a verified final result record and every requested lane passed. If publication fails or the record is missing, give the exact failure and keep the checkpoints in the run log."] : []),
    `If a tooling or runner call fails before publication, keep the exact command, exit code and stderr in the run log. After a failed host call, read any CLOUD_HOST_LANE_FAILED lines from ${target}.progress in a separate tool call. If it failed before writing progress, report the Bash tool's failure output.`,
    "CLOUD_HOST_LANES gives a private directory and count. Read each zero-based <index>.json file separately, preserving exitCode, stdoutTail, stderrTail and diagnosis in the indexed report parts. Keep the private files in this provider session. Include only each privateStreams locator, byte count and SHA-256 with its lane. Never publish or emit full stream contents. Do not run a requested command a second time.",
  ].join("\n");
}


function receiptBinding(receipt, state) {
  const launch = state.runs.find(run => run.runId === receipt.runId && run.routineId === receipt.routineId && run.requestKey === receipt.requestDigest);
  const accountUuid = receipt.accountUuid ?? launch?.accountUuid;
  const environmentId = receipt.environment?.id ?? launch?.environmentId;
  const organizationUuid = receipt.organizationUuid ?? launch?.organizationUuid;
  return accountUuid && environmentId ? { accountUuid, organizationUuid, environmentId } : null;
}

/** Scope canonical probes to the measured account and environment, retaining verifiably owned legacy receipts. */
export function boundProbeReceipt(file, lanes, state, env) {
  const pin = state.environmentPin;
  if (!canonicalProbe(lanes)) return file;
  if (!pin) return file + ".unbound-" + digest(env.id) + ".json";
  if (existsSync(file)) {
    const old = receiptBinding(regularJson(file), state);
    if (old?.accountUuid === pin.accountUuid && old.environmentId === env.id && old.organizationUuid === pin.organizationUuid) return file;
  }
  return file + "." + digest([pin.accountUuid, env.id, pin.organizationUuid].filter(Boolean).join("\0")) + ".json";
}

/** Keep one exact validation request and its account reservation coherent through launch, poll and import. */
export async function executeCloudValidation({ file, digest, originalRequestDigest, request, env, lanes, laneKeys, home, ledger, currentAccount, pool, signal, remote, timeoutMs,
  start, poll, archiveProblem, mark, parse, endedDetail, artifactReader, onReport, resumeCommand,
  warnings = [], alert = console.warn, freshProbe = false }) {
  const state = ledger();
  const pin = state.environmentPin;
  const binding = pin ?? (pool ? { accountUuid: pool.accountUuid, environmentId: env.id } : null);
  file = boundProbeReceipt(file, lanes, state, env);
  if (!pin && canonicalProbe(lanes)) {
    policyAdvisory({ code: "CLOUD_PROBE_UNPINNED", worktree: request.worktree,
      found: "the capability probe will run without an account and environment pin",
      suggest: "pin the account and environment to reuse the capability measurement" }, { emit: alert });
  }
  const verifyAccount = () => {
    if (freshProbe || binding) {
      const problem = freshProbe ? checkOrganizationPin(env, pin, pin?.organizationUuid ? currentAccount({ home }) : null)
        : checkEnvironmentPin(env, binding, currentAccount({ home }));
      if (problem) throw problem;
    }
    if (!pin) {
      if (ledger().environmentPin) throw new Error("validation account identity changed from unpinned to pinned; retry the exact request");
      return;
    }
    const latest = ledger().environmentPin;
    if (latest?.accountUuid !== pin.accountUuid || latest?.environmentId !== pin.environmentId ||
        latest?.organizationUuid !== pin.organizationUuid) throw new Error("validation account, organization or environment identity changed; retry the exact request");
  };
  verifyAccount();
  const laneWarnings = lanes.flatMap(({ name, warning }) => warning ? [{ name, ...warning }] : []);
  for (const { name, code, reason, command } of laneWarnings) {
    policyAdvisory({ code, worktree: request.worktree, found: `${name}: ${reason}`, suggest: command }, { emit: alert });
  }
  const warningByLane = new Map(lanes.map(({ name, warning }) => [name, warning]));
  const annotate = (lane) => warningByLane.get(lane.name) ? { ...lane, warning: warningByLane.get(lane.name) } : lane;
  const lineage = { ...(originalRequestDigest ? { originalRequestDigest } : {}),
    ...(laneWarnings.length ? { laneWarnings } : {}),
    ...(request.resultArtifact ? { resultArtifact: request.resultArtifact } : {}) };
  const enter = (action) => withCloudValidationAdmission({ home, key: digest, receipt: file, signal,
    metadata: { commit: request.commit, environment: env, laneKeys, ...lineage, ...(request.cloudProof ? { proof: cloudcheckProofIdentity(request.commit, digest) } : {}) }, timeoutMs,
    recover: async entry => {
      const disposition = recoverValidationReservation(entry,{ledger:ledger(),remote});
      // A run the reservation recorded as acknowledged is restored even before the provider lists it.
      if ((disposition === "active" || disposition === "terminal" || entry.launch?.runId) && existsSync(entry.receipt)) {
        await restoreValidationRun(home,entry,regularJson(entry.receipt),timeoutMs);
      }
      return disposition;
    } }, action);
  return withValidationReportLock(file, () => enter(async ({ launching, launchRefused }) => {
    verifyAccount();
    let started;
    if (existsSync(file)) {
      started = regularJson(file);
      if (started.requestDigest !== digest) throw new Error("validation receipt request digest differs from this request");
      const owner = receiptBinding(started, ledger());
      if ((binding || owner || requiredCloudEnvironment(lanes).length) && (!binding || owner?.accountUuid !== binding.accountUuid ||
          owner.environmentId !== env.id || owner.organizationUuid !== binding.organizationUuid)) {
        throw new Error("validation receipt account or environment differs from the current verified pin");
      }
      const safeSetupRetry = freshProbe && started.status === "archived" && /^Setup script failed with exit code \d+/i.test(started.initError ?? "");
      const refreshMeasurement = started.status === "completed" && started.validationReport &&
          (freshProbe || !(Date.parse(started.startedAt) >= Date.now()-PROOF_MAX_MS));
      const failedProbe = started.probeRefused !== undefined || started.validationReport?.passed === false;
      if (canonicalProbe(lanes) && (safeSetupRetry || refreshMeasurement || failedProbe)) {
        const history = freshProbe ? ".previous." + createHash("sha256").update(started.runId ?? started.startedAt).digest("hex") : ".previous";
        renameSync(file, file + history);
        started = undefined;
      } else if (TERMINAL.has(started.status) && started.status !== "completed") {
        throw validationEnded(started, endedDetail, true);
      }
    }
    if (!started) {
      started = await start((launch,requirements) => {
        // The provider builds this binding under its routine lock. A repin before dispatch cannot move the run.
        if (binding ? launch?.accountUuid !== binding.accountUuid || launch?.environmentId !== env.id ||
            launch?.organizationUuid !== binding.organizationUuid : launch?.accountUuid !== undefined) {
          throw new Error("validation account or environment changed before launch");
        }
        return launching(launch,requirements);
      }, launchRefused);
      const pinBinding = binding ? { accountUuid: binding.accountUuid, ...(binding.organizationUuid ? { organizationUuid: binding.organizationUuid } : {}) } : {};
      started = { ...started, status: started.status ?? "running", ...pinBinding, ...lineage, requestDigest: digest, commit: request.commit, laneKeys,
        ...(warnings.length ? { warnings } : {}) };
      // The provider has acknowledged the run. Keep its nonce even if local persistence fails.
      try { writeAtomic(file, started); } catch (error) { error.launchUncertain = true; throw error; }
    }
    // Older archival receipts used the final report as their completion record.
    const completed = started.status === "completed" && (started.completionConfirmed || started.validationReport || started.outcomeTransport === undefined);
    const watch = (receipt) => ({ sessionId: receipt.sessionId ?? null, runId: receipt.runId ?? receipt.taskId, resume: resumeCommand });
    if (!completed && resumeCommand) writeAtomic(file, { ...started, watch: watch(started) });
    const finished = completed ? started : await poll(started, (sessionId) => {
      started.sessionId = sessionId;
      if (resumeCommand) writeAtomic(file, { ...started, watch: watch(started) });
    });
    if (laneWarnings.length) finished.laneWarnings = laneWarnings;
    if (TERMINAL.has(finished.status)) {
      delete finished.watch;
      delete finished.idleEventAt;
    }
    else if (resumeCommand) finished.watch = watch(finished);
    if (finished.status === "archived" && finished.sessionId && finished.initError === undefined) finished.initError = archiveProblem(finished.sessionId);
    if (finished.status !== "completed" && finished.laneProgress?.length) finished.partialValidation = partialValidation(finished);
    writeAtomic(file, { ...finished, laneKeys });
    if (started.status !== finished.status && TERMINAL.has(finished.status)) await mark(finished);
    if (finished.status !== "completed") throw validationEnded(finished, endedDetail);
    let result = finished.validationReport;
    if (!result) {
      try { result = await parse(finished); }
      catch (error) {
        if (finished.laneProgress?.length) finished.partialValidation = partialValidation(finished);
        if (error?.code === CLOUD_PERMISSION_DENIED) {
          const denied = { ...finished, laneKeys, status: "denied", denial: error.denial,
            failureDetail: error.denial.classifierMessage };
          delete denied.missingPublication;
          writeAtomic(file, denied);
          await mark(denied);
          throw error;
        }
        // An unreadable log can be fetched again for the completed run. A refused probe report requires a new measurement.
        const probeRefusal = canonicalProbe(lanes) && !error?.pollReadFailed;
        if (probeRefusal || error?.missingPublication || finished.laneProgress?.length) writeAtomic(file, {
          ...finished, laneKeys, ...(error?.missingPublication ? { missingPublication: true } : {}),
          ...(probeRefusal ? { probeRefused: String(error?.message ?? error).slice(0, 500) } : {}),
        });
        throw error;
      }
      if (Array.isArray(result.lanes) && laneWarnings.length) result = { ...result, lanes: result.lanes.map(annotate) };
      await onReport(result, finished);
      delete finished.partialValidation;
      writeAtomic(file, { ...finished, laneKeys, validationReport: result });
    } else {
      // The proof can be gone while the result it came from is still answered here.
      recordRuntimeFromValidation({ lanes, ledger, currentAccount, home, branch: request.branch, restore: true }, result, finished);
    }
    let artifact;
    try { artifact = result.artifact ? artifactReader(request, result.artifact, { requestKey: digest }) : null; }
    catch (error) {
      if (error?.code === MISSING_RESULT_BRANCH) {
        writeAtomic(file, { ...finished, laneKeys, validationReport: result, missingPublication: true });
        const detail = finished.failureDetail;
        if (detail && !error.message.includes(detail)) error.message += ` Cloud session failure: ${detail}`;
        error.message += " Retry with cloud-worker.mjs validate --request <same request file>.";
      }
      throw error;
    }
    if (artifact?.commit) reportResultCommits(request.worktree, [artifact.commit], finished.skippedHooks);
    // Routing advice accompanies the actual lane result and does not change where it ran.
    const lanesWhere = Array.isArray(result.lanes) ? { lanes: result.lanes.map(lane => ({
      ...annotate(finished.outcomeTransport === MACHINE_OUTCOMES ? withFailureDiagnosticStatus(lane, finished.sessionId) : lane), ranOn: "claude-cloud",
    })) } : {};
    return { ...result, ...lanesWhere, ...(artifact ? { artifact } : {}), provider: "claude", taskId: finished.taskId,
      hostSha: finished.hostSha ?? result.hostSha ?? null,
      ...(finished.hostSourceSha256 ? { hostSourceSha256: finished.hostSourceSha256 } : {}),
      sessionId: finished.sessionId, wallMs: finished.wallMs, receipt: file, ...(finished.proof ? { proof: finished.proof } : {}),
      ...(warnings.length ? { warnings: [...new Set([...warnings, ...(result.warnings ?? [])])] } : {}), ...(laneWarnings.length ? { laneWarnings } : {}),
      ...(finished.launchPayload ? { launchPayload: finished.launchPayload } : {}),
      ...(finished.launchRefusals ? { launchRefusals: finished.launchRefusals } : {}) };
  }));
}

/** Checkpoints describe only the lanes observed before final publication. */
function partialValidation(receipt) {
  return { status: "partial", passed: false, lanes: receipt.laneProgress };
}

/** Surface archived setup failures under the same named error as the setup check. */
function validationEnded(receipt, detail, saved = false) {
  if (receipt.status === "denied") {
    return Object.assign(new Error(`cloud validation session was denied permission to run a command: ${receipt.failureDetail ?? "classifier message unavailable"}. Review the denied call in the provider session before submitting a new request.`),
      { code: CLOUD_PERMISSION_DENIED, denial: receipt.denial });
  }
  const message = `cloud validation ${saved ? "already ended: " : "ended "}${detail(receipt)}` +
    (receipt.partialValidation ? `; ${receipt.partialValidation.lanes.length} partial lane checkpoint(s) saved in its receipt` : "");
  return receipt.status === "archived" && /^Setup script failed/i.test(receipt.initError ?? "")
    ? Object.assign(new Error(message), { code: "CLOUD_ENV_SETUP_FAILED" })
    : new Error(message);
}
