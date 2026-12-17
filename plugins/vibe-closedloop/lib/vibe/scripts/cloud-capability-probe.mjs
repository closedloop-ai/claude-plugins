#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { DOCKER_HELLO_WORLD, DOCKER_RATE_LIMIT, DOCKER_RATE_LIMIT_PATTERN, dockerDaemonArgs } from "./cloud-docker-daemon.mjs";
import { boundedFailureLine, boundedDiagnostic, FAILURES_LINE_BYTES, diagnosticSecrets } from "./cloud-outcome-artifact.mjs";
import { measureE2eIdentity } from "./cloud-e2e-identity.mjs";
import { e2eRecipe } from "./cloud-validation-recipes.mjs";
import { probeCloudHostRuntime, redactSecrets } from "./cloud-validation-host.mjs";
import { runBoundedDetailed } from "../../../skills/vibe/scripts/run-bounded.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const ELECTRON_VERSION = "43.8.4";
const ELECTRON_SMOKE = fileURLToPath(new URL("./cloud-capability-electron.cjs", import.meta.url));
const READINESS_MS = 25_000;
const CAPTURE_BYTES = 7000;
const DEFAULT_DATA_PARENT = "/var/lib";
const STEP_GRACE_MS = 30_000;
const RATE_LIMIT = new RegExp(DOCKER_RATE_LIMIT_PATTERN, "i");

function result(code, output, reason) {
  return { result: code === 0 ? "YES" : "NO", exitCode: code, output, ...(reason ? { reason } : {}) };
}

function fail(reason, output = "") { return result(null, output, reason); }

async function run(command, args, seconds) {
  try {
    const { code, output } = await runBoundedDetailed(command, args, { seconds, capture: true, captureBytes: CAPTURE_BYTES, drainGroup: true });
    return result(code, output, code === 124 ? "timed out" : null);
  } catch (error) { return fail(error.code ?? error.message); }
}

/**
 * `command` with a hard stop: a step still pending `graceMs` after its own bound ends as a failure that names the step,
 * so one call that never returns (a child holding the captured streams open) cannot hold the probe.
 */
export function boundedSteps(command, { graceMs = STEP_GRACE_MS, timer = (ms) => sleep(ms, null, { ref: false }) } = {}) {
  return (file, args, seconds) => {
    const step = [file, ...args].join(" ");
    const stalled = timer(seconds * 1000 + graceMs)
      .then(() => fail(`step stalled: ${step} did not return within ${seconds}s and a ${Math.round(graceMs / 1000)}s grace`));
    return Promise.race([command(file, args, seconds), stalled]);
  };
}

/** Measure the lane tools the cloud worker shell actually selects: zsh's configured packages and the exact tool versions. */
export async function measureLaneTools(command = run, failures = {}, { actorNodeMajor } = {}) {
  const probes = [
    // dpkg's own state, not `zsh --version`: an unpacked but unconfigured zsh still runs (r24 left both iU).
    ["zsh", "dpkg-query", ["-W", "-f=${Status}\\n", "zsh", "zsh-common"], /^install ok installed\ninstall ok installed$/],
    ["uv", "uv", ["--version"], /^uv [0-9]+\./],
    ["python313", "uv", ["run", "--offline", "--no-project", "--python", "3.13", "python", "--version"], /^Python 3\.13\.[0-9]+/],
    ...(actorNodeMajor === undefined ? [["node24", "node", ["--version"], /^v24\.[0-9]+\.[0-9]+/]] : []),
    ["pnpm", "pnpm", ["--version"], /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/],
  ];
  const flags = actorNodeMajor === undefined ? {} : { node24: actorNodeMajor === 24 };
  for (const [name, binary, args, version] of probes) {
    const result = await command(binary, args, 10);
    // The capture merges stderr, where uv prints environment deprecation warnings ahead of the version line.
    const output = result.output.split("\n").filter((line) => !/^warning: /.test(line)).join("\n").trim();
    flags[name] = result.result === "YES" && version.test(output);
    if (!flags[name]) {
      const step = [binary, ...args].join(" ");
      const reason = result.result === "YES" ? "unexpected version output" : result.reason;
      failures[name] = { ...result, result: "NO", reason: reason ? `${step}: ${reason}` : step };
    }
  }
  return flags;
}

