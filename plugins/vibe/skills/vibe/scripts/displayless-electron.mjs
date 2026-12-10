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
const DESKTOP_WORD = /(?:^|[/@=:])desktop(?:$|[/:])/;
const ELECTRON_BIN = /^electron(?:\.exe)?$/;
const E2E_SCRIPT = /^test:(?:e2e(?::\S+)?|web-smoke)$/;
const RECURSIVE_RUN = new Set(["-r", "--recursive", "turbo", "--workspaces", "-ws", "run-many", "lerna"]);
const WITNESS_ENTRY = /(?:^|\/)lane-run-witness\.mjs$/;

// Only an actual package-manager E2E script in one unambiguous workspace can earn evidence.
function e2eTestInvocation(lane) {
  if (typeof lane !== "string") return null;
  const [segment, ...other] = commandSegments(lane);
  if (!segment || other.length || !["pnpm", "npm", "yarn"].includes(path.basename(segment.words[0] ?? ""))) return null;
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
  const quoted = argv.map(word => `'${String(word).replaceAll("'", "'\\''")}'`).join(" ");
  const witness = argv.findIndex(word => WITNESS_ENTRY.test(word));
  const command = witness >= 0 && witness === 1 && path.basename(argv[0]) === "node" &&
    argv[witness + 1] === "slot-run" && argv.length === witness + 6
    ? Buffer.from(argv[witness + 5], "base64url").toString("utf8") : quoted;
  return commandSegments(command, { expandShellPayloads: true, trackArguments: true });
}

function vitestArgs(words) {
  const [program, ...args] = words;
  if (path.basename(program ?? "") === "vitest") return args;
  if (["pnpm", "npm", "yarn"].includes(path.basename(program ?? "")) && args[0] === "exec" && args[1] === "vitest") {
    return args.slice(2);
  }
  return null;
}

function electronVitestConfig(args) {
  return args?.some((word, index) => {
    const config = /^(?:--config|-c)=(.*)$/.exec(word)?.[1] ??
      (["--config", "-c"].includes(word) ? args[index + 1] : /^-c[^-]/.test(word) ? word.slice(2) : "");
    return /electron/i.test(config ?? "");
  });
}

/** Only one Vitest invocation and an optional directory change qualify for the Desktop node lane. */
function isNodeVitest(segments) {
  if (segments.length < 1 || segments.length > 2) return false;
  if (segments.some(segment => segment.hasSubstitution || segment.controls.length ||
    segment.argumentInfo?.some(argument => argument.expandable))) return false;
  const last = segments.at(-1);
  const args = vitestArgs(last.words);
  return args?.[0] === "run" && !electronVitestConfig(args) &&
    (segments.length === 1 || (segments[0].words.length === 2 && segments[0].words[0] === "cd"));
}

/** Why `argv` run in `cwd` could start Electron, or null; it judges words only, so an opaque script it runs is not read. */
export function electronLaunchRisk(argv, cwd = process.cwd()) {
  const segments = payloadSegments(argv);
  const words = [...argv, ...segments.flatMap(segment => segment.words)];
  const electron = words.find(word => ELECTRON_BIN.test(path.basename(word)));
  if (electron) return `it runs ${electron}`;
  if (segments.some(segment => electronVitestConfig(vitestArgs(segment.words)))) return "it selects an Electron Vitest configuration";
  if (isNodeVitest(segments)) return null;
  if (path.basename(cwd) === "desktop") return `it runs in the Desktop directory ${cwd}`;
  const desktop = words.find(word => DESKTOP_WORD.test(word));
  if (desktop) return `it names the Desktop workspace (${desktop})`;
  const lanes = words.filter(word => E2E_SCRIPT.test(word));
  if (lanes.length && words.some(word => RECURSIVE_RUN.has(word))) return `it runs ${lanes[0]} across workspaces, the Desktop one included`;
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
