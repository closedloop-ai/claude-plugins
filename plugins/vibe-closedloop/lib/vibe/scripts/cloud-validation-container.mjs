import { DOCKER_DRIVERS, DOCKER_HELLO_WORLD, DOCKER_RATE_LIMIT, DOCKER_RATE_LIMIT_PATTERN, dockerDaemonArgs } from "./cloud-docker-daemon.mjs";

export const DOCKER_REQUIRED = "CLOUD_DOCKER_REQUIRED";

/** Explain a missing daemon in an ordinary lane using the request field that enables it. */
export function dockerRequestDiagnostic(name) {
  return `${DOCKER_REQUIRED}: lane ${name} needs a Docker daemon. Set "docker": true on the validate lane.`;
}

/** Recognize daemon connection errors in both old and current Docker CLI wording. */
export function missingDockerDaemon(output) {
  return /(?:cannot connect to the docker daemon|failed to connect to (?:the )?docker (?:api|daemon)|(?:docker\.sock|Docker daemon).*?(?:no such file or directory|connection refused|is the docker daemon running))/i.test(output);
}

export const WEB_LIST = "e2e/run-containerized.sh -- --list";
const WEB_RUNNER = "e2e/run-containerized.sh";
const WEB_ENTRY = /^(?:pnpm (?:e2e:containerized|docker:ensure)|e2e\/run-containerized\.sh)(?:\s|$)/;
const CONTAINER_SPEC = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.spec\.[cm]?[jt]sx?$/;
const ASSIGNMENT = /^([A-Z][A-Z0-9_]*)=(?:'([A-Za-z0-9,._+:@%/ -]*)'|"([A-Za-z0-9,._+:@%/ -]*)"|([A-Za-z0-9,._+:@%/-]*))[ \t]+/;
const SELECTION = /^(?:DESKTOP_)?E2E_(?:.*_)?(?:SMOKE_TAG|CHANGED_SPECS|SHARD|QUARANTINE_TAG|QUARANTINE_SIGNAL_PASS|QUARANTINE_ON_GATE_FAILURE|QUARANTINE_ONLY|WORKERS)$/;
const unavailable = (detail) => `{ printf '%s\\n' 'CLOUD_E2E_UNAVAILABLE: ${detail}' >&2; exit 78; }`;
const DOCKER_READY_SECONDS = 60;
const DOCKER_HELLO_SECONDS = 120;
const DOCKER_STOP_SECONDS = 30;
const quoted = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

/** A managed web lane launches the committed browser runner on a single managed Compose stack. */
export function isManagedWebLane({ command }) {
  let entry = command;
  for (let match; (match = ASSIGNMENT.exec(entry));) entry = entry.slice(match[0].length);
  return WEB_ENTRY.test(entry) && !entry.startsWith("pnpm docker:ensure");
}

