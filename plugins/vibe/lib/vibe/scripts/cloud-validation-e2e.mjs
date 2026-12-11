import path from "node:path";
import { WEB_LIST, dockerStartCommand as startDocker, webContainerArgv } from "./cloud-validation-container.mjs";
import { cloudRecipe, e2eWorkflow } from "./cloud-validation-recipes.mjs";
import { workflowSuiteSteps } from "./workflow-lane-definitions.mjs";
const SPEC = /^test\/e2e\/[A-Za-z0-9/_.-]+\.spec\.[cm]?[jt]sx?$/;
const E2E_INTENT = /(?:\b(?:docker:ensure|e2e:containerized)\b|run-containerized\.sh|(?:^|\s|:)test:e2e\b|\bplaywright\s+test\b|(?:^|[\s"'])e2e\/|\/test\/e2e\/)/i;

const unavailable = (detail) => `{ printf '%s\\n' 'CLOUD_E2E_UNAVAILABLE: ${detail}' >&2; exit 78; }`;
const DESKTOP_WORKFLOW = ".github/workflows/desktop-e2e-validation.yml";
const DESKTOP_SUITE = 'xvfb-run -a --server-args="-screen 0 1920x1080x24" pnpm test:e2e';
const LITERAL_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'([A-Za-z0-9,._+:@%/ -]*)'|"([A-Za-z0-9,._+:@%/ -]*)"|([A-Za-z0-9,._+:@%/-]*))[ \t]+/;
const quoted = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const note = (line) => `printf '%s\\n' ${quoted(line)} >&2`;

export const dockerStartCommand = (recipe = cloudRecipe) => startDocker(recipe);

/**
 * The committed Desktop workflow's own pre-suite steps and suite wrapper, run for one spec or the whole suite: every
 * `run` step before the suite step in its job (for example verifying the Electron binary and building Desktop), each in
 * its working directory with its literal env, then the suite step itself with its test command narrowed to the spec,
 * so a D-Bus session and an unlocked keyring the suite step sets up are kept. A step the cloud cannot run as committed
 * is named on stderr and skipped. Nothing here is hard-coded from one repository: it all comes from the exact commit.
 */
export function desktopSuiteCommand(workflow, directory, spec, selection = {}) {
  let plan;
  try { plan = workflowSuiteSteps(workflow, DESKTOP_SUITE); }
  catch (error) { throw new Error(`CLOUD_E2E_UNAVAILABLE: the exact commit's Desktop workflow cannot be read as CI runs it: ${error.message}`); }
  const where = (dir) => path.posix.normalize(dir);
  if (where(plan.suite.directory) !== where(directory)) {
    throw new Error(`CLOUD_E2E_UNAVAILABLE: the Desktop workflow runs its suite in ${plan.suite.directory}, not ${directory}`);
  }
  if (plan.suite.skip && !/expressions or secrets/.test(plan.suite.skip)) throw new Error(`CLOUD_E2E_UNAVAILABLE: the Desktop suite step cannot run in the cloud: ${plan.suite.skip}`);
  const calls = plan.suite.run.match(/pnpm test:e2e\b[^\n'";&|)]*/g) ?? [];
  if (calls.length !== 1) throw new Error("CLOUD_E2E_UNAVAILABLE: the Desktop suite step does not run exactly one pnpm test:e2e");
  // The test arguments (CI's shard selection) are replaced by the one spec, or dropped to run the whole suite.
  const suite = plan.suite.run.replace(/pnpm test:e2e\b[^\n'";&|)]*/, spec ? `pnpm test:e2e ${spec}` : "pnpm test:e2e");
  if (/\$\{\{/.test(suite)) throw new Error("CLOUD_E2E_UNAVAILABLE: the Desktop suite step needs GitHub expressions or secrets beyond its test arguments");
  const step = ({ name, run, directory: dir, env }) => {
    const exports = Object.entries(env).filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)).map(([key, value]) => `${key}=${quoted(value)}`);
    return `${note(`CLOUD_E2E_STEP ${name}`)}; (cd ${quoted(where(dir))} && ${exports.length ? `env ${exports.join(" ")} ` : ""}bash -eo pipefail -c ${quoted(run)}) || exit $?`;
  };
  const parts = plan.before.map((entry) => entry.skip ? note(`CLOUD_E2E_SKIPPED_STEP ${entry.name}: ${entry.skip}`) : step(entry));
  return [...parts, step({ ...plan.suite, run: suite, env: { ...plan.suite.env, ...selection } })].join("; ");
}

export const LANE_INDEX = "__VIBE_LANE_INDEX__";

/** Resolve a repo-owned pnpm command. One invocation runs the whole spec selection on one Compose stack. */
export function pnpmContainerLane(command, readCommitted) {
  if (!command.startsWith("pnpm ") || !webContainerArgv(command, readCommitted)) return null;
  // validationLanes replaces LANE_INDEX with the lane's final position. When the brief's private stream directory $d
  // exists, the wrapper writes its two summary lines into $d/<index>.stdout itself, so the machine record does not
  // depend on the agent redirecting a lane the Bash tool moved to the background; the exit-file pointer goes to stderr.
  // The lane starts Docker first the way the admitting measurement does (dockerStartCommand), so the repository's own
  // entry point finds a daemon that already runs containers instead of starting one only on the default driver.
  return `(umask 077; ld=$(mktemp -d /tmp/vibe-lane.XXXXXXXX) || exit 1; out=; case "\${d:-}" in /tmp/vibe-lane-results-??????) [ -d "$d" ] && out="$d/${LANE_INDEX}.stdout";; esac; ` +
    `say() { if [ -n "$out" ]; then printf '%s\\n' "$1" >>"$out"; else printf '%s\\n' "$1"; fi; }; [ -z "$out" ] || : >"$out"; ` +
    `say "started log=$ld/output.log exit-file=$ld/exit"; [ -z "$out" ] || printf 'started exit-file=%s/exit summary=%s\\n' "$ld" "$out" >&2; ` +
    `rc=0; { (${dockerStartCommand()}) && ${command}; } >"$ld/output.log" 2>&1 || rc=$?; printf '%s\\n' "$rc" >"$ld/exit"; say "exit=$rc log=$ld/output.log"; exit "$rc")`;
}

/** Name an E2E attempt even when its argv is outside the approved direct-lane shapes. */
export function looksLikeCloudE2E(command) {
  return typeof command === "string" && E2E_INTENT.test(command);
}

/** Read literal selection variables emitted by the Desktop lane selector. */
function desktopSelection(command) {
  const env = {};
  for (let match; (match = LITERAL_ASSIGNMENT.exec(command));) {
    const [prefix, key, single, double, bare] = match;
    if (!cloudRecipe.desktopSelectionEnv?.includes(key)) break;
    env[key] = single ?? double ?? bare;
    command = command.slice(prefix.length);
  }
  return { command, env };
}

/** Prefer the dedicated workflow and fall back to the Desktop job in the main E2E workflow. */
function committedDesktopSuite(readCommitted, directory, spec, selection) {
  const problems = [];
  for (const file of [DESKTOP_WORKFLOW, e2eWorkflow].filter(Boolean)) {
    let workflow;
    try { workflow = readCommitted(file).toString("utf8"); }
    catch { problems.push(`${file} is missing`); continue; }
    try { return desktopSuiteCommand(workflow, directory, spec, selection); }
    catch (error) { problems.push(`${file}: ${error.message.replace(/^CLOUD_E2E_UNAVAILABLE: /, "")}`); }
  }
  throw new Error(`CLOUD_E2E_UNAVAILABLE: no supported Desktop suite in the exact checkout (${problems.join("; ")}). Commit a Desktop job in ${e2eWorkflow ?? DESKTOP_WORKFLOW} with its setup steps and a run step in ${directory} using ${DESKTOP_SUITE} inside the repository's D-Bus and keyring wrapper, then submit that commit.`);
}

/**
 * Verify a documented E2E lane against exact committed files. Its generated command
 * probes the current cloud VM before any runner starts and never opens a display.
 */
export function resolveCloudE2ELane(command, readCommitted) {
  const committed = (file) => {
    try { return readCommitted(file); }
    catch { throw new Error(`CLOUD_E2E_UNAVAILABLE: required committed file ${file} is missing from the exact checkout`); }
  };
  if (command === WEB_LIST) {
    webContainerArgv(command, readCommitted);
    return `((${dockerStartCommand()}) && ${WEB_LIST})`;
  }
  const directory = cloudRecipe.desktopRoot;
  if (!directory || typeof command !== "string") return null;
  const suite = `pnpm --dir ${directory} test:e2e`;
  const prefix = `${suite} `;
  const { command: entryPoint, env } = desktopSelection(command);
  if (entryPoint !== suite && !entryPoint.startsWith(prefix)) return null;
  // The bare command is CI's whole suite step, run as committed; any argument must name one spec.
  const spec = entryPoint === suite ? null : specArgument(entryPoint.slice(prefix.length), directory);
  if (spec === undefined) return null;
  if (spec) committed(`${directory}/${spec}`);
  return `(test "$(uname -s)" = Linux && command -v Xvfb >/dev/null && command -v xvfb-run >/dev/null && command -v xauth >/dev/null || ${unavailable("Desktop E2E requires the repository-supported Linux Xvfb and xauth harness.")}; ${committedDesktopSuite(readCommitted, directory, spec, env)})`;
}

/** The one spec a Desktop lane argument names, relative to the Desktop root, or undefined when it names none. */
function specArgument(argument, directory) {
  const spec = argument.startsWith(directory + "/") ? argument.slice(directory.length + 1) : argument;
  return SPEC.test(spec) && !spec.split("/").some((segment) => !segment || segment === "." || segment === "..") ? spec : undefined;
}
