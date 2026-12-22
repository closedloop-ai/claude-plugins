export function readProcessStart(pid: number, options?: { env?: NodeJS.ProcessEnv }): string | null;
export function processStartStatus(pid: number, identity: string, options?: { startOf?: (pid: number) => string | null }): "live" | "dead" | "unknown";
