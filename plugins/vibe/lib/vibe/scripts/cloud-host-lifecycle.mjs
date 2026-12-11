import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const INTERRUPTED_LANE = "the managed lane was killed or interrupted before it completed";
export const UNSTARTED_LANE = "the managed runner stopped before this lane started";
export const HOST_BATCH_MS = 25 * 60_000;
export const HOST_LANE_PROGRESS = "CLOUD_HOST_LANE_FINISHED";

/** Pack known short lanes within the estimate budget. Unknown or long lanes get their own Bash calls. */
export function hostLaneBatches(lanes, seconds = {}) {
  const batches = [];
  let remaining = 0;
  for (const [index, lane] of lanes.entries()) {
    if (lane.prerequisite) continue;
    const measured = seconds[lane.name];
    const estimate = Number.isFinite(measured) && measured >= 0 ? measured : Infinity;
    const last = batches.at(-1);
    // Keep enough room for variation and both checkpoint lines in the condensed provider log.
    if (last?.length === 1 && estimate <= remaining) {
      last.push(index);
      remaining -= estimate;
    } else {
      batches.push([index]);
      remaining = 20 * 60 - estimate;
    }
  }
  return batches;
}

/** Publish only the elapsed time and outcome of each committed lane, bound to this request and lane index. */
export function hostLaneProgress(key, index, { exitCode, seconds }) {
  return `${HOST_LANE_PROGRESS} ${key} ${index} ${exitCode ?? "unrun"} ${seconds}`;
}

/** Discard clipped, conflicting and foreign records. Checkpoints are never proof of validation success. */
export function readHostLaneProgress(log, key, lanes) {
  const records = new Map();
  for (const [, digest, position, code, elapsed] of String(log ?? "").matchAll(
    /\bCLOUD_HOST_LANE_FINISHED ([a-f0-9]{64}) (\d{1,4}) (unrun|\d{1,3}) (\d{1,5})(?=\s|$)/g
  )) {
    const index = Number(position), lane = lanes[index];
    if (digest !== key || !lane) continue;
    const exitCode = code === "unrun" ? null : Number(code), seconds = Number(elapsed);
    const prior = records.get(index);
    if (!records.has(index)) records.set(index, { name: lane.name, exitCode, seconds });
    else if (prior?.exitCode !== exitCode || prior?.seconds !== seconds) records.set(index, null);
  }
  return [...records.entries()].sort(([a], [b]) => a - b).flatMap(([, row]) => row ? [row] : []);
}

/** Detect a terminated child even when a shell or package runner returns the signal as its exit status. */
export function containerLaneResult(result) {
  if (!result.signal && ![129, 130, 137, 143].includes(result.exitCode)) return result;
  return { ...result, exitCode: null, notRun: INTERRUPTED_LANE, diagnosis: INTERRUPTED_LANE };
}

const startFile = (runner, phase) => `${runner}.${phase}.started`;

/** A claimed phase can only be observed or reported, including after the process that claimed it has died. */
export function claimManagedPhase(runner, phase, pid = process.pid) {
  try { writeFileSync(startFile(runner, phase), JSON.stringify({ pid }), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`managed ${phase} already started. Never kill or restart a started lane. Wait for the runner or use report-interrupted after it stops.`);
  }
}

function running(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== "ESRCH") throw error; return false; }
}

/** Recovery may only summarize a stopped run whose normal result was never written. */
export function claimInterruptedReport(runner, isRunning = running, phases = ["lanes"]) {
  const started = phases.filter((phase) => existsSync(startFile(runner, phase)));
  const unsettled = started.filter((phase) => !existsSync(`${runner}.${phase}.exit`));
  if (!started.length) throw new Error("the managed lanes runner never started");
  for (const phase of unsettled) {
    const { pid } = JSON.parse(readFileSync(startFile(runner, phase), "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 1 || isRunning(pid)) throw new Error("the managed lanes runner may still be running; wait for its result");
  }
  if (existsSync(`${runner}.exit`)) throw new Error("the managed runner already wrote its exit file; read its existing output");
  claimManagedPhase(runner, phases[0] === "lanes" ? "report-interrupted" : "report");
}

function laneFile(directory, lane, suffix) {
  if (!/^[a-z0-9][a-z0-9:_-]*$/.test(lane)) throw new Error("invalid managed lane name");
  return path.join(directory, `lane-${lane}.${suffix}`);
}

export function recordManagedLaneStart(directory, lane) {
  writeFileSync(laneFile(directory, lane, "started"), "", { flag: "wx", mode: 0o600 });
}

export function recordManagedLaneEnd(directory, result) {
  const file = laneFile(directory, result.name, "json");
  writeFileSync(file + ".pending", JSON.stringify(result), { flag: "wx", mode: 0o600 });
  renameSync(file + ".pending", file);
}

/** Keep already completed lanes and derive not-run outcomes from the stopped runner's own records. */
export function interruptedManagedLanes(directory, lanes, setupResults) {
  const setup = new Map(setupResults.map((lane) => [lane.name, lane]));
  return lanes.map(({ name }) => {
    if (setup.has(name)) return setup.get(name);
    try { return JSON.parse(readFileSync(laneFile(directory, name, "json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const reason = existsSync(laneFile(directory, name, "started")) ? INTERRUPTED_LANE : UNSTARTED_LANE;
    return { name, exitCode: null, notRun: reason, stdoutTail: "", stderrTail: "", diagnosis: reason };
  });
}
