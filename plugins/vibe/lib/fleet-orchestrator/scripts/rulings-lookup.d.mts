/** A recorded rulings lookup: what was searched for which launch, and the rulings it found. */
export interface RulingsReceipt {
  version: 1; action: string; target: string; query: string; createdAt: string; path: string;
  rulings: { source: string; line: number; text: string }[];
}
/** Refuses (throws RULINGS_UNCHECKED or RULINGS_ROUND_LIMIT) a launch with no fresh matching receipt; null when the gate does not apply. */
export function requireRulingsReceipt(options: { orchDir: string; actions: string[]; names: (string | undefined)[]; now?: number; launch?: string }): RulingsReceipt | null;
/** The program dir the current harness chat is bound to, or null outside a fleet program. */
export function boundProgramDir(env?: NodeJS.ProcessEnv): string | null;
