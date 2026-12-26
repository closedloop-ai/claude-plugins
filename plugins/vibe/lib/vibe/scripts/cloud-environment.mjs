/**
 * The Claude cloud environment a cloud worker runs in, and the setup check
 * for it. A hard-coded environment id that was not the operator's made the
 * first real cloud dispatch fail with HTTP 401.
 *
 * The id comes from the request's `claudeEnvironment`, then
 * VIBE_CLOUD_CLAUDE_ENV, then CLOUD_CLAUDE_ENV in the fleet home's config.env;
 * with none, the dispatch is refused. The RemoteTrigger API has no environment
 * lifecycle lookup and no GitHub connection endpoint, so the passive check
 * reads this machine's recorded standing routine with `get` (one routine, never
 * a list page that can outgrow the tool's inline limit) and shows
 * the environment it runs in; with none recorded it says so and reads nothing,
 * and when the recorded one is gone from the account it reads the routine list.
 * It reports a verified GitHub connection refusal retained by the create path.
 * A refused create or a fire that leaves no run is reported with its named error.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { lastSetupMeasurement } from "./cloud-validation-environment.mjs";
import { e2eIdentityPresence } from "./cloud-e2e-identity.mjs";
import { cloudRecipe, e2eRecipe } from "./cloud-validation-recipes.mjs";
import { parseConfig } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { fleetHomeOf } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { defaultHome } from "../../fleet-orchestrator/scripts/fleet-home.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";

const VIBE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GENERIC_SETUP = "skills/fleet-orchestrator/templates/cloud-env-setup.sh";
// What vibe's own template installs and the capability lane measures: pnpm and the virtual-display Electron stack.
const GENERIC_SETUP_CHECKS = ["pnpm", "display"];
const MEASURED = new Set(["zsh", "uv", "python313", "node24", "pnpm", "chromium1254", "display", "docker", "dockerBootstrap"]);
const MEASURED_NAMES = { zsh: "zsh", uv: "uv", python313: "Python 3.13", node24: "Node 24", pnpm: "pnpm", chromium1254: "Chromium headless shell 1254",
  display: "virtual-display Electron (Xvfb, xauth, GTK 3)", docker: "a running Docker daemon", dockerBootstrap: "a Docker daemon the lane can start" };

/**
 * The cloud environment's setup script this install tells the operator to paste, and the measured checks it installs
 *: a provider's own script when its cloud recipe names one (a Markdown file in this install whose
 * ```bash block is the script), else vibe's generic template. Unknown check names are dropped, so a provider cannot
 * require a measurement the capability lane never makes.
 */
export function cloudSetupScript({ recipe = cloudRecipe, root = VIBE_ROOT } = {}) {
  const own = recipe?.setupScript;
  if (own && typeof own.file === "string" && /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+\.md$/.test(own.file)) {
    const file = path.join(root, own.file);
    const block = /^```bash\n([\s\S]*?)^```$/m.exec(readFileSync(file, "utf8"));
    if (!block) throw new Error(`the provider's cloud setup script ${file} has no bash block`);
    const checks = Array.isArray(own.checks) ? own.checks.filter((key) => MEASURED.has(key)) : [];
    return { file, text: block[1], checks: checks.length ? [...new Set(checks)] : GENERIC_SETUP_CHECKS };
  }
  const file = path.join(root, GENERIC_SETUP);
  return { file, text: readFileSync(file, "utf8"), checks: GENERIC_SETUP_CHECKS };
}

export const CLAUDE_ENV_VAR = "VIBE_CLOUD_CLAUDE_ENV";
export const CLAUDE_ENV_CONFIG_KEY = "CLOUD_CLAUDE_ENV";
export const CLAUDE_ROUTINE_POOL_VAR = "VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE";
export const CLAUDE_ROUTINE_POOL_CONFIG_KEY = "CLOUD_CLAUDE_ROUTINE_POOL_SIZE";

/** A fleet config value with the file that sets it; `files` are the ones read, a program folder's own before its home's. */
function fleetSetting(key, env) {
  const home = defaultHome(env);
  const files = [...new Set([home, fleetHomeOf(home)])].map((dir) => path.join(dir, "config.env"));
  for (const file of files) {
    const value = existsSync(file) ? parseConfig(readFileSync(file, "utf8"))[key]?.trim() : "";
    if (value) return { value, file, files };
  }
  return { files };
}

