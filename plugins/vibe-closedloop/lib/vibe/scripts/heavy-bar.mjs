// Whether this host may run heavy work, read the same way by every caller that routes it elsewhere: frozen rendering
// (frozen-render.mjs frozenHeavySlots) and main-sync's remote receipt (main-sync.ts recordRemoteMainSync).
import { fleetHeavyPolicy } from "../../codex-fleet-monitor/scripts/work-dir.mjs";

/** The config of the fleet program this command belongs to (FLEET_HOME, else the chat's bound program, else the one whose board registers `worktree`), or `{}`. */
export function fleetConfig(env = process.env, fleetDir = env.FLEET_HOME, worktree = null) {
  return fleetHeavyPolicy(env, fleetDir, worktree).config;
}

/** Heavy work is barred here when the fleet config says so; the environment decides only when the config is silent. */
export function heavyWorkBarred(env = process.env, worktree = null, config = fleetConfig(env, undefined, worktree)) {
  return (config.LOCAL_HEAVY_BARRED ?? env.LOCAL_HEAVY_BARRED) === "1";
}