/** Read literal selection assignments and admit only the runner inputs declared by the committed CI workflows. */
export function e2eSelection(command, readCommitted, { workflows, laneReport, prefix, legacy = [] }) {
  const env = {};
  if (typeof command !== "string" || !ASSIGNMENT.test(command)) return { command, env };
  const declared = new Set(legacy);
  let report = "";
  try { report = String(readCommitted(laneReport)); } catch { /* Older checkouts only have workflow declarations. */ }
  // The repository's lane report enumerates which environment values its emitted command sets.
  const reportSelection = /\bSELECTION_ENV\s*=\s*\[([^\]]*)\]/.exec(report)?.[1] ?? "";
  const reported = new Set([...reportSelection.matchAll(/["']([A-Z][A-Z0-9_]*)["']/g)].map(([, key]) => key));
  for (const file of new Set(workflows.filter(Boolean))) {
    let yaml;
    try { yaml = String(readCommitted(file)); } catch { continue; }
    for (const [, key] of yaml.matchAll(/^\s*([A-Z][A-Z0-9_]*):[^\r\n]*$/gm)) {
      if (key.startsWith(prefix) && (reported.has(key) || SELECTION.test(key))) declared.add(key);
    }
  }
  for (let match; (match = ASSIGNMENT.exec(command));) {
    const [input, key, single, double, bare] = match;
    if (!declared.has(key)) break;
    env[key] = single ?? double ?? bare;
    command = command.slice(input.length);
  }
  return { command, env };
}

/** Parse selection words as literal argv. Shell expansion is never evaluated. */
function selectionWords(input) {
  const words = input.match(/(?:'[^'\r\n]*'|"[^"\r\n]*"|[^\s'"]+)+/g) ?? [];
  if (words.join(" ") !== input) return null;
  return words.map(word => word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
}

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
  const smoke = ["docker", ...DOCKER_HELLO_WORLD].join(" ");
  const hello = `if command -v timeout >/dev/null; then timeout ${DOCKER_HELLO_SECONDS} ${smoke}; else ${smoke}; fi`;
  return `command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || ${unavailable("Docker daemon and Compose are required by this containerized lane.")}; ` +
    `if ! docker info >/dev/null 2>&1; then ` +
    `command -v dockerd >/dev/null && [ "$(id -u)" = 0 ] || ${unavailable("Docker daemon and Compose are required by this containerized lane; no daemon runs and this lane cannot start one as root.")}; ` +
    `dd=$(mktemp -d /tmp/vibe-dockerd.XXXXXXXX) || exit 1; up=; rate_limited=; for driver in ${DOCKER_DRIVERS.join(" ")}; do ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER starting dockerd with the $driver storage driver" >&2; ` +
    `if [ "$driver" = vfs ]; then ${daemon("vfs")} >"$dd/$driver.log" 2>&1 & else ${daemon("default")} >"$dd/$driver.log" 2>&1 & fi; dp=$!; w=0; ` +
    // A daemon that already exited ends the wait at once; the check after the loop still decides whether one answers.
    `until docker info >/dev/null 2>&1; do kill -0 "$dp" 2>/dev/null && [ "$w" -lt ${DOCKER_READY_SECONDS} ] || break; w=$((w+1)); sleep 1; done; ` +
    `if docker info >/dev/null 2>&1 && { ${hello}; } >"$dd/$driver.pull" 2>&1; then up=$driver; break; fi; ` +
    `if [ -f "$dd/$driver.pull" ]; then ` +
    `if grep -Eiq ${quoted(DOCKER_RATE_LIMIT_PATTERN)} "$dd/$driver.pull"; then rate_limited=1; fi; ` +
    `tail -n 20 "$dd/$driver.pull" >&2; fi; ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER the dockerd with the $driver storage driver did not answer and run hello-world:" >&2; tail -n 20 "$dd/$driver.log" >&2; ` +
    // Stop only the daemon this lane started, and wait for it to release the socket and pid file before the next start.
    `if [ "$dp" -gt 1 ] && kill -0 "$dp" 2>/dev/null; then kill -TERM "$dp" 2>/dev/null; w=0; ` +
    `while kill -0 "$dp" 2>/dev/null && [ "$w" -lt ${DOCKER_STOP_SECONDS} ]; do w=$((w+1)); sleep 1; done; fi; done; ` +
    `if [ -z "$up" ] && [ -n "$rate_limited" ]; then ` +
    `printf '%s\\n' '${DOCKER_RATE_LIMIT}: Docker Hub image pull was rate-limited during the hello-world check.' >&2; exit 78; fi; ` +
    `[ -n "$up" ] || ${unavailable("no dockerd this lane started answered and ran hello-world, with the default or the vfs storage driver.")}; ` +
    `printf '%s\\n' "CLOUD_E2E_DOCKER dockerd runs with the $up storage driver" >&2; fi`;
}

/** Collect committed spec paths and forward Playwright selection values unchanged. */
function containerSelection(args) {
  if (args.length === 1 && args[0] === "--list") return { specs: [] };
  const specs = [];
  let grep, invert;
  const options = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-") && CONTAINER_SPEC.test(arg)) specs.push(arg.startsWith("e2e/") ? arg : `e2e/${arg}`);
    else {
      const option = /^(--project|--grep(?:-invert)?|--shard|-g)(?:=(.*))?$/.exec(arg);
      if (!option) return null;
      const [, flag, assigned] = option;
      const key = flag === "-g" ? "--grep" : flag;
      const value = assigned ?? args[++index];
      if ((options.has(key) && key !== "--project") || !value || value.startsWith("-") || /[\x00-\x1f]/.test(value)) return null;
      if (key === "--project" && !/^[\w*-]+$/.test(value)) return null;
      if (key === "--shard" && !/^[1-9]\d*\/[1-9]\d*$/.test(value)) return null;
      if (key === "--grep") grep = value;
      if (key === "--grep-invert") invert = value;
      options.add(key);
    }
  }
  return args.length ? { specs, grep, invert } : null;
}

/** An exclusion for a tag absent from the declared setup case can keep the setup dependency. */
function excludesWebSetup(pattern, setup) {
  if (!pattern) return false;
  try {
    const literal = /^\/(.*)\/([a-z]*)$/.exec(pattern);
    const expression = literal ? new RegExp(literal[1], literal[2]) : new RegExp(pattern);
    return expression.test([setup.project ?? "setup", setup.file, setup.title].join(" "));
  } catch { return true; }
}

/** Resolve a web lane to checked argv using the provider's workflow list for selection assignments. */
export function webContainerArgv(command, readCommitted, recipe) {
  const { command: entry, env } = e2eSelection(command, readCommitted, {
    workflows: recipe?.webWorkflows ?? [], laneReport: "scripts/lint/browser-e2e-lane.ts", prefix: "E2E_",
  });
  if (!WEB_ENTRY.test(entry)) return null;
  const words = selectionWords(entry);
  const pnpm = words?.[0] === "pnpm";
  const [script, ...args] = words?.slice(pnpm ? 1 : 0) ?? [];
  // Nightly CI can reuse its prebuilt images. That switch belongs to the runner, before its Playwright separator.
  const selection = args[0] === "--no-build" && script !== "docker:ensure" ? args.slice(1) : args;
  const selected = !words ? null : selection.length === 0 ? { specs: [] }
    : script !== "docker:ensure" && selection[0] === "--" ? containerSelection(selection.slice(1)) : null;
  if (!selected) throw new Error("Cloud E2E lanes require the committed web runner and a documented container argument");
  try {
    if (pnpm) {
      const scripts = JSON.parse(readCommitted("package.json")).scripts;
      if (typeof scripts?.[script] !== "string" || !scripts[script].trim()) throw new Error("missing script");
    } else readCommitted(WEB_RUNNER);
    for (const file of selected.specs) readCommitted(file);
  } catch { throw new Error(`CLOUD_E2E_UNAVAILABLE: required ${pnpm ? "pnpm script or spec" : WEB_RUNNER + " or spec"} missing from the exact commit`); }
  // A title filter also applies to dependency projects in explicit setup selections.
  const setup = recipe?.webSetupTest;
  if (setup && (selected.grep || excludesWebSetup(selected.invert, setup))) {
    throw new Error(`CLOUD_E2E_UNAVAILABLE: the title filter can exclude the setup test "${setup.title}" in ${setup.file}. Use spec paths without a title filter so the setup test runs.`);
  }
  const assignments = Object.entries(env).map(([key, value]) => key + "=" + value);
  return assignments.length ? ["env", ...assignments, ...words] : words;
}

/** The supervisor runs the checked web command once, with Docker started by the same code as the legacy wrapper. */
export function managedWebContainerCommand(command, readCommitted, recipe) {
  const argv = webContainerArgv(command, readCommitted, recipe);
  if (!argv) throw new Error("CLOUD_E2E_UNAVAILABLE: the managed runner requires a documented web container command");
  return ["bash", ["-c", `(${dockerStartCommand(recipe)}) && exec "$@"`, "vibe-web-container", ...argv]];
}
