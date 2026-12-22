import type { InputProducer } from "./main-sync-input-catalog.js";

export type ReferenceOutput = NonNullable<InputProducer["restoreAfterCheck"]>[number];
export const MAX_REFERENCE_BYTES = 1024 * 1024;
const quoted = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const entry = String.raw`${quoted}: (?:[$\w]+|\(\) => import\(${quoted}\))`;
const table = String.raw`\{(?:${entry}(?:, ${entry})*,? *)?\}`;
const entries = new RegExp(String.raw`(${quoted}): (?:([$\w]+)|\(\) => import\((${quoted})\))`, "g");

/** Recognize only the declared single-line import tables. Compare the rest of the source verbatim. */
function referenceShape(bytes: Buffer, output: ReferenceOutput) {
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

/**
 * One text for every entry order of a declared generated index, or nothing when the bytes are not that exact shape.
 * Keys, the module each key loads and every byte outside the tables still count; only entry order and the generator's
 * own alias numbers do not. The leading version keeps this text apart from any source file's bytes.
 */
export function canonicalReferences(bytes: Buffer, output: ReferenceOutput) {
  const shape = referenceShape(bytes, output);
  return shape && JSON.stringify({ references: 1, frame: shape.frame,
    maps: shape.maps.map((map) => [...map].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) });
}
