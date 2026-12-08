import { spawnSync } from "node:child_process";
import { commandSegments } from "../../../hooks/command-segments.mjs";

const E2E_LANE = /\b(?:test:e2e|test:web-smoke)\b/;
const DESKTOP_TARGET = /(?:^|[\s/=:])desktop(?=$|[\s/:'"])/;
const HARNESS_TOOLS = ["dbus-run-session", "xvfb-run", "gnome-keyring-daemon"];
const LAUNCHER = 'set -o pipefail; printf %s "" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 || exit; exec xvfb-run -a --server-args="-screen 0 1920x1080x24" "$@"';

export const DESKTOP_RUN_ELSEWHERE = "in cloud validation, which runs the whole Desktop suite, or on the heavy host with pre-pr-lanes.mjs run --fleet-where remote";
export const NOT_RUN_NO_DESKTOP_HARNESS = `no displayless Linux Electron harness on this machine and vibe never launches Electron natively; recorded not-run here, which satisfies nothing: run it ${DESKTOP_RUN_ELSEWHERE}`;

/** Identify the Desktop path, workspace selector, or script suffix. */
export function targetsDesktop(lane) {
  return DESKTOP_TARGET.test(lane) || commandSegments(lane, { expandShellPayloads: true }).some(({ words, env }) =>
    [...words, ...Object.values(env)].some(word => DESKTOP_TARGET.test(word)));
}

/** Read the pnpm script position after workspace selection. Only an actual Desktop test can earn evidence. */
export function desktopTestInvocation(lane) {
  const [segment, ...other] = commandSegments(lane);
  if (!segment || other.length || segment.words[0] !== "pnpm") return null;
  const { words } = segment;
  let index = 1;
  let desktop = false;
  for (; index < words.length; index++) {
    const selector = /^(?:-C|-F|--dir|--filter(?:-prod)?)(?:=(.*))?$/.exec(words[index]);
    if (!selector) break;
    const target = selector[1] ?? words[++index];
    if (!target) return null;
    desktop ||= DESKTOP_TARGET.test(target);
  }
  if (words[index] === "run") index++;
  const script = words[index];
  return script === "test:e2e:desktop" || (desktop && script === "test:e2e")
    ? { selected: words.length > index + 1 } : null;
}

/** Identify commands that might need the Desktop harness, including commands outside the evidence recipe. */
export function isDesktopE2eLane(lane) {
  return E2E_LANE.test(lane) && targetsDesktop(lane);
}

/** Identify the local web Playwright lane. */
export function isWebE2eLane(lane) {
  return E2E_LANE.test(lane) && !targetsDesktop(lane);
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

/** Launch within the repository's private D-Bus, keyring and Xvfb session. */
export function displaylessElectronLaunch(bin, args, inheritedEnv = process.env) {
  requireDisplaylessElectronHarness();
  const env = { ...inheritedEnv };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  return { bin: "dbus-run-session", args: ["--", "bash", "-c", LAUNCHER, "vibe-desktop", bin, ...args], env };
}
