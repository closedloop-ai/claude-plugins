import { execFileSync } from "node:child_process";
import { firstLine } from "../../../lib/vibe/scripts/captured-json.mjs";
import { isTransientNetworkError } from "../../../shared/transient-network.mjs";

const UPDATE_TIMEOUT_MS = 180_000;
const RETRY_PAUSES_MS = [1000, 2000];
const SAFE_WORD = /^[\w@%+=:,./-]+$/;

export function updateCommandText(argv) {
  return argv.map((word) => SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`).join(" ");
}

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run one updater step and return a copyable recovery command if it fails. */
export function pluginUpdateProblem(argv, { codex, run = execFileSync, pause = pauseSync } = {}) {
  const [command, ...args] = argv;
  const retryable = codex && args[0] === "plugin" && (args[1] === "add" || (args[1] === "marketplace" && args[2] === "upgrade"));
  for (let attempt = 0; ; attempt += 1) {
    try {
      run(command, args, { encoding: "utf8", timeout: UPDATE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      return null;
    } catch (error) {
      if (retryable && attempt < RETRY_PAUSES_MS.length && isTransientNetworkError(error)) {
        pause(RETRY_PAUSES_MS[attempt]);
        continue;
      }
      const detail = firstLine(error.stderr) || error.message;
      if (!codex) return `${argv.slice(0, 4).join(" ")} failed: ${detail}`;
      const retry = updateCommandText(argv);
      return `${retry} failed: ${detail}. To retry, run \`${retry}\`.`;
    }
  }
}
