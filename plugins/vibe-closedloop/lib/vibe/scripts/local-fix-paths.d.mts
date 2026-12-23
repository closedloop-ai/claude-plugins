/** Every local-fix path in `record`, each with its ticket or null. */
export function localFixPaths(record: unknown): Map<string, string | null>;
/** Whether `file` is one of `localFixes`, or sits under a folder recorded as one. */
export function isLocalFix(file: string, localFixes: ReadonlyMap<string, string | null>): boolean;
