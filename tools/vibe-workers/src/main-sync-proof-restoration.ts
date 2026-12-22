import { closeSync, constants, lstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalRelativeSchema } from "./main-sync-contracts.js";
import { readRegularValidationInput } from "./main-sync-committed-source.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import type { CheckSelection } from "./main-sync-check-command.js";
import type { InputProducer } from "./main-sync-input-catalog.js";
import { selectedProducer } from "./main-sync-check-production.js";

type Output = NonNullable<InputProducer["restoreAfterCheck"]>[number];
const MAX_RESTORE_BYTES = 1024 * 1024;
const quoted = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const entry = String.raw`${quoted}: (?:[$\w]+|\(\) => import\(${quoted}\))`;
const table = String.raw`\{(?:${entry}(?:, ${entry})*,? *)?\}`;
const entries = new RegExp(String.raw`(${quoted}): (?:([$\w]+)|\(\) => import\((${quoted})\))`, "g");

/** Recognize only the declared single-line import tables. Compare the rest of the source verbatim. */
function referenceShape(bytes: Buffer, output: Output) {
  const source = bytes.toString("utf8");
  if (!Buffer.from(source).equals(bytes)) return;
  const aliases = new Map<string, string>();
  const used = new Set<string>();
  const maps: Map<string, string>[] = [];
  const eager = /^import (\* as|\{ \w+ as) ([$\w]+)( \})? from ("(?:[^"\\]|\\.)*");?\r?\n/gm;
  const call = output.call.replace(/[.$]/g, "\\$&");
  const capture = Array.from({ length: output.tables }, () => `(${table})`).join(", ");
  const invocation = new RegExp(String.raw`^([ \t]*(?:export const [$\w]+ = await |[$\w]+: )${call}\(${quoted}(?:, ${quoted})*, )${capture}(\)[,;]\r?)$`);
  try {
    let frame = source.replace(eager, (line, kind: string, alias: string, brace: string | undefined, module: string) => {
      if (!output.importPrefix || !alias.startsWith(output.importPrefix)) return line;
      if (aliases.has(alias) || Boolean(brace) !== kind.startsWith("{")) throw new Error("Invalid generated import");
      aliases.set(alias, `${kind} from ${module}`);
      return "";
    });
    frame = frame.split("\n").map(line => {
      const match = invocation.exec(line);
      if (!match) return line;
      for (const body of match.slice(2, -1)) {
        const map = new Map<string, string>();
        for (const [, key, alias, module] of body.matchAll(entries)) {
          const name = JSON.parse(key!) as string;
          const reference = alias ? aliases.get(alias) : `import(${module})`;
          if (!reference || map.has(name) || alias && used.has(alias)) throw new Error("Invalid generated reference table");
          if (alias) used.add(alias);
          map.set(name, reference);
        }
        maps.push(map);
      }
      return match[1]! + Array<string>(output.tables).fill("{}").join(", ") + match.at(-1)!;
    }).join("\n");
    if (maps.length && used.size === aliases.size && (!output.importPrefix || !frame.includes(output.importPrefix))) return { frame, maps };
  } catch { /* An unsupported output shape cannot be restored. */ }
}

function sameReferences(original: Buffer, current: Buffer, output: Output) {
  const before = referenceShape(original, output);
  const after = referenceShape(current, output);
  return Boolean(before && after && before.frame === after.frame && before.maps.length === after.maps.length
    && before.maps.every((map, index) => {
      const actual = after.maps[index]!;
      return actual.size === map.size && [...map].every(([key, target]) => actual.get(key) === target);
    }));
}

function readOutput(root: string, output: Output) {
  const stat = lstatSync(join(root, output.path), { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_RESTORE_BYTES) return;
  return { bytes: readRegularValidationInput(root, output.path), mode: stat.mode };
}

/** Restore the witnessed bytes after the owning check, only for identical surviving reference tables. */
export function captureCheckRestoration(root: string, producers: readonly InputProducer[], command: CheckCommand,
  selection: CheckSelection) {
  const snapshots = producers.flatMap(producer => {
    if (producer.strategy !== "full-write" || !producer.restoreAfterCheck?.length
      || !selectedProducer(root, producer.id, command, selection)) return [];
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
      if (!current || current.mode !== original.mode || current.bytes.equals(original.bytes)
        || !sameReferences(original.bytes, current.bytes, output)) continue;
      const fd = openSync(join(root, output.path), constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
      try { writeFileSync(fd, original.bytes); } finally { closeSync(fd); }
    }
  };
}
