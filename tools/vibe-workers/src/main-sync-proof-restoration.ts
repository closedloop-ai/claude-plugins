import { closeSync, constants, lstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalRelativeSchema } from "./main-sync-contracts.js";
import { readRegularValidationInput } from "./main-sync-committed-source.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import type { CheckSelection } from "./main-sync-check-command.js";
import type { InputProducer } from "./main-sync-input-catalog.js";
import { selectedProducer } from "./main-sync-check-production.js";
import { MAX_REFERENCE_BYTES, canonicalReferences, type ReferenceOutput } from "./main-sync-reference-shape.js";

function readOutput(root: string, output: ReferenceOutput) {
  const stat = lstatSync(join(root, output.path), { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_REFERENCE_BYTES) return;
  return { bytes: readRegularValidationInput(root, output.path), mode: stat.mode };
}

/** Restore the witnessed bytes after the owning check. */
export function captureCheckRestoration(root: string, producers: readonly InputProducer[], command: CheckCommand,
  selection: CheckSelection) {
  return captureReferenceRestoration(root, producers.filter(producer => producer.restoreAfterCheck?.length
    && selectedProducer(root, producer.id, command, selection)));
}

/** Keep the current index bytes, to put back after a rewrite that changed nothing but entry order. */
export function captureReferenceRestoration(root: string, producers: readonly InputProducer[]) {
  const snapshots = producers.flatMap(producer => {
    if (producer.strategy !== "full-write" || !producer.restoreAfterCheck?.length) return [];
    return producer.restoreAfterCheck.flatMap(output => {
      if (!canonicalRelativeSchema.safeParse(output.path).success
        || !producer.roots.some(path => output.path.startsWith(path + "/"))) return [];
      const original = readOutput(root, output);
      return original ? [{ output, original }] : [];
    });
  });
  return () => {
    for (const { output, original } of snapshots) {
      const current = readOutput(root, output);
      if (!current || current.mode !== original.mode || current.bytes.equals(original.bytes)) continue;
      const references = canonicalReferences(original.bytes, output);
      if (!references || references !== canonicalReferences(current.bytes, output)) continue;
      const fd = openSync(join(root, output.path), constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
      try { writeFileSync(fd, original.bytes); } finally { closeSync(fd); }
    }
  };
}
