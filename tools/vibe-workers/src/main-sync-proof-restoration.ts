import { constants, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { canonicalRelativeSchema } from "./main-sync-contracts.js";
import { readRegularValidationInput } from "./main-sync-committed-source.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import type { CheckSelection } from "./main-sync-check-command.js";
import type { InputProducer } from "./main-sync-input-catalog.js";
import { selectedProducer } from "./main-sync-check-production.js";

type Output = NonNullable<InputProducer["restoreAfterCheck"]>[number];
const MAX_RESTORE_BYTES = 1024 * 1024;

/**
 * Recognize only declared keyed call arguments and generated imports. Keep the remainder of
 * the source byte-for-byte and bind every distinct key to its exact imported value.
 */
function referenceMaps(bytes: Buffer, output: Output) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) return;
  const source = ts.createSourceFile(output.path, text, ts.ScriptTarget.Latest, true);
  if ((source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) return;
  const segments: { start: number; end: number; replacement: string }[] = [];
  const definitions = new Map<string, string>();
  const uses = new Set<string>();
  const maps: Map<string, string>[] = [];

  for (const statement of source.statements) {
    if (!output.importPrefix || !ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const importText = statement.getText(source);
    const match = /^import (\* as|\{ \w+ as) (\w+)( \})? from ("(?:[^"\\]|\\.)*");?$/.exec(importText);
    if (!match || !match[2]!.startsWith(output.importPrefix)) continue;
    const alias = match[2]!;
    if (definitions.has(alias) || Boolean(match[3]) !== match[1]!.startsWith("{")) return;
    definitions.set(alias, `${match[1]} from ${match[4]}`);
    const start = statement.getStart(source);
    const end = statement.end + (/^\r?\n/.exec(text.slice(statement.end))?.[0].length ?? 0);
    segments.push({ start, end, replacement: "" });
  }

  function collect(node: ts.Node): boolean {
    if (ts.isCallExpression(node)) {
      const positions = Object.hasOwn(output.keyedArguments, node.expression.getText(source))
        ? output.keyedArguments[node.expression.getText(source)] : undefined;
      for (const position of positions ?? []) {
        const argument = node.arguments[position];
        if (!argument || !ts.isObjectLiteralExpression(argument)) return false;
        const map = new Map<string, string>();
        let cursor = argument.getStart(source) + 1;
        for (const property of argument.properties) {
          if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) || map.has(property.name.text)
            || !/^[,\s]*$/.test(text.slice(cursor, property.getStart(source)))) return false;
          const value = property.initializer.getText(source);
          if (property.getText(source) !== `${property.name.getText(source)}: ${value}`) return false;
          if (definitions.has(value)) {
            if (uses.has(value)) return false;
            uses.add(value);
            map.set(property.name.text, definitions.get(value)!);
          } else if (/^\(\) => import\("(?:[^"\\]|\\.)*"\)$/.test(value)) {
            map.set(property.name.text, value);
          } else return false;
          cursor = property.end;
        }
        if (!/^[,\s]*$/.test(text.slice(cursor, argument.end - 1))) return false;
        maps.push(map);
        segments.push({ start: argument.getStart(source), end: argument.end, replacement: "{}" });
      }
    }
    return !ts.forEachChild(node, child => collect(child) ? undefined : true);
  }

  if (!collect(source) || !maps.length || uses.size !== definitions.size) return;
  let remainder = text;
  for (const { start, end, replacement } of segments.sort((a, b) => b.start - a.start)) {
    remainder = remainder.slice(0, start) + replacement + remainder.slice(end);
  }
  if (output.importPrefix && remainder.includes(output.importPrefix)) return;
  return { remainder, maps };
}

function sameReferences(original: Buffer, current: Buffer, output: Output) {
  const before = referenceMaps(original, output);
  const after = referenceMaps(current, output);
  return Boolean(before && after && before.remainder === after.remainder && before.maps.length === after.maps.length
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

/** Restore the witness bytes only after the owning typecheck proves the same keyed references. */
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
      writeFileSync(join(root, output.path), original.bytes,
        { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
    }
  };
}
