/** Every local-fix path in `record`, each with its ticket or null. */
export function localFixPaths(record: unknown): Map<string, string | null>;
/** Whether `file` is one of the `paths` recorded as local fixes, or sits under a folder recorded as one. */
export function isLocalFix(file: string, paths: readonly string[]): boolean;
