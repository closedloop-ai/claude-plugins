/** A recorded rulings lookup: what was searched for which launch, and the rulings it found. */
export interface RulingsReceipt {
  version: 1; action: string; target: string; query: string; createdAt: string; path: string;
  rulings: { source: string; line: number; text: string }[];
}
/** Consults current ruling sources and records the launch, or refuses it. Returns null outside a fleet program. */
export function requireLaunchRulings(options: { orchDir: string; action: "worker" | "retry" | "review"; names: (string | undefined)[]; launch?: string; cwd?: string }): RulingsReceipt | null;
/** The program dir the current harness chat is bound to, or null outside a fleet program. */
export function boundProgramDir(env?: NodeJS.ProcessEnv): string | null;
