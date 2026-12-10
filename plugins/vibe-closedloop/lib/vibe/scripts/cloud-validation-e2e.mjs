import path from "node:path";
import { DOCKER_DRIVERS, dockerDaemonArgs } from "./cloud-docker-daemon.mjs";
import { cloudRecipe } from "./cloud-validation-recipes.mjs";
import { workflowSuiteSteps } from "./workflow-lane-definitions.mjs";
const WEB_LIST = "e2e/run-containerized.sh -- --list";
const SPEC = /^test\/e2e\/[A-Za-z0-9/_.-]+\.spec\.[cm]?[jt]sx?$/;
const CONTAINER_SPEC = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.spec\.[cm]?[jt]sx?$/;
const CONTAINER_PROJECT = /^--project=[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const E2E_INTENT = /(?:\b(?:docker:ensure|e2e:containerized)\b|run-containerized\.sh|(?:^|\s|:)test:e2e\b|\bplaywright\s+test\b|(?:^|[\s"'])e2e\/|\/test\/e2e\/)/i;

const unavailable = (detail) => `{ printf '%s\\n' 'CLOUD_E2E_UNAVAILABLE: ${detail}' >&2; exit 78; }`;
const DESKTOP_WORKFLOW = ".github/workflows/desktop-e2e-validation.yml";
const DESKTOP_SUITE = 'xvfb-run -a --server-args="-screen 0 1920x1080x24" pnpm test:e2e';
const DOCKER_READY_SECONDS = 60;
const DOCKER_HELLO_SECONDS = 120;
const DOCKER_STOP_SECONDS = 30;
const quoted = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const note = (line) => `printf '%s\\n' ${quoted(line)} >&2`;

/**
 * Start Docker the way the capability probe's `dockerBootstrap` measurement does when no daemon answers yet: a plain
 * root dockerd with the default storage driver that answers and runs hello-world, else, after stopping that daemon,
 * one with `--storage-driver vfs` that does. The Claude cloud starts with no daemon, and its default driver's
 * hello-world passes on some runs and fails on others while vfs passes, so the measurement admits a lane when either
 * driver worked and this start tries both in the same order. Each failed daemon's log tail goes to stderr. Both take
 * their arguments, the repository's own daemon arguments included, from cloud-docker-daemon.mjs.
 */
export function dockerStartCommand(recipe = cloudRecipe) {
  const daemon = (driver) => ["dockerd", ...dockerDaemonArgs(driver, recipe).map(quoted)].join(" ");
  const hello = `if command -v timeout >/dev/null; then timeout ${DOCKER_HELLO_SECONDS} docker run --rm hello-world; else docker run --rm hello-world; fi`;
  return `command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || ${unavailable("Docker daemon and Compose are required by this containerized lane.")}; ` +
    `if ! docker info >/dev/null 2>&1; then ` +
    `command -v dockerd >/dev/null && [ "$(id -u)" = 0 ] || ${unavailable("Docker daemon and Compose are required by this containerized lane; no daemon runs and this lane cannot start one as root.")}; ` +
    `dd=$(mktemp -d /tmp/vibe-dockerd.XXXXXXXX) || exit 1; up=; for driver in ${DOCKER_DRIVERS.join(" ")}; do ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER starting dockerd with the $driver storage driver" >&2; ` +
    `if [ "$driver" = vfs ]; then ${daemon("vfs")} >"$dd/$driver.log" 2>&1 & else ${daemon("default")} >"$dd/$driver.log" 2>&1 & fi; dp=$!; w=0; ` +
    // A daemon that already exited ends the wait at once; the check after the loop still decides whether one answers.
    `until docker info >/dev/null 2>&1; do kill -0 "$dp" 2>/dev/null && [ "$w" -lt ${DOCKER_READY_SECONDS} ] || break; w=$((w+1)); sleep 1; done; ` +
    `if docker info >/dev/null 2>&1 && { ${hello}; } >>"$dd/$driver.log" 2>&1; then up=$driver; break; fi; ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER the dockerd with the $driver storage driver did not answer and run hello-world:" >&2; tail -n 20 "$dd/$driver.log" >&2; ` +
    // Stop only the daemon this lane started, and wait for it to release the socket and pid file before the next start.
    `if [ "$dp" -gt 1 ] && kill -0 "$dp" 2>/dev/null; then kill -TERM "$dp" 2>/dev/null; w=0; ` +
    `while kill -0 "$dp" 2>/dev/null && [ "$w" -lt ${DOCKER_STOP_SECONDS} ]; do w=$((w+1)); sleep 1; done; fi; done; ` +
    `[ -n "$up" ] || ${unavailable("no dockerd this lane started answered and ran hello-world, with the default or the vfs storage driver.")}; ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER dockerd runs with the $up storage driver" >&2; fi`;
}

/**
 * The committed Desktop workflow's own pre-suite steps and suite wrapper, run for one spec or the whole suite: every
 * `run` step before the suite step in its job (for example verifying the Electron binary and building Desktop), each in
 * its working directory with its literal env, then the suite step itself with its test command narrowed to the spec,
 * so a D-Bus session and an unlocked keyring the suite step sets up are kept. A step the cloud cannot run as committed
 * is named on stderr and skipped. Nothing here is hard-coded from one repository: it all comes from the exact commit.
 */
export function desktopSuiteCommand(workflow, directory, spec) {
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
  return [...parts, step({ ...plan.suite, run: suite })].join("; ");
}

export const LANE_INDEX = "__VIBE_LANE_INDEX__";

/** Collect committed spec paths while allowing only one project and the CI quarantine exclusion. */
function containerSpecPaths(args) {
  if (args.length === 1 && args[0] === "--list") return [];
  const specs = [];
  let project = false;
  let excludeQuarantine = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-") && CONTAINER_SPEC.test(arg)) specs.push(arg.startsWith("e2e/") ? arg : `e2e/${arg}`);
    else if (!project && CONTAINER_PROJECT.test(arg)) project = true;
    else if (!excludeQuarantine && arg === "--grep-invert" && args[index + 1] === "@quarantine") {
      excludeQuarantine = true;
      index += 1;
    } else return null;
  }
  return specs.length ? specs : null;
}

/** Resolve a repo-owned pnpm command. One invocation runs the whole spec selection on one Compose stack. */
export function pnpmContainerLane(command, readCommitted) {
  if (!/^pnpm (?:docker:ensure|e2e:containerized)(?:\s|$)/.test(command)) return null;
  const words = command.split(" ");
  const [, script, separator, ...rest] = words;
  const specPaths = words.length === 2 ? []
    : script === "e2e:containerized" && separator === "--" ? containerSpecPaths(rest) : null;
  if (!specPaths) throw new Error("Cloud E2E lanes require the exact pnpm entry point and a documented container argument");
  try {
    const scripts = JSON.parse(readCommitted("package.json")).scripts;
    if (typeof scripts?.[script] !== "string" || !scripts[script].trim()) throw new Error("missing script");
    for (const file of specPaths) readCommitted(file);
  } catch { throw new Error("CLOUD_E2E_UNAVAILABLE: required pnpm script or spec missing from the exact commit"); }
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
    committed("e2e/run-containerized.sh");
    return `(${dockerStartCommand()}; ${WEB_LIST})`;
  }
  const directory = cloudRecipe.desktopRoot;
  const suite = `pnpm --dir ${directory} test:e2e`;
  const prefix = `${suite} `;
  if (!directory || typeof command !== "string" || (command !== suite && !command.startsWith(prefix))) return null;
  // The bare command is CI's whole suite step, run as committed; any argument must name one spec.
  const spec = command === suite ? null : specArgument(command.slice(prefix.length), directory);
  if (spec === undefined) return null;
  if (spec) committed(`${directory}/${spec}`);
  const workflow = committed(DESKTOP_WORKFLOW).toString("utf8");
  if (!workflow.includes(DESKTOP_SUITE)) {
    throw new Error("CLOUD_E2E_UNAVAILABLE: the exact commit does not name the supported displayless Desktop workflow");
  }
  return `(test "$(uname -s)" = Linux && command -v Xvfb >/dev/null && command -v xvfb-run >/dev/null && command -v xauth >/dev/null || ${unavailable("Desktop E2E requires the repository-supported Linux Xvfb and xauth harness.")}; ${desktopSuiteCommand(workflow, directory, spec)})`;
}

/** The one spec a Desktop lane argument names, relative to the Desktop root, or undefined when it names none. */
function specArgument(argument, directory) {
  const spec = argument.startsWith(directory + "/") ? argument.slice(directory.length + 1) : argument;
  return SPEC.test(spec) && !spec.split("/").some((segment) => !segment || segment === "." || segment === "..") ? spec : undefined;
}