/** Track the one dockerd child this probe created, including an early spawn error or natural exit. */
export function startDockerProbe(args, spawnChild = spawn, pause = sleep) {
  const child = spawnChild("dockerd", args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let terminal = null;
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (data) => { output = (output + data).slice(-CAPTURE_BYTES); });
  const done = new Promise((resolve) => {
    const finish = (value) => {
      if (terminal) return;
      terminal = value;
      resolve(value);
    };
    child.once("error", (error) => finish(fail(error.code ?? error.message, output)));
    child.once("close", (code, signal) => finish(result(code, output, signal ? `stopped by ${signal}` : null)));
  });
  const signal = (name) => { if (!terminal && child.pid > 1 && child.exitCode === null && child.signalCode === null) child.kill(name); };
  const forwarded = () => signal("SIGTERM");
  process.on("SIGTERM", forwarded);
  process.on("SIGINT", forwarded);
  return {
    status: () => terminal,
    output: () => output,
    async stop() {
      try {
        signal("SIGTERM");
        if (!await Promise.race([done, pause(2500, null, { ref: false })])) signal("SIGKILL");
        return Boolean(await Promise.race([done, pause(1500, null, { ref: false })]));
      } finally {
        process.off("SIGTERM", forwarded);
        process.off("SIGINT", forwarded);
      }
    },
  };
}

/**
 * The probe's dockerd for `driver`: the lane's own arguments from cloud-docker-daemon.mjs, plus a private socket, exec
 * root and pid file so it never meets another daemon, and for the default driver a private data root, because the
 * default data root may belong to a daemon already running. The vfs data root is the one the lane's vfs start uses.
 */
export function probeDaemonArgs(driver, dir, recipe) {
  return ["--host", `unix://${path.join(dir, "docker.sock")}`, "--exec-root", path.join(dir, "exec"), "--pidfile", path.join(dir, "daemon.pid"),
    ...(driver === "default" ? ["--data-root", path.join(dir, "data")] : []), ...dockerDaemonArgs(driver, recipe)];
}

async function dockerDriver(driver, dir, { command, start, socketExists, wait, now, recipe }) {
  mkdirSync(dir);
  const socket = path.join(dir, "docker.sock");
  const host = ["--host", `unix://${socket}`];
  const args = probeDaemonArgs(driver, dir, recipe);
  let daemon;
  try { daemon = start(args); }
  catch (error) { return { daemon: fail(error.code ?? error.message), helloWorld: fail("daemon did not start") }; }
  let readiness = fail("the private Docker socket never became ready");
  let started;
  let helloWorld;
  let stopped;
  try {
    const deadline = now() + READINESS_MS;
    while (!daemon.status() && now() < deadline) {
      if (socketExists(socket)) {
        readiness = await command("docker", [...host, "info"], 3);
        if (readiness.result === "YES" || readiness.reason === "ENOENT") break;
      }
      await wait(200);
    }
    const healthy = readiness.result === "YES" && !daemon.status();
    const ended = daemon.status();
    started = healthy ? result(0, daemon.output() + readiness.output)
      : { ...fail(ended?.reason ?? readiness.reason ?? "Docker daemon readiness timed out", daemon.output() + readiness.output),
        exitCode: ended?.exitCode ?? readiness.exitCode ?? null };
    helloWorld = healthy ? await command("docker", [...host, ...DOCKER_HELLO_WORLD], 75) : fail("daemon did not become ready");
    if (helloWorld.result === "NO" && RATE_LIMIT.test(helloWorld.output)) helloWorld = { ...helloWorld, reason: DOCKER_RATE_LIMIT };
  } finally {
    stopped = await daemon.stop();
  }
  return { daemon: started, helloWorld, cleanup: stopped ? "YES" : "NO" };
}

/**
 * Electron's arguments under Xvfb. Cloud lanes run as root, and Electron refuses to start as root without
 * `--no-sandbox` ("Running as root without --no-sandbox is not supported"), so the probe starts it the way Playwright's
 * Electron loader does on Linux: with `--no-sandbox` whenever the probe itself is root.
 */
export function electronProbeArgs(root = process.getuid?.() === 0) {
  return ["-a", "pnpm", `--package=electron@${ELECTRON_VERSION}`, "dlx", "electron", ...(root ? ["--no-sandbox"] : [])];
}

