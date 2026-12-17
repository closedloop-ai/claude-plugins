// Reconcile the four ledgers of an owning fleet before a remote writer reads them.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FILES = ['rulings.md', 'standing-rulings.md', 'lessons.md', 'experiments.md'];
const SHARED = new Set(['standing-rulings.md', 'lessons.md']);

// Read only the intended regular files. An absent deck has no edits to merge.
function read(file) {
  try {
    if (!lstatSync(file).isFile()) throw new Error('expected a regular file: ' + path.basename(file));
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function lines(text) {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

function edits(before, after, directory) {
  if (before === after) return [];
  const a = path.join(directory, 'before');
  const b = path.join(directory, 'after');
  writeFileSync(a, before);
  writeFileSync(b, after);
  const diff = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--text', '--unified=0', '--', a, b],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (diff.error || diff.status !== 1) throw new Error('could not compare program knowledge');
  const next = lines(after);
  const previous = lines(before);
  return [...diff.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .flatMap(([, oldLine, oldCount = '1', newLine, newCount = '1']) => {
      const start = Number(oldLine) - (oldCount === '0' ? 0 : 1);
      const end = start + Number(oldCount);
      const from = Number(newLine) - (newCount === '0' ? 0 : 1);
      const content = next.slice(from, from + Number(newCount));
      if (start === end || end - start !== content.length) return [{ start, end, content }];
      // Adjacent replacements can share a diff hunk but still have independent line identities.
      return content.flatMap((value, index) => value === previous[start + index] ? []
        : [{ start: start + index, end: start + index + 1, content: [value] }]);
    });
}

// With no shared snapshot, keep both histories around the lines they share.
function union(primary, remote, directory) {
  const left = lines(primary);
  let offset = 0;
  for (const { end, content } of edits(primary, remote, directory)) {
    left.splice(end + offset, 0, ...content);
    offset += content.length;
  }
  return left.join('\n') + (primary.endsWith('\n') || remote.endsWith('\n') ? '\n' : '');
}

/** Merge disjoint edits and concurrent additions, or identify a conflicting edit to a shared line. */
export function mergeKnowledge(name, base, primary, remote, directory) {
  if (primary === null) return remote;
  if (remote === null || primary === remote || remote === base) return primary;
  if (primary === base) return remote;
  if (!base) return primary && remote ? union(primary, remote, directory) : primary || remote;
  const local = edits(base, primary, directory);
  const incoming = edits(base, remote, directory).filter((other) => {
    const replacement = local.find((edit) => edit.end > edit.start && other.end > other.start
      && edit.start < other.end && other.start < edit.end);
    if (!replacement) return true;
    if (replacement.start === other.start && replacement.end === other.end &&
      JSON.stringify(replacement.content) === JSON.stringify(other.content)) return false;
    throw new Error(name + ': conflicting edits to the same line; reconcile both copies before retrying');
  });
  const combined = [...local, ...incoming].sort((a, b) => a.start - b.start || a.end - b.end);
  const original = lines(base);
  const result = [];
  let from = 0;
  for (let index = 0; index < combined.length; index += 1) {
    const { start, end, content } = combined[index];
    result.push(...original.slice(from, start));
    const next = combined[index + 1];
    if (start === end && next?.start === start && next.end === end) {
      result.push(...lines(union(content.join('\n'), next.content.join('\n'), directory)));
      index += 1;
    } else result.push(...content);
    from = Math.max(from, end);
  }
  result.push(...original.slice(from));
  return result.join('\n') + (primary.endsWith('\n') || remote.endsWith('\n') ? '\n' : '');
}

function snapshot(program, home) {
  const documents = FILES.map((name) => {
    const canonical = path.join(SHARED.has(name) ? home : program, name);
    const inProgram = path.join(program, name);
    const copies = [{ file: canonical, text: read(canonical) }];
    if (canonical !== inProgram && !aliases(inProgram, canonical)) copies.push({ file: inProgram, text: read(inProgram) });
    return { name, copies };
  });
  const witness = path.join(program, '.fleet-knowledge.json');
  const before = read(witness);
  return { documents, witness, before, base: before === null ? {} : JSON.parse(before) };
}

// Migrated programs can still link their old reusable filenames to the fleet home.
function aliases(file, canonical) {
  try {
    return lstatSync(file).isSymbolicLink() && path.resolve(path.dirname(file), readlinkSync(file)) === canonical;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function replace(file, before, after) {
  if (before === after) return;
  if (after === null) return;
  mkdirSync(path.dirname(file), { recursive: true });
  const stage = mkdtempSync(path.join(path.dirname(file), '.fleet-knowledge-'));
  try {
    const next = path.join(stage, 'next');
    writeFileSync(next, after, { mode: 0o600 });
    if (read(file) !== before) throw new Error(path.basename(file) + ': knowledge changed during sync; retry the turn');
    renameSync(next, file);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** The primary imports remote edits before the remote can install the reconciled documents. */
export function runKnowledge([action, program, home, inputPath], payload = null) {
  const current = snapshot(program, home || program);
  if (action === 'snapshot') {
    process.stdout.write(JSON.stringify(current) + '\n');
    return;
  }
  if (action === 'prepare') {
    const remote = JSON.parse(readFileSync(inputPath, 'utf8'));
    const directory = mkdtempSync(path.join(os.tmpdir(), 'fleet-knowledge-merge-'));
    try {
      const merged = {};
      for (const { name, copies: [local, localMirror] } of current.documents) {
        const base = remote.base[name] ?? null;
        const [canonical, mirror] = remote.documents.find(document => document.name === name).copies;
        const incoming = mirror ? mergeKnowledge(name, base, canonical.text, mirror.text, directory) : canonical.text;
        const primary = localMirror ? mergeKnowledge(name, base, local.text, localMirror.text, directory) : local.text;
        merged[name] = mergeKnowledge(name, base, primary, incoming, directory);
      }
      // Finish computing every merge before touching either copy.
      for (const { name, copies } of current.documents) {
        for (const [index, { file, text }] of copies.entries()) {
          if (index === 0 || text !== null) replace(file, text, merged[name]);
        }
      }
      process.stdout.write(JSON.stringify({ expected: remote, merged }) + '\n');
    } finally { rmSync(directory, { recursive: true, force: true }); }
    return;
  }
  if (action !== 'apply') throw new Error('expected snapshot, prepare or apply');
  if (JSON.stringify(current) !== JSON.stringify(payload?.expected)) {
    throw new Error('remote program knowledge changed during sync; retry the turn');
  }
  for (const { name, copies } of current.documents) {
    for (const { file, text } of copies) replace(file, text, payload.merged[name]);
  }
  replace(current.witness, current.before, JSON.stringify(payload.merged) + '\n');
}

export function runKnowledgeCli(args, payload) {
  try { runKnowledge(args, payload); }
  catch (error) { process.stderr.write('fleet: ' + error.message + '\n'); process.exitCode = 77; }
}

if (process.argv[1] !== '-' && process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runKnowledgeCli(process.argv.slice(2));
}
