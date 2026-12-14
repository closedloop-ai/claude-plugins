/** Locate the writers registered by known fleet programs. */
export function fleetWriterRegistrations(
  env?: NodeJS.ProcessEnv,
  options?: { onUnreadable?: (program: string) => void },
): Array<{
  program: string;
  name: string;
  writer: { worktree?: string; retiredAt?: string; where?: string; status?: string } | null;
}>;
