declare module "*/secret-redaction.mjs" {
  /** Mask credentials and credential-shaped values in log text. */
  export function redactSecrets(text: string): string;
}

declare module "*/run-bounded.mjs" {
  /** Whether any member of this process group still runs; exited, unreaped members do not count. */
  export function groupRunning(pid: number): boolean;
}

declare module "*/fleet-orchestrator/scripts/helpers.mjs" {
  /** Take an identity-checked lock; a lock whose owner has ended is reclaimed. Returns its release. */
  export function acquireLedgerLock(dir: string, options?: { file?: string; waitMs?: number }): Promise<() => void>;
}