/**
 * The most Claude routines vibe may create, or Infinity (the default) for no limit of vibe's own.
 * The environment override takes precedence over fleet config.
 */
export function resolveClaudeRoutinePoolSize({ env = process.env } = {}) {
  const setting = env[CLAUDE_ROUTINE_POOL_VAR]?.trim() || fleetSetting(CLAUDE_ROUTINE_POOL_CONFIG_KEY, env).value;
  if (!setting) return Infinity;
  const size = Number(setting);
  if (!/^\d+$/.test(setting) || !Number.isSafeInteger(size) || size < 1) {
    throw new Error(`${CLAUDE_ROUTINE_POOL_VAR} or ${CLAUDE_ROUTINE_POOL_CONFIG_KEY} must be a positive integer`);
  }
  return size;
}
// No script can read which Claude account Chrome or its extension is signed in to (extension storage and encrypted cookies).
const CHROME_ACCOUNT = "cannot verify by script which Claude account Chrome and the Claude in Chrome extension are signed in to. Check by hand on each machine that launches cloud workers: Chrome is signed in to the same account on every such machine, and claude.ai in Chrome and the Claude in Chrome extension both show the Claude account that `claude auth status` shows.";
const NOTHING_RECORDED = "no vibe cloud worker routine is recorded on this machine yet; the first cloud run creates it";
export const CloudSetupError = Object.freeze({
  EnvMissing: "CLOUD_ENV_MISSING",
  EnvInvalid: "CLOUD_ENV_INVALID",
  EnvUnknown: "CLOUD_ENV_UNKNOWN",
  EnvArchived: "CLOUD_ENV_ARCHIVED",
  SetupFailed: "CLOUD_ENV_SETUP_FAILED",
  AuthRefused: "CLOUD_AUTH_REFUSED",
  GitHubTokenMissing: "CLOUD_GITHUB_TOKEN_MISSING",
  RunNotCreated: "CLOUD_RUN_NOT_CREATED",
  ApiError: "CLOUD_API_ERROR",
  ResultTooLarge: "CLOUD_RESULT_TOO_LARGE",
});

import { checkOrganizationPin, CLOUD_ACCOUNT_PIN_MISMATCH, REPIN_CLAUDE_ENV } from "./cloud-account-pin.mjs";

const ENV_ID = /^env_[A-Za-z0-9]+$/;
const REFUSED = new Set([401, 403]);
const setEnvironment = (inRequest = true) => `set ${CLAUDE_ENV_VAR}=<env id>, or ${CLAUDE_ENV_CONFIG_KEY}=<env id> in the fleet home's config.env${inRequest ? ', or "claudeEnvironment" in the request' : ""}, to an environment of this account (Claude Code cloud environments on claude.ai); cloud-worker.mjs check lists the ones its routines use`;
const SIGN_IN = "sign in to Claude Code again with /login, using the claude.ai account that owns the cloud environment, then run cloud-worker.mjs check";
const CONNECT_GITHUB = "Connect GitHub to your claude.ai account before saving a scheduled task using a GitHub repository.";

/** An Error whose message starts with its code, and carries it as `code`. */
export function cloudSetupError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** The verified GitHub connection refusal, distinct from Claude account authentication. */
export function githubTokenMissing(diagnostic = "") {
  const error = cloudSetupError(CloudSetupError.GitHubTokenMissing, `HTTP 401 github_token_missing. ${CONNECT_GITHUB}${diagnostic ? ` (${diagnostic})` : ""}`);
  return Object.assign(error, { httpStatus: 401 });
}

/** The environment id and where it came from; refuses a missing or malformed one with its fix. */
export function resolveClaudeEnvironment(request, { env = process.env } = {}) {
  const { value: configured, file: config, files } = fleetSetting(CLAUDE_ENV_CONFIG_KEY, env);
  // Main sync builds its own request, which takes no environment field.
  const fix = setEnvironment(request?.mainSync === undefined);
  const found = [
    ["request claudeEnvironment", request?.claudeEnvironment],
    [CLAUDE_ENV_VAR, env[CLAUDE_ENV_VAR]],
    [`${CLAUDE_ENV_CONFIG_KEY} in ${config}`, configured],
  ].find(([, value]) => typeof value === "string" && value.trim() !== "");
  if (!found) throw cloudSetupError(CloudSetupError.EnvMissing, `no Claude cloud environment is configured, and none is sent by default. Fix: ${fix}. Looked in ${files.join(" and ")}.`);
  const [source, value] = found;
  const id = value.trim();
  if (!ENV_ID.test(id)) throw cloudSetupError(CloudSetupError.EnvInvalid, `${id} (${source}) is not an environment id, which is env_ followed by letters and digits. Fix: ${fix}.`);
  return { id, source };
}

