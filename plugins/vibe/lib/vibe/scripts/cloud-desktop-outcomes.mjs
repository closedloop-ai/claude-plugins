import { closeSync, constants, copyFileSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { installMutationTool } from "./cloud-mutation-install.mjs";
import { stagePlaywrightReporter } from "./cloud-playwright-reporter.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { hostLaneProgress, INTERRUPTED_LANE, UNSTARTED_LANE } from "./cloud-host-lifecycle.mjs";

export const DESKTOP_STOP = "CLOUD_DESKTOP_STOP";
// The provider moves a tool call to the background at 600 s. Reserve time to
// kill the child group, retain streams, and push and verify the result ref.
export const DESKTOP_WORK_MS = 510_000;
// Observed on the pinned cloud route: 600 seconds foreground and another
// 1,800 seconds after auto-backgrounding. Keep 90 seconds for cleanup/publication.
const DESKTOP_CALL_SECONDS = 600 + 1800 - 90;
/** The longest one Desktop lane can run, setup included. */
export const DESKTOP_LANE_MINUTES = DESKTOP_CALL_SECONDS / 60;
const MUTATION_DEFAULT_SECONDS = 600;
export const INSTALL_STEP = "CLOUD_E2E_STEP Install isolated Desktop dependencies";

/** A Desktop lane's seconds from its request's expected minutes: never less than the default, never more than one call. */
export function desktopLaneSeconds(expectedMinutes) {
  const expected = Number.isFinite(expectedMinutes) ? Math.ceil(expectedMinutes * 60) : 0;
  return Math.min(DESKTOP_CALL_SECONDS, Math.max(DESKTOP_WORK_MS / 1000, expected));
}

/** Budget each execution separately and keep cold preparation in the first call. */
export function desktopMutationBudget(expectedMinutes, timeoutSeconds = MUTATION_DEFAULT_SECONDS) {
  const total = Math.ceil(expectedMinutes * 60);
  const available = 2 * DESKTOP_CALL_SECONDS;
  if (!Number.isFinite(expectedMinutes) || !Number.isSafeInteger(total) || total < 1 ||
      !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1) {
    throw new Error("Desktop mutation requires a positive expectedMinutes and a positive case timeoutSeconds");
  }
  const setup = total - 2 * timeoutSeconds;
  if (setup < 1) {
    throw new Error(`Desktop mutation declares ${total} seconds but two case invocations need ${2 * timeoutSeconds} seconds before setup`);
  }
  const split = [setup + timeoutSeconds, timeoutSeconds];
  if (total > available || split.some(seconds => seconds > DESKTOP_CALL_SECONDS)) {
    throw new Error(`Desktop mutation declares ${total} seconds; the cloud route allows ${available} seconds total and ${DESKTOP_CALL_SECONDS} seconds per call (needs ${split.join(" and ")} seconds)`);
  }
  return total > DESKTOP_CALL_SECONDS ? split : [total];
}

function lastStep(file) {
  const end = statSync(file).size;
  const bytes = Buffer.alloc(Math.min(end, 128 * 1024));
  const fd = openSync(file, "r");
  try { readSync(fd, bytes, 0, bytes.length, end - bytes.length); }
  finally { closeSync(fd); }
  return [...bytes.toString("utf8").matchAll(/^CLOUD_E2E_STEP ([^\r\n]{1,150})$/gm)].at(-1)?.[1];
}

/** The preparation failure a mutation lane named; a failed install has its last output on the same line. */
function preparationFailure(text) {
  const failure = /^CLOUD_(?:DESKTOP_PREPARATION|PROOF_BASE_UNAVAILABLE): [^\r\n]+$/m.exec(text);
  if (!failure) return null;
  const started = text.lastIndexOf(INSTALL_STEP + "\n", failure.index);
  if (started < 0 || !failure[0].includes(": pnpm install ")) return failure[0];
  // The published diagnosis keeps 320 bytes. The lane's whole stream is published beside it.
  const output = redactSecrets(stripVTControlCharacters(text.slice(started + INSTALL_STEP.length, failure.index))
    .replaceAll("CLOUD_HOST_LANE_TIMEOUT", "")).replace(/[^\x21-\x7e]+/g, " ").trim();
  return `${failure[0]}; last output: ${output.slice(-180) || "none"}`;
}

function copyPlaywrightReport(relative, target) {
  if (!relative) return;
  try {
    const file = path.resolve(relative);
    if (!file.startsWith(realpathSync(process.cwd()) + path.sep) || realpathSync(file) !== file) return;
    const info = lstatSync(file);
    if (info.isFile() && info.size <= 32 * 1024 * 1024) copyFileSync(file, target, constants.COPYFILE_EXCL);
  } catch { /* The test runner may have stopped before writing the optional report. */ }
}

/**
 * Run the already-resolved Desktop workflow and its prerequisites in the reporter's own process lifetime.
 * A shared deadline leaves time for Git publication before the provider ends its background task.
 * A proof split over two calls runs its setup lanes in the mutant call only; the restored call adds to the mutation
 * lane's own streams and record.
 */
export function runDesktopOutcomes(spec, plan, directory, {
  run = spawnSync, now = Date.now, emit = console.error, budgetMs = DESKTOP_WORK_MS, phase,
} = {}) {
  if (plan.length !== spec.names.length || plan.some((lane, index) =>
    typeof lane.command !== "string" || lane.name !== spec.names[index])) throw new Error("Desktop lanes differ from the outcome specification");
  const mutation = plan.find(lane => lane.desktopMutation);
  const budgets = mutation?.desktopMutationBudget;
  const valid = seconds => Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= DESKTOP_CALL_SECONDS;
  const laneSeconds = plan.flatMap(lane => lane.desktopSeconds === undefined ? [] : [lane.desktopSeconds]);
  if (!laneSeconds.every(valid)) throw new Error("Desktop plan has no valid execution budget");
  if (mutation && (!Array.isArray(budgets) || !budgets.every(valid) ||
      budgets.length !== (phase ? 2 : 1))) throw new Error("Desktop mutation plan has no valid execution budget");
  const deadline = now() + (mutation ? budgets[phase === "restored" ? 1 : 0] * 1000 : laneSeconds.length ? Math.max(...laneSeconds) * 1000 : budgetMs);
  let stopped, stop;
  for (const [index, lane] of plan.entries()) {
    const lanePhase = lane === mutation ? phase : undefined;
    if (phase === "restored" && !lanePhase) continue;
    const base = path.join(directory, String(index));
    const mode = lanePhase === "restored" ? "a" : "wx";
    const stdout = openSync(base + ".stdout", mode, 0o600);
    const stderr = openSync(base + ".stderr", mode, 0o600);
    const started = now();
    let result, setupError;
    try {
      const remaining = deadline - started;
      if (!stopped && remaining > 0 && lane.desktopMutationSetup && lanePhase !== "restored") {
        const setup = installMutationTool(lane.desktopMutationSetup, { cwd: process.cwd(), env: process.env }, (binary, argv, options) => {
          const result = run(binary, argv, { ...options, encoding: "utf8", timeout: Math.max(1, deadline - now()) });
          return { exitCode: result.status ?? 1, stderrTail: result.stderr, diagnosis: result.error?.code };
        });
        if (setup.exitCode !== 0) setupError = redactSecrets(setup.diagnosis).slice(0, 600);
      }
      if (!stopped && !setupError && deadline > now()) {
        let restore;
        try {
          restore = stagePlaywrightReporter(realpathSync(process.cwd()), lane.playwrightConfig);
          const command = lanePhase ? `${lane.command} ${lanePhase} '${directory.replaceAll("'", "'\"'\"'")}'` : lane.command;
          result = run("timeout", ["--kill-after=10s", `${(deadline - now()) / 1000}s`, "bash", "-c", command],
            { stdio: ["ignore", stdout, stderr] });
        } catch (error) {
          setupError = `Desktop runner setup failed: ${redactSecrets(error.message)}`;
        } finally { restore?.(); }
      }
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
    if (lane.desktopMutation && result?.status !== 0) {
      const detail = preparationFailure(readFileSync(base + ".stderr", "utf8"));
      if (detail) { setupError = detail; result = undefined; }
    }
    let diagnosis;
    if (result && (result.error || result.signal || [124, 137, 143].includes(result.status))) {
      const reason = result.error?.code ?? result.signal ?? (result.status === 124 ? "execution deadline" : `terminated (exit ${result.status})`);
      const step = lastStep(base + ".stderr") ?? lane.name;
      stopped = "the previous lane stopped";
      diagnosis = INTERRUPTED_LANE;
      stop = { lane: lane.name, step, reason };
      emit(`${DESKTOP_STOP} ${spec.key} ${JSON.stringify(stop)}`);
    } else if (!result) {
      diagnosis = setupError ?? UNSTARTED_LANE;
    } else if (lane.prerequisite && result.status !== 0) {
      stopped = `prerequisite ${lane.name} failed`;
    }
    const exitCode = diagnosis ? null : result.status;
    let seconds = Math.ceil((now() - started) / 1000);
    if (lanePhase === "mutant" && exitCode === 0) {
      writeFileSync(base + ".mutant-seconds", String(seconds), { mode: 0o600, flag: "wx" });
      return null;
    }
    if (lanePhase === "restored") seconds += Number(readFileSync(base + ".mutant-seconds", "utf8"));
    if (result && exitCode !== 0) copyPlaywrightReport(lane.playwrightReport, base + ".playwright-0.json");
    writeFileSync(base + ".json", JSON.stringify({ name: lane.name, exitCode, seconds,
      ...(diagnosis ? { diagnosis, notRun: stopped ?? diagnosis } : {}) }), { mode: 0o600, flag: "wx" });
    emit(hostLaneProgress(spec.key, index, { exitCode, seconds }));
  }
  return stop;
}

/** Recover only stop markers emitted for this request. */
export function desktopStop(log, key) {
  const prefix = `${DESKTOP_STOP} ${key} `;
  for (const line of String(log ?? "").split("\n").reverse()) {
    const at = line.indexOf(prefix);
    if (at < 0) continue;
    try {
      const stop = JSON.parse(line.slice(at + prefix.length));
      if (["lane", "step", "reason"].every(field => typeof stop[field] === "string" && stop[field].length <= 150)) return stop;
    } catch { /* An incomplete marker supplies no evidence. */ }
  }
  return null;
}
