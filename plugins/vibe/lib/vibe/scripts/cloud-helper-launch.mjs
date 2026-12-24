/** How the headless Claude helpers that only talk to the routine service are started, and what they fall back to. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isTransientNetworkError } from "../../../shared/transient-network.mjs";
import { redactedLine, remoteTriggerStream } from "./cloud-trigger-stream.mjs";

/**
 * No user, project or local settings, so none of their plugins, hooks, instructions or allow rules, and no configured
 * connector. The stored sign-in and managed settings still apply.
 */
export const ISOLATED_ARGS = Object.freeze(["--strict-mcp-config", "--setting-sources", ""]);
/** The model alias of the calls that only read: their answer is taken from the tool result, never from the model's words. */
export const READ_MODEL = "haiku";
const READ_ACTIONS = new Set(["list", "list_runs", "get_run_log"]);

// Settings that decide how Claude connects or signs in. A helper started without them could fail or use another account.
const CONNECTION_SETTING = /^(?:apiKeyHelper|proxyAuthHelper|modelOverrides|forceLogin\w+|(?:aws|gcp)[A-Z]\w*)$/;
const CONNECTION_ENV = /^(?:ANTHROPIC|AWS|AZURE|GOOGLE|CLOUD_ML|VERTEX|NODE|SSL)_|^CLAUDE_CONFIG_DIR$|^CLAUDE_CODE_(?:API|CERT|CLIENT|OAUTH|PROXY|SKIP|USE)_|_PROXY$/i;
const EFFORT = /^(?:low|medium|high|xhigh|max)$/;

/** What one process has learned about its reads. */
export function helperState(say = (line) => process.stderr.write(`${line}\n`)) {
  return { readModel: true, isolatedWorks: false, loadSettings: false, said: false, say };
}
export const processHelpers = helperState();

/** The setting that a helper needs to connect, by name only, plus the model and effort the person chose. */
function personSettings({ cwd, home, env }) {
  const chosen = {};
  const files = [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json"),
    ...["settings.json", "settings.local.json"].map((name) => path.join(cwd ?? process.cwd(), ".claude", name))];
  for (const file of files) {
    let settings;
    try { settings = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) continue;
      return { needs: `an unreadable ${path.basename(file)}` };
    }
    const key = Object.keys(settings ?? {}).find((name) => CONNECTION_SETTING.test(name));
    if (key) return { needs: key };
    const variable = Object.entries(settings?.env ?? {}).find(([name, value]) => CONNECTION_ENV.test(name) && env[name] !== String(value));
    if (variable) return { needs: `env.${variable[0]}` };
    if ([settings?.permissions?.deny ?? []].flat().some((rule) => /^RemoteTrigger\b/.test(rule))) return { needs: "permissions.deny" };
    if (typeof settings?.model === "string") chosen.model = settings.model;
    if (EFFORT.test(settings?.effortLevel)) chosen.effort = settings.effortLevel;
  }
  return chosen;
}

/**
 * The ways to start this call, cheapest first. A later one is used only as `nextLaunch` allows. Every action but the
 * three reads has one: the person's settings load, because their permission mode decides whether Claude Code approves
 * a create, update or run, and nobody can answer its question in a headless call.
 */
export function helperLaunches(action, { cwd, home, env, state }) {
  const withSettings = { args: [], settings: true };
  if (!READ_ACTIONS.has(action) || state.loadSettings) return [withSettings];
  const { needs, model, effort } = personSettings({ cwd, home, env });
  if (needs) {
    if (!state.said) state.say(`Cloud status reads load your Claude settings, because they set ${needs}.`);
    state.said = true;
    return [withSettings];
  }
  const own = [...(model && !env.ANTHROPIC_MODEL ? ["--model", model] : []), ...(effort && !env.CLAUDE_CODE_EFFORT_LEVEL ? ["--effort", effort] : [])];
  return [
    ...(state.readModel ? [{ args: [...ISOLATED_ARGS, "--model", READ_MODEL], readModel: true }] : []),
    { args: [...ISOLATED_ARGS, ...own] },
    ...(state.isolatedWorks ? [] : [withSettings]),
  ];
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
