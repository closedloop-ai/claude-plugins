/** How the headless Claude helpers that only talk to the routine service are started, and what they fall back to. */
import { isTransientNetworkError } from "../../../shared/transient-network.mjs";
import { redactedLine, remoteTriggerStream } from "./cloud-trigger-stream.mjs";
import { READ_MODEL, readLaunches } from "./isolated-launch.mjs";

const READ_ACTIONS = new Set(["list", "list_runs", "get_run_log"]);

/** What one process has learned about its reads. */
export function helperState(say = (line) => process.stderr.write(`${line}\n`)) {
  return { readModel: true, isolatedWorks: false, loadSettings: false, said: false, say };
}
export const processHelpers = helperState();

/**
 * The ways to start this call, cheapest first. A later one is used only as `nextLaunch` allows. Every action but the
 * three reads has one: the person's settings load, because their permission mode decides whether Claude Code approves
 * a create, update or run, and nobody can answer its question in a headless call.
 */
export function helperLaunches(action, { cwd, home, env, state }) {
  if (!READ_ACTIONS.has(action) || state.loadSettings) return [{ args: [], settings: true }];
  const { needs, launches } = readLaunches({ cwd, home, env, readModel: state.readModel });
  if (needs) {
    if (!state.said) state.say(`Cloud status reads load your Claude settings, because they set ${needs}.`);
    state.said = true;
    return launches;
  }
  return state.isolatedWorks ? launches.filter((launch) => !launch.settings) : launches;
}

/** Claude ended without a word, so nothing says that another launch would differ. */
const silent = (result) => !`${result.stdout ?? ""}${result.stderr ?? ""}`.trim();

/** True only when Claude itself ended with an error and its stream shows no RemoteTrigger call, so nothing was sent. */
function endedBeforeCall(result) {
  if (result.error || !Number.isInteger(result.status) || silent(result)) return false;
  let stream;
  try { stream = remoteTriggerStream(result.stdout ?? ""); } catch { return false; }
  // An option Claude refuses ends it before it prints any event.
  if (!stream.terminal && (result.stdout ?? "").trim()) return false;
  return (result.status !== 0 || stream.terminal?.is_error === true) && stream.executed.length === 0 && stream.unanswered === 0;
}

const isTransient = (error, result) => isTransientNetworkError(error) || isTransientNetworkError(result);

/**
 * The next launch after a failed one, or -1 to report the failure. A read is repeated on the person's own model when the
 * read model gave no usable answer, and a refusal ends its use in this process. It is repeated with settings only while
 * no read has worked without them, and only when nothing was sent. Every other action, a timeout and an answer from the
 * service are never repeated here.
 */
export function nextLaunch(state, launches, index, error, result, timeoutCode) {
  if (error?.code === timeoutCode || error?.code === "CLOUD_RESULT_TOO_LARGE" || Number.isInteger(error?.httpStatus)) return -1;
  if (launches[index].readModel) {
    if (endedBeforeCall(result) && !isTransient(error, result)) state.readModel = false;
    return silent(result) ? -1 : index + 1;
  }
  const settings = launches.findIndex((launch) => launch.settings);
  return settings > index && endedBeforeCall(result) ? settings : -1;
}

/** Remember what this successful call proved. `failed` holds the launches that failed before it, with their results. */
export function noteLaunch(state, launch, failed) {
  if (!launch.settings) state.isolatedWorks = true;
  else if (failed.length > 0 && !failed.some(({ error, result }) => isTransient(error, result))) {
    state.loadSettings = true;
    state.say("Cloud status reads load your Claude settings, because one failed without them.");
  }
  const [first] = failed;
  if (first?.launch.readModel && !state.readModel && !launch.settings) {
    state.say(`Cloud status reads use your default model, because ${READ_MODEL} was refused: ${redactedLine(first.error.message).slice(0, 200)}`);
  }
}
