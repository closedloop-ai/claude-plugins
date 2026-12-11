import { spawnSync } from "node:child_process";
import path from "node:path";
import { commandSegments } from "../../../hooks/command-segments.mjs";

const HARNESS_TOOLS = ["dbus-run-session", "xvfb-run", "gnome-keyring-daemon"];
const LAUNCHER = `set -o pipefail
runtime=$(mktemp -d "\${TMPDIR:-/tmp}/vibe-private-display.XXXXXX") || exit
trap 'rm -rf -- "$runtime"' EXIT
export XDG_RUNTIME_DIR="$runtime"
printf %s "" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 || exit
xvfb-run -a --server-args="-screen 0 1920x1080x24" "$@"`;

export const DESKTOP_RUN_ELSEWHERE = "in cloud validation, which runs the whole Desktop suite, or on the heavy host with pre-pr-lanes.mjs run --fleet-where remote";
export const NOT_RUN_NO_DESKTOP_HARNESS = `no displayless Linux Electron harness on this machine and vibe never launches Electron natively; recorded not-run here, which satisfies nothing: run it ${DESKTOP_RUN_ELSEWHERE}`;
export const NATIVE_DESKTOP_SLOT = "a macOS host that runs native Desktop e2e takes it only through the provider's native Desktop e2e slot, never a fleet heavy slot";
const PACKAGE_MANAGERS = new Set(["pnpm", "npm", "yarn"]);
const WORKSPACE_SELECTOR = /^(-C|-F|--dir|--filter(?:-prod)?|--workspace|--prefix)(?:=(.*))?$/;
const DESKTOP_WORKSPACE = /^(?:@[^/]+\/)?desktop(?:\.\.\.)?$/;
const ELECTRON_BIN = /^electron(?:\.exe)?$/;
const DESKTOP_LAUNCH = /^(?:start|dev(?::(?:browser|static))?|preview|test:electron(?::\S+)?|test:e2e(?::\S+)?|test:web-smoke)$/;
const DESKTOP_ALIAS = /^desktop:(?:start|dev|preview|prod-origins|test:e2e(?::\S+)?)$/;
const RECURSIVE_FLAGS = new Set(["-r", "--recursive", "--workspaces", "-ws"]);
const COMMAND_LAUNCHERS = new Set(["npx", "bunx", "timeout", "gtimeout", "nice", "setsid", "caffeinate", "xargs"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
const WITNESS_ENTRY = /(?:^|\/)lane-run-witness\.mjs$/;

// Only an actual package-manager E2E script in one unambiguous workspace can earn evidence.
function e2eTestInvocation(lane) {
  if (typeof lane !== "string") return null;
  const [segment, ...other] = commandSegments(lane);
  if (!segment || other.length || !PACKAGE_MANAGERS.has(path.basename(segment.words[0] ?? ""))) return null;
  const { words } = segment;
  let index = 1;
  let scope;
  for (; index < words.length; index++) {
    const selector = /^(-C|-F|--dir|--filter(?:-prod)?)(?:=(.*))?$/.exec(words[index]);
    if (!selector) break;
    const target = selector[2] ?? words[++index];
    if (!target || scope) return null;
    const directory = selector[1] === "-C" || selector[1] === "--dir";
    if (directory && (path.posix.isAbsolute(target) || target.split("/").includes(".."))) return null;
    scope = directory
      ? { directory: path.posix.normalize(target).replace(/\/$/, ""), desktop: path.posix.basename(target) === "desktop" }
      : { workspace: target, desktop: /^(?:@[\w.-]+\/)?desktop$/.test(target) };
  }
  if (words[index] === "run") index++;
  const script = words[index];
  if (!["test:e2e", "test:e2e:desktop", "test:web-smoke"].includes(script)) return null;
  if (script === "test:e2e:desktop" && scope && !scope.desktop) return null;
  return { scope, script, desktop: !!scope?.desktop || script === "test:e2e:desktop", selected: words.length > index + 1 };
}

/** Verify the script and, for repository-bound evidence, the declared Desktop workspace. */
export function desktopTestInvocation(lane, recipe) {
  const test = e2eTestInvocation(lane);
  if (!test?.desktop) return null;
  if (!recipe) return test;
  const directory = path.posix.normalize(recipe.dir).replace(/\/$/, "");
  const matches = test.scope?.directory === directory || test.scope?.workspace === path.posix.basename(directory);
  return test.script === recipe.script && matches ? test : null;
}

/** Classify an explicit test recipe label for legacy diagnostics, independent of process admission. */
export function isDesktopE2eLane(lane) {
  return desktopTestInvocation(lane) !== null;
}

/** Identify an actual web Playwright test script. */
export function isWebE2eLane(lane) {
  return e2eTestInvocation(lane)?.desktop === false;
}

export function commandOnPath(tool) {
  return spawnSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status === 0;
}

/** Desktop needs Linux with the displayless tools available on the execution host. */
export function hasDisplaylessElectronHarness(platform = process.platform, onPath = commandOnPath) {
  return platform === "linux" && HARNESS_TOOLS.every(tool => onPath(tool));
}

export function requireDisplaylessElectronHarness() {
  if (!hasDisplaylessElectronHarness()) throw new Error(NOT_RUN_NO_DESKTOP_HARNESS);
}

/** Parse the command actually selected by a fleet lane witness or a direct slot launch. */
function payloadSegments(argv) {
  const quote = (words) => words.map(word => `'${String(word).replaceAll("'", "'\\''")}'`).join(" ");
  const witness = argv.findIndex(word => WITNESS_ENTRY.test(word));
  const command = witness >= 0 && witness === 1 && path.basename(argv[0]) === "node" &&
    argv[witness + 1] === "slot-run" && argv.length === witness + 6
    ? Buffer.from(argv[witness + 5], "base64url").toString("utf8") : quote(argv);
  const [outer, ...others] = commandSegments(command);
  const [shell, flags, payload, , ...forwarded] = outer?.words ?? [];
  // The slot's literal argv can be forwarded through a shell without spelling the command in its body.
  if (!others.length && SHELLS.has(path.basename(shell ?? "")) && /^-[a-z]*c[a-z]*$/.test(flags ?? "") &&
      /^(?:exec\s+(?:--\s+)?)?"\$@"$/.test(payload?.trim() ?? "") && forwarded.length) {
    return commandSegments(quote(forwarded), { expandShellPayloads: true })
      .map(segment => ({ ...segment, chdir: segment.chdir ?? outer.chdir }));
  }
  return commandSegments(command, { expandShellPayloads: true });
}

/** Read the selected command and workspace from pnpm, npm, Yarn or Turbo argv. */
function packagePayload(program, words) {
  const targets = [];
  let index = 1;
  let recursive = false;
  const readOptions = () => {
    while (words[index]?.startsWith("-")) {
      const flag = words[index++];
      if (flag === "--") break;
      const selector = WORKSPACE_SELECTOR.exec(flag) ?? (program === "npm" ? /^(-w)(?:=(.*))?$/.exec(flag) : null);
      if (selector) {
        const target = selector[2] ?? words[index++];
        if (target) targets.push(target);
      } else if (/^-[CF][^-]/.test(flag)) targets.push(flag.slice(2));
      else if (RECURSIVE_FLAGS.has(flag)) recursive = true;
    }
  };
  readOptions();
  if (program === "yarn" && words[index] === "workspace") {
    if (words[index + 1]) targets.push(words[index + 1]);
    index += 2;
  }
  if (["exec", "dlx", "x", "run"].includes(words[index])) { index++; readOptions(); }
  if (program !== "turbo" && words[index] !== "turbo") return { args: words.slice(index), targets, recursive };
  if (program !== "turbo") index++;
  if (words[index] === "run") index++;
  const args = [];
  while (index < words.length && words[index] !== "--") {
    if (words[index].startsWith("-")) readOptions();
    else args.push(words[index++]);
  }
  return { args, targets, recursive: true, turbo: true };
}

/** Match the explicit config path supplied to a test runner. */
function selectsConfig(args, matches) {
  return args.some((word, index) => {
    const config = /^(?:--config|-c)=(.*)$/.exec(word)?.[1] ??
      (["--config", "-c"].includes(word) ? args[index + 1] : /^-c[^-]/.test(word) ? word.slice(2) : undefined);
    return config !== undefined && matches(config);
  });
}

const desktopTarget = (target) => DESKTOP_WORKSPACE.test(target) || path.basename(target.replaceAll("\\", "/")) === "desktop";

function directLaunchRisk(program, args, desktop) {
  if (ELECTRON_BIN.test(program)) return `it runs ${program}`;
  if (program === "electron-vite" && ["dev", "preview"].includes(args[0])) return `electron-vite ${args[0]} starts Electron`;
  if (program === "vitest" && selectsConfig(args, config => /electron/i.test(config))) return "it selects an Electron Vitest configuration";
  if (program === "playwright" && args[0] === "test" && (desktop || selectsConfig(args, config => desktopTarget(path.dirname(config))))) {
    return "it selects Desktop Playwright tests";
  }
  if (COMMAND_LAUNCHERS.has(program)) {
    const electron = args.find(word => ELECTRON_BIN.test(path.basename(word)));
    if (electron) return `it runs ${electron}`;
    if (["npx", "bunx"].includes(program)) {
      const index = args.findIndex(word => !word.startsWith("-"));
      if (index >= 0) return directLaunchRisk(path.basename(args[index]), args.slice(index + 1), desktop);
    }
  }
  return null;
}

/** Why a recognized command could start Electron. The workspace scopes launch entry points, not compile or Node work. */
export function electronLaunchRisk(argv, cwd = process.cwd()) {
  const root = [path.resolve(cwd)];
  const directories = new Map([["root", root]]);
  for (const segment of payloadSegments(argv)) {
    if (segment.unreachable) continue;
    let scope = segment.scope;
    while (scope.includes("/") && !directories.has(scope)) scope = scope.slice(0, scope.lastIndexOf("/"));
    const inherited = directories.get(scope) ?? root;
    const locations = segment.chdir ? inherited.map(directory => path.resolve(directory, segment.chdir)) : inherited;
    if (segment.scopeEntry) directories.set(segment.scope, locations);
    const [command, ...operands] = segment.words;
    const program = path.basename(command ?? "");
    if (["cd", "pushd"].includes(program) && !segment.background) {
      const target = operands.at(-1);
      if (target && !target.startsWith("-")) {
        const next = locations.map(directory => path.resolve(directory, target));
        directories.set(segment.scope, segment.conditional ? [...new Set([...locations, ...next])] : next);
      }
      continue;
    }
    const desktop = locations.some(desktopTarget);
    const direct = directLaunchRisk(program, operands, desktop);
    if (direct) return direct;
    if (!PACKAGE_MANAGERS.has(program) && program !== "turbo") continue;
    const { args, targets, recursive, turbo } = packagePayload(program, segment.words);
    const [task = "", ...parameters] = args;
    const selectedDesktop = targets.length ? targets.some(desktopTarget) : desktop;
    const acrossWorkspaces = recursive && (!targets.length || targets.some(target => /[*?]/.test(target) && !target.startsWith("!")));
    if (!turbo) {
      const nested = directLaunchRisk(path.basename(task), parameters, selectedDesktop);
      if (nested) return nested;
    }
    const tasks = turbo ? args : [task];
    const launch = tasks.find(word => DESKTOP_ALIAS.test(word) || word === "test:e2e:desktop" ||
      ((selectedDesktop || acrossWorkspaces) && DESKTOP_LAUNCH.test(word)));
    if (launch) return `it runs the Desktop launch task ${launch}`;
  }
  return null;
}

/** The refusal for a payload that could start Electron on a host without the displayless harness. */
export function nativeElectronRefusal(risk) {
  return `${NOT_RUN_NO_DESKTOP_HARNESS}; ${NATIVE_DESKTOP_SLOT}. This payload could start Electron: ${risk}`;
}

/**
 * How this host runs `bin args`: inside the private display where the harness exists; elsewhere directly, unless the
 * payload could start Electron, which is refused before it starts.
 */
export function hostPayloadLaunch(bin, args, { cwd = process.cwd(), inheritedEnv = process.env, words = [bin, ...args],
  harness = hasDisplaylessElectronHarness() } = {}) {
  if (harness) return displaylessElectronLaunch(bin, args, inheritedEnv);
  const risk = electronLaunchRisk(words, cwd);
  if (risk) throw new Error(nativeElectronRefusal(risk));
  return { bin, args, env: { ...inheritedEnv } };
}

/** Launch within the repository's private D-Bus, keyring and Xvfb session. */
export function displaylessElectronLaunch(bin, args, inheritedEnv = process.env) {
  requireDisplaylessElectronHarness();
  const env = { ...inheritedEnv };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.WAYLAND_SOCKET;
  delete env.XAUTHORITY;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.BASH_ENV;
  delete env.ENV;
  return { bin: "dbus-run-session", args: ["--", "bash", "-c", LAUNCHER, "vibe-desktop", bin, ...args], env };
}
