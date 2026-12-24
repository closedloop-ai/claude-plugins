export function processGone(pid: number, timeoutMs?: number): Promise<boolean>;
export function unreapedGroup(): Promise<{ pid: number; release: () => boolean }>;
