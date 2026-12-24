/**
 * The shared way to start a headless Claude helper that only fetches a mechanical answer: none of the person's settings
 * and a small model. Every launch that repeats or only reads uses it, so a waiting loop stays cheap.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * No user, project or local settings, so none of their plugins, hooks, instructions or allow rules, and no configured
 * connector. The stored sign-in and managed settings still apply.
 */
export const ISOLATED_ARGS = Object.freeze(["--strict-mcp-config", "--setting-sources", ""]);
/** The model alias of the calls that only read: their answer is taken from the tool result, never from the model's words. */
export const READ_MODEL = "haiku";

// Settings that decide how Claude connects or signs in. A helper started without them could fail or use another account.
const CONNECTION_SETTING = /^(?:apiKeyHelper|proxyAuthHelper|modelOverrides|forceLogin\w+|(?:aws|gcp)[A-Z]\w*)$/;
const CONNECTION_ENV = /^(?:ANTHROPIC|AWS|AZURE|GOOGLE|CLOUD_ML|VERTEX|NODE|SSL)_|^CLAUDE_CONFIG_DIR$|^CLAUDE_CODE_(?:API|CERT|CLIENT|OAUTH|PROXY|SKIP|USE)_|_PROXY$/i;
const EFFORT = /^(?:low|medium|high|xhigh|max)$/;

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
 * The ways to start a mechanical read, cheapest first: isolated on the small model, isolated on the person's own model,
 * and last with their settings. `needs` names a setting the helper needs to connect; then only the last one is given.
 */
export function readLaunches({ cwd, home, env, readModel = true }) {
  const withSettings = { args: [], settings: true };
  const { needs, model, effort } = personSettings({ cwd, home, env });
  if (needs) return { needs, launches: [withSettings] };
  const own = [...(model && !env.ANTHROPIC_MODEL ? ["--model", model] : []), ...(effort && !env.CLAUDE_CODE_EFFORT_LEVEL ? ["--effort", effort] : [])];
  return { launches: [
    ...(readModel ? [{ args: [...ISOLATED_ARGS, "--model", READ_MODEL], readModel: true }] : []),
    { args: [...ISOLATED_ARGS, ...own] },
    withSettings,
  ] };
}
