import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { processIdentityStatus, readProcessIdentity } from "../../../shared/process-identity.mjs";
import { regularJson, writeAtomic } from "../../vibe/scripts/owned-state.mjs";

const OWNER = "owner.json";
const TERMINAL = "terminal.json";

function reviewDirectory(orchDir, directory) {
  const root = realpathSync(resolveWorkDir(orchDir).dir);
  const resolved = realpathSync(directory);
  if (resolved !== path.resolve(directory) || path.dirname(resolved) !== root || !path.basename(resolved).startsWith("codex-review-")) {
    throw new Error("Review directory must be owned by this fleet program");
  }
  return resolved;
}

function terminal(directory, outcome) {
  const file = path.join(directory, TERMINAL);
  if (!existsSync(file)) {
    try { writeAtomic(file, { ...outcome, endedAt: new Date().toISOString() }, { exclusive: true }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  return regularJson(file);
}

/** Launch the same review in a separate process group whose output and lifetime belong to its review directory. */
export async function launchDetachedReview(input, entry) {
  const orchDir = realpathSync(resolveWorkDir(input.orchDir).dir);
  const directory = mkdtempSync(path.join(orchDir, "codex-review-"));
  writeAtomic(path.join(directory, "request.json"), { ...input, orchDir }, { exclusive: true });
  const log = openSync(path.join(directory, "review.log"), "wx", 0o600);
  try {
    const child = spawn(process.execPath, [entry, "run-owned", directory], { detached: true, stdio: ["ignore", log, log] });
    await once(child, "spawn");
    const identity = readProcessIdentity(child.pid);
    const owner = { pid: child.pid, identity, startedAt: new Date().toISOString() };
    writeAtomic(path.join(directory, OWNER), owner, { exclusive: true });
    child.unref();
    return { directory, ...owner, status: "started" };
  } catch (error) {
    terminal(directory, { status: "failed", reason: `Could not launch detached review: ${error.message}` });
    throw error;
  } finally { closeSync(log); }
}

/** Run one child from its private launch request and settle its status even when ordinary review setup fails. */
export async function runDetachedReview(directory, run) {
  const input = regularJson(path.join(directory, "request.json"));
  directory = reviewDirectory(input.orchDir, directory);
  const claim = openSync(path.join(directory, "claimed"), "wx", 0o600);
  closeSync(claim);
  try {
    return terminal(directory, { status: "completed", result: await run(input, directory) });
  } catch (error) {
    terminal(directory, { status: "failed", reason: String(error.message ?? error).slice(0, 2000) });
    throw error;
  }
}

/** Check the recorded owner, settling a missing terminal record when the original process is gone. */
export function detachedReviewStatus(orchDir, directory) {
  directory = reviewDirectory(orchDir, directory);
  const file = path.join(directory, TERMINAL);
  if (existsSync(file)) return regularJson(file);
  const owner = regularJson(path.join(directory, OWNER));
  const status = processIdentityStatus(owner.pid, owner.identity);
  if (status === "dead") return terminal(directory, { status: "failed", reason: "The detached review process exited before writing a terminal result." });
  return { directory, ...owner, status: status === "live" ? "running" : "unknown" };
}
