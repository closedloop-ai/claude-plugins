/** The config of the fleet program this command belongs to (FLEET_HOME, else the chat's bound program, else the one whose board registers `worktree`), or `{}`. */
export function fleetConfig(env?: NodeJS.ProcessEnv, fleetDir?: string, worktree?: string | null): Record<string, string>;
/** Heavy work is barred here when the fleet config says so; the environment decides only when the config is silent. */
export function heavyWorkBarred(env?: NodeJS.ProcessEnv, worktree?: string | null, config?: Record<string, string>): boolean;
