import { DOCKER_DRIVERS, dockerDaemonArgs } from "./cloud-docker-daemon.mjs";

export const WEB_LIST = "e2e/run-containerized.sh -- --list";
export const isManagedWebLane = ({ command }) => command === WEB_LIST || /^pnpm e2e:containerized(?:\s|$)/.test(command);
const CONTAINER_SPEC = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.spec\.[cm]?[jt]sx?$/;
const CONTAINER_PROJECT = /^--project=[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const unavailable = (detail) => `{ printf '%s\\n' 'CLOUD_E2E_UNAVAILABLE: ${detail}' >&2; exit 78; }`;
const DOCKER_READY_SECONDS = 60;
const DOCKER_HELLO_SECONDS = 120;
const DOCKER_STOP_SECONDS = 30;
const quoted = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

/**
 * Start Docker the way the capability probe's `dockerBootstrap` measurement does when no daemon answers yet: a plain
 * root dockerd with the default storage driver that answers and runs hello-world, else, after stopping that daemon,
 * one with `--storage-driver vfs` that does. The Claude cloud starts with no daemon, and its default driver's
 * hello-world passes on some runs and fails on others while vfs passes, so the measurement admits a lane when either
 * driver worked and this start tries both in the same order. Each failed daemon's log tail goes to stderr. Both take
 * their arguments, the repository's own daemon arguments included, from cloud-docker-daemon.mjs.
 */
export function dockerStartCommand(recipe) {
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

/** Resolve a web lane to checked argv. The managed host repeats the checks before launching it. */
export function webContainerArgv(command, readCommitted) {
  if (command === WEB_LIST) {
    try { readCommitted("e2e/run-containerized.sh"); }
    catch { throw new Error("CLOUD_E2E_UNAVAILABLE: required committed file e2e/run-containerized.sh is missing from the exact checkout"); }
    return command.split(" ");
  }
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
  return words;
}

/** The supervisor runs the checked web command once, with Docker started by the same code as the legacy wrapper. */
export function managedWebContainerCommand(command, readCommitted, recipe) {
  const argv = webContainerArgv(command, readCommitted);
  if (!argv) throw new Error("CLOUD_E2E_UNAVAILABLE: the managed runner requires a documented web container command");
  return ["bash", ["-c", `(${dockerStartCommand(recipe)}) && exec "$@"`, "vibe-web-container", ...argv]];
}
