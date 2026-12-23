// The session record's `localFixes`: local workarounds for bugs in the target repository that no commit takes. This is
// the one reader of their shape. An entry is `{ ticket, paths }`, or in an old record the path itself as a string.
// Each path maps to its fix's ticket (null when it names none); the first fix naming a path wins. A record without
// `localFixes`, or entries of the wrong shape, add nothing.

/** Every local-fix path in `record`, each with its ticket or null. */
export function localFixPaths(record) {
  const tickets = new Map();
  const fixes = Array.isArray(record?.localFixes) ? record.localFixes : [];
  for (const fix of fixes) {
    const paths = typeof fix === "string" ? [fix] : fix?.paths;
    for (const filePath of Array.isArray(paths) ? paths : []) {
      if (typeof filePath === "string" && !tickets.has(filePath)) {
        tickets.set(filePath, typeof fix.ticket === "string" ? fix.ticket : null);
      }
    }
  }
  return tickets;
}

/** Whether `file` is one of `localFixes` (localFixPaths), or sits under a folder recorded as one. */
export function isLocalFix(file, localFixes) {
  return [...localFixes.keys()].some((fix) => file === fix || file.startsWith(`${fix}/`));
}
