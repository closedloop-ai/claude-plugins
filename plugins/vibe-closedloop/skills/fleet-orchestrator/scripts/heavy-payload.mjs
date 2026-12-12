import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { runBoundedDetailed } from "../../vibe/scripts/run-bounded.mjs";
import { codexHasPositionalPrompt } from "../../../lib/fleet-orchestrator/scripts/codex-argv.mjs";
import { hasAdmittedHeavySlot, writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { electronLaunchRisk, hasDisplaylessElectronHarness, hostPayloadLaunch, nativeElectronRefusal } from "../../vibe/scripts/displayless-electron.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

// The display wrapper can be terminated while the payload handles the same
// signal and finishes. Save the payload's exit from inside the harness.
const PAYLOAD = `status_file=$1
shift
trap ':' TERM INT HUP
if "$@"; then status=0; else status=$?; fi
printf '%s\\n' "$status" > "$status_file"
exit "$status"`;

/** Resolve the single-string shell form on the execution host. An exact executable name takes precedence. */
function payloadArgv(argv, cwd) {
  if (argv.length !== 1) return argv;
  const executable = spawnSync("/bin/sh", ["-c", 'command -v "$1"', "vibe-heavy", argv[0]], { cwd, stdio: "ignore" });
  return executable.status === 0 ? argv : ["bash", "-c", argv[0]];
}

/** `--preflight --cwd <dir> <argv...>`: exit 78 before any slot is taken when this host would refuse the payload. */
function preflight([flag, directory, ...argv]) {
  if (flag !== "--cwd" || !directory || !argv.length) throw new Error("heavy payload preflight needs --cwd <dir> <command...>");
  const risk = hasDisplaylessElectronHarness() ? null : electronLaunchRisk(payloadArgv(argv, directory), directory);
  // Machine-usability safety: native Electron windows would take over the operator's screen.
  if (risk) throw new Error(nativeElectronRefusal(risk));
}

async function run(argv) {
  if (!argv.length) throw new Error("heavy payload needs a command to run");
  // Operator ruling (2026-12-11): vibe never blocks work; it warns, records and continues.
  if (!hasAdmittedHeavySlot(process.cwd())) policyAdvisory({ code: "HEAVY_SLOT_UNADMITTED",
    found: "this heavy payload runs without a verified heavy-slot admission", suggest: "start it through fleet.sh <orchDir> <local|remote> slot heavy" });
  const directory = mkdtempSync(path.join(os.tmpdir(), "vibe-heavy-exit-"));
  const startedAt = new Date().toISOString();
  const runDirectory = process.env.FLEET_SLOT_RUN_DIR;
  recordPayload(runDirectory, { startedAt });
  try {
    const statusFile = path.join(directory, "status");
    const launch = hostPayloadLaunch("bash", ["-c", PAYLOAD, "vibe-heavy", statusFile, ...argv], { words: argv });
    delete launch.env.FLEET_SLOT_RUN_DIR;
    const stdin = codexHasPositionalPrompt(argv) ? "ignore" : "inherit";
    const result = await runBoundedDetailed(launch.bin, launch.args, { env: launch.env,
      stdio: [stdin, "inherit", "inherit"], seconds: null, drainGroup: true, replaceEnv: true });
    const status = result.cancelled && result.code >= 128 && existsSync(statusFile) ? readFileSync(statusFile, "utf8") : "";
    const finished = /^(0|[1-9]\d{0,2})\n$/.test(status) ? Number(status) : null;
    process.exitCode = finished !== null && finished <= 255 ? finished : result.code;
  } finally {
    rmSync(directory, { recursive: true, force: true });
    recordPayload(runDirectory, { startedAt, endedAt: new Date().toISOString(), exitCode: process.exitCode ?? null });
  }
}

/** A detached slot run's payload start and end, apart from the time its slot was granted (slot-run.mjs status reads it). */
function recordPayload(runDirectory, payload) {
  if (!runDirectory) return;
  try { writeAtomic(path.join(runDirectory, "payload.json"), payload, { createParent: false }); }
  catch (error) { process.stderr.write(`fleet: payload timing not recorded (${error?.code ?? "write failed"})\n`); }
}

try {
  const argv = process.argv.slice(2);
  if (argv[0] === "--preflight") preflight(argv.slice(1));
  else await run(payloadArgv(argv, process.cwd()));
} catch (error) {
  process.stderr.write(`fleet: ${error.message}\n`);
  process.exitCode = 78;
}
