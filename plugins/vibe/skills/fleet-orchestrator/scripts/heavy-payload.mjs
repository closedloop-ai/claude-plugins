// The slot has already admitted this exact working directory. Every opaque payload
// runs with a private display, regardless of what its argv, cwd or wrapper means.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBoundedDetailed } from "../../vibe/scripts/run-bounded.mjs";
import { codexHasPositionalPrompt } from "../../../lib/fleet-orchestrator/scripts/codex-argv.mjs";
import { hasAdmittedHeavySlot } from "../../../lib/vibe/scripts/owned-state.mjs";
import { displaylessElectronLaunch } from "../../vibe/scripts/displayless-electron.mjs";

// The display wrapper can be terminated while the payload handles the same
// signal and finishes. Save the payload's exit from inside the harness.
const PAYLOAD = `status_file=$1
shift
trap ':' TERM INT HUP
if "$@"; then status=0; else status=$?; fi
printf '%s\\n' "$status" > "$status_file"
exit "$status"`;

try {
  const argv = process.argv.slice(2);
  if (!argv.length || !hasAdmittedHeavySlot(process.cwd())) throw new Error("opaque heavy payload requires verified heavy-slot admission");
  const directory = mkdtempSync(path.join(os.tmpdir(), "vibe-heavy-exit-"));
  try {
    const statusFile = path.join(directory, "status");
    const launch = displaylessElectronLaunch("bash", ["-c", PAYLOAD, "vibe-heavy", statusFile, ...argv]);
    const stdin = codexHasPositionalPrompt(argv) ? "ignore" : "inherit";
    const result = await runBoundedDetailed(launch.bin, launch.args, { env: launch.env,
      stdio: [stdin, "inherit", "inherit"], seconds: null, drainGroup: true, replaceEnv: true });
    const status = result.cancelled && result.code >= 128 && existsSync(statusFile) ? readFileSync(statusFile, "utf8") : "";
    const finished = /^(0|[1-9]\d{0,2})\n$/.test(status) ? Number(status) : null;
    process.exitCode = finished !== null && finished <= 255 ? finished : result.code;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
} catch (error) {
  process.stderr.write(`fleet: ${error.message}\n`);
  process.exitCode = 78;
}