/** The HTTP status a RemoteTrigger failure carries, or null. */
function statusOf(error) {
  return error?.httpStatus ?? null;
}

/**
 * A refused create, named: an account whose routine list still answers refused
 * this environment, otherwise the sign-in itself was refused.
 */
export function createRefusal(error, environment, remote, { home, identity } = {}) {
  if (error?.code === CloudSetupError.GitHubTokenMissing) return error;
  if (error?.apiCode === "environment_archived") {
    return cloudSetupError(CloudSetupError.EnvArchived, `The routine API reports that the environment is archived. ${REPIN_CLAUDE_ENV}`);
  }
  const status = statusOf(error);
  const named = error?.apiCode === "environment_not_found";
  if (named || status === 404 || REFUSED.has(status)) {
    const { answered, routines } = readRoutineAlternatives(remote);
    if (named || status === 404 || answered) {
      const reason = named
        ? `The routine API refused this Claude environment (HTTP ${status} environment_not_found).`
        : `RemoteTrigger create was refused (HTTP ${status}) for Claude environment ${environment.id} (${environment.source})${answered ? " while this account's routine list answers" : ""}.`;
      return cloudSetupError(CloudSetupError.EnvUnknown,
        `${reason} ${environmentGuidance(routines, environment.id, { home, identity })}`);
    }
  }
  if (REFUSED.has(status)) return cloudSetupError(CloudSetupError.AuthRefused, `the Claude cloud API refused this account (HTTP ${status}). Fix: ${SIGN_IN}.`);
  return error;
}

function readRoutineAlternatives(remote) {
  try {
    return { answered: true, routines: remote("list", {}, { singleTurn: true, retryTimeouts: false })?.data ?? [] };
  } catch (error) {
    // A reply too large to read here is still the account answering.
    return { answered: error?.code === CloudSetupError.ResultTooLarge, routines: null };
  }
}

function routineEnvironmentIds(routines) {
  return [...new Set(routines.map((routine) => routine?.job_config?.ccr?.environment_id)
    .filter((id) => typeof id === "string" && ENV_ID.test(id)))];
}

/** Report in-use alternatives with measurements scoped to the signed-in account and organization. */
function environmentGuidance(routines, selected, { home, identity } = {}) {
  const ids = routineEnvironmentIds(routines ?? []).filter((id) => id !== selected);
  if (!ids.length) return `${REPIN_CLAUDE_ENV} Fix: ${setEnvironment()}.`;
  const accountUuid = identity?.accountUuid;
  const organizationUuid = identity?.organizationUuid;
  const setup = cloudSetupScript();
  const verified = [];
  const command = shellQuote(fileURLToPath(new URL("cloud-worker.mjs", import.meta.url)));
  const candidates = ids.map((id) => {
    const measurement = accountUuid && organizationUuid
      ? lastSetupMeasurement(home, { environmentId: id, accountUuid, organizationUuid }, accountUuid, id)
      : null;
    const ready = measurement?.fresh && setup.checks.every((key) => measurement.checks[key] === true);
    if (ready) verified.push(id);
    const status = ready ? "current lane-tool measurements verified"
      : !measurement ? "no lane-tool measurements for the signed-in account and organization"
      : measurement.fresh ? "current lane-tool measurements incomplete or failed" : "lane-tool measurements expired";
    return `${id} (${status}). Pin with: ${CLAUDE_ENV_VAR}=${id} node ${command} pin`;
  });
  const recommendation = verified.length === 1 ? ` Recommended pin: ${verified[0]}.` : "";
  return `Re-pin the environment for this account with one of the commands below. Environments in use by this account:\n${candidates.join("\n")}${recommendation}\nUse that ID in the request or fleet config for subsequent commands, then rerun check.`;
}

function shellQuote(value) { return "'" + value.replaceAll("'", "'\"'\"'") + "'"; }

