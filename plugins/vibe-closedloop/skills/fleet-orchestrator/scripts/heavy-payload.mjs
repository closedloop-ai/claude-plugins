// The slot has already admitted this exact working directory. Every opaque payload
// runs with a private display, regardless of what its argv, cwd or wrapper means.
import { runBoundedDetailed } from "../../vibe/scripts/run-bounded.mjs";
import { codexHasPositionalPrompt } from "../../../lib/fleet-orchestrator/scripts/codex-argv.mjs";
import { hasAdmittedHeavySlot } from "../../../lib/vibe/scripts/owned-state.mjs";
import { displaylessElectronLaunch } from "../../vibe/scripts/displayless-electron.mjs";

try {
  const argv = process.argv.slice(2);
  if (!argv.length || !hasAdmittedHeavySlot(process.cwd())) throw new Error("opaque heavy payload requires verified heavy-slot admission");
  const launch = displaylessElectronLaunch(argv[0], argv.slice(1));
  const stdin = codexHasPositionalPrompt(argv) ? "ignore" : "inherit";
  const result = await runBoundedDetailed(launch.bin, launch.args, { env: launch.env, stdio: [stdin, "inherit", "inherit"], seconds: null, drainGroup: true, replaceEnv: true });
  process.exitCode = result.code;
} catch (error) {
  process.stderr.write(`fleet: ${error.message}\n`);
  process.exitCode = 78;
}
