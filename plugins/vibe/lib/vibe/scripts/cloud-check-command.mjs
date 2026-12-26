import { redactSecrets } from "./cloud-redaction.mjs";
import { cloudRecipe, toolingRoot } from "./cloud-validation-recipes.mjs";
import { looksLikeCloudE2E, pnpmContainerLane, resolveCloudE2ELane } from "./cloud-validation-e2e.mjs";
import { resolveCloudFrozenLane } from "./cloud-validation-frozen.mjs";
import { directCiWarning, directCiRuntime, committedCiJobs, isDirectCiCommand, serviceLaneAlias } from "./cloud-validation-ci.mjs";
import { literalArgv } from "./cloud-validation-host.mjs";
import { dockerRequestDiagnostic, DOCKER_REQUIRED, isManagedWebLane } from "./cloud-validation-container.mjs";
import { databaseIntegrationSetup, databaseIntegrationWarning } from "./cloud-database-integration.mjs";

export const CLOUD_CAPABILITIES_LANE = "cloud-capabilities";
const PROBE = `${toolingRoot}/lib/vibe/scripts/cloud-capability-probe.mjs`;
const ELECTRON_SMOKE = `${toolingRoot}/lib/vibe/scripts/cloud-capability-electron.cjs`;
export const CLOUD_CAPABILITIES_COMMAND = `node ${PROBE}`;
const capabilityMention = (command) => /cloud-capability-(?:probe\.mjs|electron\.cjs)/.test(command);

/** Cloud validation accepts documented direct checks and committed workflow recipes, never shell control. */
export function isCheckCommand(command) {
  if (typeof command !== "string") return false;
  if (capabilityMention(command)) return command === CLOUD_CAPABILITIES_COMMAND;
  return isDirectCiCommand(command);
}

function capabilityProbe(lane, request, readCommitted, currentHead) {
  if (lane.name !== CLOUD_CAPABILITIES_LANE && !capabilityMention(lane.command ?? "")) return null;
  if (lane.name !== CLOUD_CAPABILITIES_LANE || Object.keys(lane).some((key) => !["name", "command"].includes(key))
    || (lane.command !== undefined && lane.command !== CLOUD_CAPABILITIES_COMMAND)) {
    throw new Error("CLOUD_CAPABILITY_UNAVAILABLE: use the exact cloud-capabilities lane and its fixed command; no caller arguments or steps");
  }
  if (request.provider === "codex") return { name: lane.name, command: CLOUD_CAPABILITIES_COMMAND, capabilityProbe: true };
  if (String(request.repository ?? "").toLowerCase() !== "closedloop-ai/claude-plugins" || currentHead() !== request.commit) {
    throw new Error("CLOUD_CAPABILITY_UNAVAILABLE: use the exact cloud-capabilities lane and its fixed command on the pushed claude-plugins checkout; no caller arguments or steps");
  }
  for (const file of [PROBE, ELECTRON_SMOKE]) {
    try { readCommitted(file); }
    catch { throw new Error(`CLOUD_CAPABILITY_UNAVAILABLE: the exact proof commit does not contain ${file}`); }
  }
  return { name: lane.name, command: CLOUD_CAPABILITIES_COMMAND, capabilityProbe: true };
}