/** Observe fixed capability commands only. Absent capabilities are measured outcomes, with every command captured. */
export async function probeCloudCapabilities({ directory, defaultDirectory = path.join(directory, "overlay-default"), command: unbounded = run, start = startDockerProbe, socketExists = existsSync, wait = sleep,
  now = Date.now, root = process.getuid?.() === 0, recipe, stepGrace } = {}) {
  const command = boundedSteps(unbounded, stepGrace);
  const dependencies = { command, start, socketExists, wait, now, recipe };
  const compose = await command("docker", ["compose", "version"], 10);
  const defaultDriver = await dockerDriver("default", defaultDirectory, dependencies);
  if (defaultDriver.cleanup === "NO") {
    return { defaultDriver, compose, vfsDriver: { daemon: fail("previous owned daemon did not stop"), helloWorld: fail("vfs did not run") },
      electron: { version: fail("previous owned daemon did not stop"), window: fail("Electron did not run") } };
  }
  const vfsDriver = await dockerDriver("vfs", path.join(directory, "vfs"), dependencies);
  const electronArgs = electronProbeArgs(root);
  let version = await command("xvfb-run", [...electronArgs, "--version"], 120);
  if (version.result === "YES" && !version.output.includes(`v${ELECTRON_VERSION}`)) version = fail("Electron did not report its pinned version", version.output);
  let window = version.result === "YES"
    ? await command("xvfb-run", [...electronArgs, ELECTRON_SMOKE], 90)
    : fail("the pinned Electron version did not start under Xvfb");
  if (window.result === "YES" && !window.output.includes("Electron loaded about:blank on its virtual display")) {
    window = fail("Electron did not report loading about:blank", window.output);
  }
  return { defaultDriver, compose, vfsDriver, electron: { version, window } };
}

/**
 * Name why each failed private Docker daemon or hello-world run failed, in one line short enough to stay in the lane's
 * stdout tail ahead of the runtime report: its recorded reason, else the last line it printed.
 */
export function capabilityReasonLine({defaultDriver,vfsDriver}) {
  const outcomes={defaultDaemon:defaultDriver.daemon,defaultHello:defaultDriver.helloWorld,vfsDaemon:vfsDriver.daemon,vfsHello:vfsDriver.helloWorld};
  const reasons={};
  for (const [name,outcome] of Object.entries(outcomes)) {
    if (outcome?.result !== "NO" || (name.endsWith("Hello") && reasons[name.replace("Hello","Daemon")])) continue;
    const last=String(outcome.output ?? "").trim().split("\n").at(-1) ?? "";
    reasons[name]=String(outcome.reason || last || `exit ${outcome.exitCode}`).replace(/\s+/g," ").slice(-40);
  }
  return "CLOUD_CAPABILITY_REASONS "+JSON.stringify(reasons);
}

const FAILURE_LINES = 4;
const FAILURE_LINE_CHARS = 160;

/**
 * Each failed capability command's last lines of output, secrets redacted, on one line ahead of the runtime report.
 * The outcome reporter copies it after its machine record (cloud-outcome-writer.mjs) and validate adds it, redacted
 * again, to the lane result, so the result shows why a check failed. The probe's full streams stay private; this line
 * carries only the tail of each failing command.
 */
export function capabilityFailureLine({ defaultDriver, vfsDriver, compose, electron }, laneTools = {}, host = null) {
  const outcomes = { ...hostCapabilityFailures(host), ...laneTools, compose, defaultDaemon: defaultDriver?.daemon,
    defaultHello: defaultDriver?.helloWorld, vfsDaemon: vfsDriver?.daemon, vfsHello: vfsDriver?.helloWorld,
    electronVersion: electron?.version, electronWindow: electron?.window };
  const failures = {};
  for (const [name, outcome] of Object.entries(outcomes)) {
    if (!outcome || outcome.result === "YES") continue;
    const lines = redactSecrets(outcome.output).split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-FAILURE_LINES)
      .map((line) => line.length > FAILURE_LINE_CHARS ? "…" + line.slice(-FAILURE_LINE_CHARS) : line);
    failures[name] = { exitCode: outcome.exitCode ?? null, ...(outcome.reason ? { reason: redactSecrets(outcome.reason).slice(0, FAILURE_LINE_CHARS) } : {}), tail: lines };
  }
  return boundedFailureLine(failures, FAILURES_LINE_BYTES);
}

/** Pair each failed runtime flag with the measured step that stopped it. A missing resident daemon is expected. */
function hostCapabilityFailures(host) {
  if (!host) return {};
  const { checks, details } = host;
  const steps = { ...details,
    controlNamespace: details.controlNamespace?.exitCode === 0 ? details.nonRoot : details.controlNamespace,
    chromium: details.chromiumLaunch ?? details.chromiumFetch ?? details.chromiumInstall,
    chromium1254: details.chromiumInstall,
  };
  const secrets = diagnosticSecrets();
  return Object.fromEntries(Object.entries(checks).flatMap(([name, passed]) => {
    const step = steps[name];
    if (passed || !step) return [];
    const output = boundedDiagnostic([step.stderrTail, step.diagnosis].filter(Boolean).join("\n"), secrets);
    return [[name, { result: "NO", exitCode: step.exitCode, reason: step.step, output }]];
  }));
}

/**
 * Remove the probe's private daemon state after its report is out. A failed removal is reported on its own line and
 * never replaces the measured report or the lane's exit status: the files sit under .git in a throwaway checkout.
 */
