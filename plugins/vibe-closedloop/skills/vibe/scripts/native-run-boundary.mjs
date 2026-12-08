// This process starts after the displayless harness and any shell startup.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { regularJson } from "../../../lib/vibe/scripts/owned-state.mjs";

/** Environment controls that can narrow the suite without changing the planned command. */
export const E2E_SELECTION_KEYS = Object.freeze([
  "E2E_CHANGED_SPECS", "E2E_SMOKE_TAG", "E2E_SHARD",
  "DESKTOP_E2E_CHANGED_SPECS", "DESKTOP_E2E_SMOKE_TAG", "DESKTOP_E2E_SHARD",
  "DESKTOP_E2E_SPECS", "DESKTOP_E2E_PROJECTS",
]);

/** Verify that the displayless launch reached the runner and captured every selector. */
export function readDesktopRunnerSelectors(file) {
  const message = "the Desktop runner did not leave a valid selector receipt";
  let selectors;
  try { selectors = regularJson(file); }
  catch (error) { throw new Error(message, { cause: error }); }
  if (!selectors || Object.keys(selectors).length !== E2E_SELECTION_KEYS.length ||
      E2E_SELECTION_KEYS.some(key => selectors[key] !== null && typeof selectors[key] !== "string")) {
    throw new Error(message);
  }
  return selectors;
}

if (isEntryPoint(import.meta.url)) {
  const [output, bin, ...args] = process.argv.slice(2);
  const env = { ...process.env };
  delete env.WAYLAND_DISPLAY;
  // The runner gets precisely the environment this receipt describes.
  const selectors = Object.fromEntries(E2E_SELECTION_KEYS.map(key => [key, env[key] ?? null]));
  writeFileSync(output, JSON.stringify(selectors), { flag: "wx", mode: 0o600 });
  const result = spawnSync(bin, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
