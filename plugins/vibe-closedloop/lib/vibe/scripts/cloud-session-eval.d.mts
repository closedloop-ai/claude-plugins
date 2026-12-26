/** A user's own model credentials, which refuse the eval. */
export const USER_MODEL_KEYS: readonly string[];
/** The pinned eval command of one runtime. */
export function evalHalfCommand(runtime: "claude" | "codex", commit: string, artifact: string, cases: readonly string[]): string;