export function removeProbeState(root, { remove = rmSync, write = (line) => process.stdout.write(line) } = {}) {
  try {
    remove(root, { recursive: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch (error) {
    write(`CLOUD_CAPABILITY_CLEANUP ${JSON.stringify({ removed: false, path: root, error: String(error?.code ?? error?.message ?? error) })}\n`);
    return false;
  }
}

/**
 * Whether a lane can start Docker the way its lane command does (cloud-validation-e2e.mjs `dockerStartCommand`): a
 * running daemon, or a plain root dockerd that answers and runs hello-world with the default storage driver or, when
 * that fails, with vfs. The lane start falls back to vfs in the same order, so a vfs bootstrap admits the lane.
 */
export function dockerBootstrapMeasured({ compose, defaultDriver, vfsDriver }, docker) {
  const runs = (driver) => driver?.daemon?.result === "YES" && driver?.helloWorld?.result === "YES";
  return compose.result === "YES" && (docker.result === "YES" || runs(defaultDriver) || runs(vfsDriver));
}

/** Emit the measured outcomes separately from private command logs so a clipped tool preview preserves each verdict. */
export function capabilityStatusLine({defaultDriver,vfsDriver,compose,electron}) {
  return "CLOUD_CAPABILITY_STATUS "+JSON.stringify({defaultDaemon:defaultDriver.daemon.result,defaultHello:defaultDriver.helloWorld.result,
    vfsDaemon:vfsDriver.daemon.result,vfsHello:vfsDriver.helloWorld.result,compose:compose.result,
    electronVersion:electron.version.result,electronWindow:electron.window.result});
}

if (isEntryPoint(import.meta.url)) {
  if (process.argv.length !== 2 || process.platform !== "linux" || process.env.CLAUDE_CODE_REMOTE !== "true") {
    process.stderr.write("CLOUD_CAPABILITY_UNAVAILABLE: use the fixed cloud-capabilities lane on Claude cloud Linux with no arguments\n");
    process.exitCode = 78;
  } else {
    const root = mkdtempSync(path.join(process.cwd(), ".git", "vibe-cloud-capabilities-"));
    // The default driver's private data root sits on the default data root's filesystem: overlay cannot stack on the
    // checkout's own overlay mount, which a plain dockerd never uses.
    const defaultRoot = mkdtempSync(path.join(DEFAULT_DATA_PARENT, "vibe-docker-probe-"));
    try {
      const outcome = await probeCloudCapabilities({ directory: root, defaultDirectory: path.join(defaultRoot, "overlay-default") });
      process.stdout.write(`CLOUD_CAPABILITIES ${JSON.stringify(outcome)}\n`);
      if ([outcome.defaultDriver, outcome.vfsDriver].some(({ cleanup }) => cleanup === "NO")) {
        process.stdout.write(capabilityStatusLine(outcome)+"\n");
        process.stdout.write(capabilityFailureLine(outcome)+"\n");
        process.exitCode = 78;
      }
      else {
        const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
        const host = probeCloudHostRuntime(root);
        const docker = await boundedSteps(run)("docker", ["info", "--format", "{{.ServerVersion}}"], 10);
        const laneToolFailures = {};
        const dockerReady = dockerBootstrapMeasured(outcome, docker);
        const checks = { ...host.checks, ...await measureLaneTools(boundedSteps(run), laneToolFailures, { actorNodeMajor: host.nodeMajor }), docker: dockerReady,
          dockerBootstrap: dockerReady,
          display: outcome.electron.version.result === "YES" && outcome.electron.window.result === "YES" };
        process.stdout.write(`CLOUD_HOST_DETAILS ${JSON.stringify(host.details)}\n`);
        process.stdout.write(capabilityStatusLine(outcome)+"\n");
        process.stdout.write(capabilityReasonLine(outcome)+"\n");
        process.stdout.write(capabilityFailureLine(outcome, laneToolFailures, host)+"\n");
        const e2eIdentity = measureE2eIdentity(e2eRecipe);
        process.stdout.write(`CLOUD_HOST_RUNTIME ${JSON.stringify({ commit, checks, nodeMajor: host.nodeMajor, ...(e2eIdentity ? { e2eIdentity } : {}) })}\n`);
      }
    } catch (error) {
      // The lane keeps only stdout tails, so a crash is named there as well as on stderr.
      process.stdout.write(`CLOUD_CAPABILITY_ERROR ${JSON.stringify(String(error?.stack ?? error).slice(0, 1500))}\n`);
      throw error;
    } finally {
      // Preserve files for a daemon whose stop could not be confirmed.
      if (process.exitCode !== 78) { removeProbeState(root); removeProbeState(defaultRoot); }
    }
    // A stalled step's child may still hold the event loop open; the report is written, so end the run.
    setTimeout(() => process.exit(), 5_000).unref();
  }
}