const DOCKER_COMMAND = /(?:^|[;&|\n]\s*|\bexec\s+)(?:[\w./-]+\/)?docker(?:-compose)?(?:\s|$)/;
const DOCKER_JS_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*["'`](?:[\w./-]+\/)?docker(?:-compose)?(?=["'`\s])/;
const REPO_SCRIPT = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[\w./-]+\.(?:[cm]?[jt]s|sh)$/;

/** Inspect the exact invoked command or one committed script, never an argument passed to a tool. */
function directDockerCommand(command, readCommitted) {
  if (DOCKER_COMMAND.test(command)) return true;
  try {
    const [program, ...args] = literalArgv(command);
    if (program === "node" && REPO_SCRIPT.test(args[0] ?? "")) {
      return DOCKER_JS_CALL.test(readCommitted(args[0]).toString());
    }
    if (program !== "pnpm") return false;
    const directory = args[0] === "--dir" || args[0] === "-C" ? args.splice(0, 2)[1] : "";
    if (["run", "exec"].includes(args[0])) {
      const mode = args.shift();
      if (mode === "exec") return /^docker(?:-compose)?$/.test(args[0] ?? "");
    }
    if (!directory && /^(?:docker|docker-compose)$/.test(args[0] ?? "")) return true;
    if (directory && !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+$/.test(directory)) return false;
    const scripts = JSON.parse(readCommitted(directory ? `${directory}/package.json` : "package.json")).scripts;
    return typeof scripts?.[args[0]] === "string" && DOCKER_COMMAND.test(scripts[args[0]]);
  } catch { return false; } // The exact commit need not contain a package manifest or script.
}

/** Resolve the direct validation lane allowlist and exact-commit prerequisites before routine creation. */
export function directValidationLanes(request, { readCommitted, currentHead, aliases = cloudRecipe.laneAliases }) {
  let jobs;
  const lanes = request.lanes.map((lane) => {
    const probe = lane && capabilityProbe(lane, request, readCommitted, currentHead);
    if (probe) return probe;
    if (!/^[a-z0-9][a-z0-9:_-]*$/.test(lane?.name ?? "")) {
      throw new Error(`Invalid validation lane name ${JSON.stringify(lane?.name)}. Use lowercase letters, digits, colons, underscores or hyphens, starting with a letter or digit.`);
    }
    if (typeof lane.command !== "string") throw new Error(`Lane ${lane.name} needs a documented check entry point.`);
    if (lane.command.length > 1000) {
      throw new Error(`Lane ${lane.name} command is ${lane.command.length} characters. The limit is 1000.`);
    }
    if (lane.docker !== undefined && typeof lane.docker !== "boolean") throw new Error('validate lane "docker" must be true or false');
    const docker = lane.docker === true ? { docker: true } : {};
    const cloudFrozen = resolveCloudFrozenLane(lane.command, request, { readCommitted, currentHead });
    if (cloudFrozen) return { name: lane.name, command: lane.command, cloudFrozen };
    const container = pnpmContainerLane(lane.command, readCommitted);
    if (container) return { name: lane.name, command: lane.command, cloudE2E: container, containerPnpm: true };
    const cloudE2E = resolveCloudE2ELane(lane.command, readCommitted);
    if (cloudE2E) return { name: lane.name, command: lane.command, cloudE2E };
    if (looksLikeCloudE2E(lane.command)) {
      throw new Error("Cloud E2E lanes need the repository's containerized web runner or its displayless Desktop suite. Run other E2E through the repository's hardware/CI route.");
    }
    // CI service jobs and managed container lanes already arrange Docker themselves.
    const runtime = directCiRuntime(lane.command, jobs ??= committedCiJobs(request, readCommitted), request.runtimeTool);
    if (!lane.docker && !runtime.ciRuntime?.services && directDockerCommand(lane.command, readCommitted)) {
      throw Object.assign(new Error(dockerRequestDiagnostic(lane.name)), { code: DOCKER_REQUIRED });
    }
    if (!isCheckCommand(lane.command) && !(lane.docker && /^docker(?:-compose)? [\w@./:, +%=\[\]-]+$/.test(lane.command))) {
      throw new Error(`Lane ${lane.name} command is not a documented check entry point without shell control: ${redactSecrets(lane.command)}${/^bash\s+[^-]/.test(lane.command) ? ". Use a committed node script or pnpm script as its own lane. Set docker: true if it starts containers, and give expectedMinutes." : ""}`);
    }
    // Preserve a provider's repository-owned equivalent before resolving a generic managed CI step.
    const cloudCommand = request.provider === "codex" ? null : serviceLaneAlias(lane.command, readCommitted, aliases);
    if (cloudCommand && isCheckCommand(cloudCommand)) return { name: lane.name, command: cloudCommand, ...docker };
    const warning = directCiWarning(lane.command, lane.name);
    let databaseSetup;
    if (lane.databaseSetup) {
      try { databaseSetup = databaseIntegrationSetup(lane.databaseSetup, literalArgv(lane.command, lane.name), readCommitted); }
      catch { /* Ordinary argv validation still handles a malformed command. */ }
    }
    const databaseWarning = databaseIntegrationWarning(lane.name, [lane.command], {
      setup: databaseSetup, requested: lane.databaseSetup !== undefined, services: runtime.ciRuntime?.services,
    });
    return { name: lane.name, command: lane.command, ...docker, ...(warning ? { warning } : {}),
      ...(databaseSetup ? { databaseSetup } : runtime), ...(databaseWarning ? { databaseWarning } : {}) };
  });
  checkDesktopLaneBudget(lanes);
  return lanes;
}

/** Each separate displayless workflow includes its own build. Keep them within separate budgets. */
export function checkDesktopLaneBudget(lanes) {
  const desktop = lanes.filter(lane => lane.cloudE2E && !lane.containerPnpm &&
    !isManagedWebLane(lane));
  if (desktop.length > 1) {
    throw new Error(`CLOUD_E2E_UNAVAILABLE: Desktop lanes ${desktop.map(lane => lane.name).join(", ")} each build Desktop and can exceed the execution budget. Send each lane in its own request or combine the spec paths in one Desktop lane.`);
  }
}