/** A started run that list_runs never shows: the API leaves no run when a fire fails its pre-creation checks. */
export function runNotCreated(routineId, environment, repository, remote) {
  let reported = "";
  try {
    const routine = remote("get", { trigger_id: routineId });
    const last = routine?.trigger?.last_run ?? routine?.last_run;
    if (last) reported = ` The routine reports last run ${last.status ?? "?"}, ${last.failure_reason ?? "no failure reason"}.`;
  } catch { /* the error below still names the fix */ }
  return cloudSetupError(CloudSetupError.RunNotCreated, `routine ${routineId} was fired but no run appeared; a fire that fails repository access, its token preflight or environment lookup leaves none.${reported} Fix: give the Claude account access to ${repository} by installing the Claude GitHub App on it, or by running /web-setup in Claude Code; confirm ${environment.id} (${environment.source}) is this account's environment, then run cloud-worker.mjs check and dispatch again.`);
}

/**
 * The init error an archived session's run log records, or null: the `env[error]` line, completed by the assistant line
 * that repeats it with the exit code (session cse_0197q285vNxoGtvUmBd3iqQ9: "Setup script failed with exit code 100").
 */
export function sessionInitError(log) {
  const text = typeof log === "string" ? log : "";
  const error = /\benv\[error\]: ([^\n]+)/.exec(text)?.[1]?.trim();
  if (!error) return null;
  const repeated = text.split("\n").map((line) => /\bassistant: (.+)$/.exec(line)?.[1]?.trim()).find((line) => line?.startsWith(error));
  const [summary, inlineOutput] = (repeated ?? error).split(/ Script output:\s*/, 2);
  const tail = Array.from(text.matchAll(/\benv\[(?:stdout|stderr)\]: ([^\n]+)/g), match => match[1]).slice(-3).join(" | ") || inlineOutput;
  const clean = value => redactSecrets(value).replace(/[\x00-\x1f\x7f]+/g, " ");
  const exit = /\bexit code \d+\b/i.test(summary) ? "" : "; exit code unavailable in the provider log";
  const cut = /\[\+\d+ chars\]\s*$/.test(tail ?? "")
    ? "; the provider's log cuts the setup output, so the real error may be missing; the run's page at https://claude.ai/code has the full text" : "";
  const output = tail ? `setup output tail: ${clean(tail).slice(-281)}` : "setup output tail unavailable in the provider log";
  return clean(summary).slice(0, 300) + exit + cut + "; " + output;
}

/** The setup failure a run's log already records while the provider still calls the run active, or null. */
export function setupFailure(log) {
  return /^\[[^\]\n]+\] env\[error\]: Setup script failed/m.test(typeof log === "string" ? log : "") ? sessionInitError(log) : null;
}

/** The api check for a failed call: a too-large reply is named as itself, never with sign-in or CLI advice. */
function apiFailure(error) {
  if (error?.code === CloudSetupError.ResultTooLarge) return { check: "api", ok: false, code: error.code, detail: error.message };
  const status = statusOf(error);
  const code = REFUSED.has(status) ? CloudSetupError.AuthRefused : CloudSetupError.ApiError;
  const fix = REFUSED.has(status) ? SIGN_IN : "check that the claude CLI is installed and signed in, then rerun";
  return { check: "api", ok: false, code, detail: `${code}: ${error.message}. Fix: ${fix}.` };
}

/** The recorded standing routine as `get` returns it, or null when the account no longer has it (HTTP 404). */
function standingRoutine(remote, standing) {
  try {
    const answer = remote("get", { trigger_id: standing.id });
    return answer?.trigger ?? answer;
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
}

/** Whether the recorded routine proves its environment setup reached a worker turn. */
function environmentSetupCheck(routine) {
  const verify = "Verify current startup in the owning organization's Claude Code environment selector.";
  const last = routine?.last_run;
  if (!last) return { check: "environment-setup", ok: null,
    detail: `not exercised: the recorded routine has no run yet, so check did not run the environment setup script. ${verify}` };
  const status = String(last.status ?? "").toLowerCase();
  // A run that finished got past the environment setup, which archives the session when it fails.
  if (status.includes("succeed")) return { check: "environment-setup", ok: true,
    detail: `historical evidence: the last run finished with status ${last.status}, so the environment setup script completed then. ${verify}` };
  const turns = last.turn_count ?? last.turns_count ?? last.num_turns;
  if (status.includes("archiv") && (!Number.isInteger(turns) || turns === 0)) {
    return { check: "environment-setup", ok: false, code: "CLOUD_ENV_SETUP_FAILED",
      detail: `CLOUD_ENV_SETUP_FAILED: the last run was archived before any worker turn${last.failure_reason ? `: ${last.failure_reason}` : ""}. Fix the environment setup script, then rerun cloud-worker.mjs check.` };
  }
  if (Number.isInteger(turns) && turns > 0) return { check: "environment-setup", ok: true,
    detail: `historical evidence: the last run reached ${turns} worker turn(s) after environment setup. ${verify}` };
  return { check: "environment-setup", ok: null,
    detail: `not exercised: the last run status ${last.status ?? "unknown"} does not prove the environment setup script completed. ${verify}` };
}

/**
 * The setup check: environment configured, the account pin, API reachable, the environment this machine's standing
 * routine (`standing`, from the routine ledger) runs in, the GitHub connection, the lane tools the setup script installs
 * as the last measured run on this account and environment found them, and the Chrome account check this script
 * cannot make; `pending` is the routine-removal line when routines vibe created are still recorded for removal.
 */
export function checkCloudSetup(request, { remote, env = process.env, home = os.homedir(), standing = null, pending = null, ledgerProblem = null, githubTokenMissingAt = null, account, environmentPin = null, probe = null, identityRecipe = e2eRecipe } = {}) {
  const checks = [];
  let environment = null;
  try {
    environment = resolveClaudeEnvironment(request, { env });
    checks.push({ check: "environment", ok: true, detail: `${environment.id} from ${environment.source}` });
  } catch (error) {
    checks.push({ check: "environment", ok: false, code: error.code, detail: error.message });
  }
  const accountProblem = account === undefined ? null
    : account.error ?? (environment ? checkOrganizationPin(environment, environmentPin,
      { accountUuid: account.uuid, organizationUuid: account.organizationUuid }) : null);
  if (accountProblem) checks.push({ check: "account-pin", ok: false, code: accountProblem.code, detail: accountProblem.message });
  else if (account !== undefined && environment && environmentPin) checks.push({ check: "account-pin", ok: true,
    detail: "the exact environment and current account and organization match the recorded pin" });
  let routines = null;
  // A stale request on the pinned account can still use its read-only routine inventory.
  const staleSelection = accountProblem?.code === CLOUD_ACCOUNT_PIN_MISMATCH &&
    environmentPin?.accountUuid === account?.uuid && environmentPin?.organizationUuid === account?.organizationUuid;
  const refusedAt = typeof githubTokenMissingAt === "string" && Number.isFinite(Date.parse(githubTokenMissingAt))
    ? new Date(githubTokenMissingAt).toISOString() : null;
  let githubRefused = Boolean(refusedAt);
  try {
    // An unreadable ledger is its own failure, never "nothing recorded".
    if (ledgerProblem) checks.push({ check: "ledger", ok: false, detail: ledgerProblem });
    const recorded = !accountProblem && standing?.id ? standingRoutine(remote, standing) : null;
    if (ledgerProblem || (accountProblem && !staleSelection) || (account !== undefined && !environment)) { /* keep the local refusal */ } else if (!standing?.id && account === undefined) {
      checks.push({ check: "api", ok: null, detail: NOTHING_RECORDED });
    } else if (recorded && (account === undefined || recorded.job_config?.ccr?.environment_id === environment?.id)) {
      routines = [recorded];
      checks.push({ check: "api", ok: true, detail: `the routine API answers for this account (routine ${standing.id})` });
      checks.push(probe ? { check: "environment-setup", ...probe } : environmentSetupCheck(recorded));
    } else {
      routines = remote("list", {})?.data ?? [];
      if (recorded && !routines.some((routine) => routine.id === recorded.id)) routines = [...routines, recorded];
      checks.push({ check: "api", ok: true, detail: `the routine API answers for this account (${routines.length} routines)` });
    }
  } catch (error) {
    if (error?.code === CloudSetupError.GitHubTokenMissing) {
      githubRefused = true;
      checks.push({ check: "api", ok: true, detail: "the routine API answered with a GitHub connection refusal" });
    } else checks.push(apiFailure(error));
  }
  if (probe && !checks.some(row => row.check === "environment-setup")) checks.push({ check: "environment-setup", ...probe });
  if (environment && routines) {
    const used = routineEnvironmentIds(routines);
    const owner = routines.find((routine) => routine?.job_config?.ccr?.environment_id === environment.id);
    checks.push(owner
      ? { check: "environment-use", ok: true, detail: `routine ${owner.id} on this account runs in ${environment.id}` }
      : account !== undefined && used.length > 0
        ? { check: "environment-use", ok: false, code: CloudSetupError.EnvUnknown,
          detail: `No routine on this account uses the pinned environment ${environment.id}. ${environmentGuidance(routines, environment.id, {
            home, identity: { accountUuid: account.uuid, organizationUuid: account.organizationUuid },
          })}` }
        : { check: "environment-use", ok: null, detail: `no routine on this account uses ${environment.id} yet${used.length ? `; this account's routines use ${used.join(", ")}` : ""}` });
  }
  checks.push(githubRefused ? { check: "github", ok: false, code: CloudSetupError.GitHubTokenMissing,
    detail: `The routine API reported github_token_missing${refusedAt ? ` on ${refusedAt}` : ""}. ${CONNECT_GITHUB}` }
    : { check: "github", ok: null, detail: "No GitHub connection refusal is recorded. This read-only check does not create a task to test repository access." });
  const ownsEnvironment = checks.some((row) => row.check === "environment-use" && row.ok === true);
  const measured = ownsEnvironment && !accountProblem && account?.uuid && environment
    ? lastSetupMeasurement(home, environmentPin, account.uuid, environment.id) : null;
  checks.push(checks.some((row) => row.check === "environment-use" && row.code === CloudSetupError.EnvUnknown)
    ? { check: "lane-tools", ok: null, detail: "See environment-use for the lane-tool measurements of the in-use environments." }
    : { ...laneToolsCheck(measured, cloudSetupScript(), env), ...(measured?.nodeMajor ? { nodeMajor: measured.nodeMajor } : {}) });
  const webIdentity = e2eIdentityPresence(identityRecipe, measured?.fresh ? measured.e2eIdentity : null);
  if (Object.keys(webIdentity).length) {
    const detail = Object.entries(webIdentity).map(([key, present]) => `${key} ${present === null ? "unverified" : present ? "present" : "missing"}`).join(", ");
    checks.push({ check: "web-e2e-identity", ok: Object.values(webIdentity).every(present => present === true) ? true : null,
      detail, presence: webIdentity });
  }
  checks.push({ check: "chrome-account", ok: null, detail: CHROME_ACCOUNT });
  if (environment) checks.push(probe?.code === CloudSetupError.EnvArchived
    ? { check: "environment-lifecycle", ...probe }
    : { check: "environment-lifecycle", ok: null,
      detail: "Archive state is unverified. RemoteTrigger exposes routine history only." });
  if (pending) checks.push({ check: "routine-removal", ok: null, detail: pending });
  return { ok: checks.every((entry) => entry.ok !== false), environment, checks };
}

/**
 * The lane-tools row. Paste advice only when a tool was measured false or this account and environment were never
 * measured; a proof older than admission allows that measured every tool true needs only a fresh capability run.
 */
function laneToolsCheck(measured, setup, env) {
  const names = (keys) => keys.map((key) => MEASURED_NAMES[key]).join(", ");
  const failed = setup.checks.filter((key) => measured?.checks[key] === false);
  if (!measured || failed.length) {
    const what = failed.length ? `The last capability run on this account and environment measured ${names(failed)} missing.`
      : `Missing current account/environment measurements for ${setup.checks.join(", ")}.`;
    return { check: "lane-tools", ok: false, code: "CLOUD_SETUP_UNVERIFIED",
      detail: `${what} At https://claude.ai/code open the environment selector, select the cloud environment's settings (or New environment), paste the setup script below (from ${setup.file}) into Setup script and save. Set CLOUD_CLAUDE_ENV=<that environment ID> in ${fleetSetting(CLAUDE_ENV_CONFIG_KEY, env).file ?? path.join(fleetHomeOf(defaultHome(env)), "config.env")}. Re-pin with cloud-worker.mjs pin, run the cloud-capabilities lane on a pushed tooling head, then run check.`,
      setupScript: setup.text };
  }
  const unmeasured = setup.checks.filter((key) => measured.checks[key] !== true);
  if (!measured.fresh || unmeasured.length) {
    const seen = setup.checks.filter((key) => measured.checks[key] === true);
    return { check: "lane-tools", ok: null, detail: `The last capability run on this account and environment (${new Date(measured.at).toISOString()}) measured ${seen.length ? names(seen) : "none of the setup's tools"} present${unmeasured.length ? ` and did not measure ${names(unmeasured)}` : ""}. It needs a fresh capability run before capability lanes: run the cloud-capabilities lane on a pushed tooling head, then run check.` };
  }
  return { check: "lane-tools", ok: true, detail: `A current measured run on this account and environment verified ${names(setup.checks)}.` };
}
