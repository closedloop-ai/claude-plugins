import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InputReference } from "./main-sync-input-references.js";

const ENTRY_BYTES = 2_048;
const SLOT_DIGITS = 4;
const AUTH_BYTES = 32;
const KEY_NAME = "vibe-input-references-v2.key";
const SCHEMA = "refs-v1";

type PortableReference = Extract<InputReference, { kind: "path" }>;

/** Read only a bounded regular file. A link, partial write or oversized entry is a miss. */
function readBounded(file: string, limit: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return;
    const result = Buffer.alloc(stat.size);
    if (readSync(fd, result, 0, result.length, 0) === result.length) return result;
  } catch { /* A cache failure must never change what the scan accepts. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

function discard(file: string) {
  try { unlinkSync(file); } catch { /* Cleanup is best effort. */ }
}

/** Only files owned by a dead scanner are eligible for cleanup. */
function clearAbandonedStaging(directory: string) {
  for (const name of readdirSync(directory)) {
    const owner = /^(\d+)-[a-f0-9]{24}$/.exec(name)?.[1];
    if (!owner) continue;
    try { process.kill(Number(owner), 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") discard(join(directory, name)); }
  }
}

function cacheKey(common: string, staging: string) {
  const file = join(common, KEY_NAME);
  const existing = readBounded(file, AUTH_BYTES);
  if (existing?.length === AUTH_BYTES) return existing;
  try {
    writeFileSync(staging, randomBytes(AUTH_BYTES), { flag: "wx", mode: 0o600 });
    linkSync(staging, file);
  } catch { /* Another scanner may already have published a complete key. */ }
  finally { discard(staging); }
  const key = readBounded(file, AUTH_BYTES);
  return key?.length === AUTH_BYTES ? key : undefined;
}

/**
 * Two candidate slots share the same fixed table. Each writer stages one bounded
 * record at a time and publishes it by rename without locking either slot.
 * The key lives outside the entry directory so editing an entry alone cannot forge extraction output.
 */
export function openReferenceCache(common: string, scannerVersion: string) {
  const directory = join(common, "vibe-input-references");
  const stagingDirectory = join(common, "vibe-input-references.pending");
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(stagingDirectory, { recursive: true, mode: 0o700 });
    if (realpathSync(directory) !== directory || realpathSync(stagingDirectory) !== stagingDirectory) return;
    clearAbandonedStaging(stagingDirectory);
  } catch { return; }
  const staging = join(stagingDirectory, `${process.pid}-${randomBytes(12).toString("hex")}`);
  const key = cacheKey(common, staging);
  if (!key) return;
  const signature = (data: Buffer) => createHmac("sha256", key).update(data).digest();
  const identify = (blob: string, path: string) => {
    const id = createHash("sha256").update(JSON.stringify([SCHEMA, scannerVersion, blob, path])).digest("hex");
    const names = [id.slice(0, SLOT_DIGITS), id.slice(SLOT_DIGITS, SLOT_DIGITS * 2)];
    return { id, slots: [...new Set(names)].map(name => join(directory, name)) };
  };
  const readRecord = (file: string): { id: string; references: PortableReference[] } | undefined => {
    const record = readBounded(file, ENTRY_BYTES);
    if (!record || record.length <= AUTH_BYTES) return;
    const data = record.subarray(AUTH_BYTES);
    if (!timingSafeEqual(record.subarray(0, AUTH_BYTES), signature(data))) return;
    try {
      const [id, references] = JSON.parse(data.toString("utf8"));
      if (typeof id === "string" && Array.isArray(references)) return { id, references };
    } catch { /* Older or unreadable data is a miss. */ }
  };
  return {
    read(blob: string, path: string): PortableReference[] | undefined {
      const { id, slots } = identify(blob, path);
      for (const slot of slots) {
        const record = readRecord(slot);
        if (record?.id === id) return record.references;
      }
    },
    write(blob: string, path: string, references: PortableReference[]) {
      const { id, slots } = identify(blob, path);
      const data = Buffer.from(JSON.stringify([id, references]));
      if (data.length + AUTH_BYTES > ENTRY_BYTES) return;
      const entries = slots.map(readRecord);
      if (entries.some(entry => entry?.id === id)) return;
      // A free alternate keeps a colliding primary resident. If full, replace the alternate.
      const slot = slots[entries.findIndex(entry => !entry)] ?? slots.at(-1);
      if (!slot) return;
      try {
        writeFileSync(staging, Buffer.concat([signature(data), data]), { flag: "wx", mode: 0o600 });
        renameSync(staging, slot);
        discard(slot + ".pending");
      } catch { /* An unusable cache leaves source scanning available. */ }
      finally { discard(staging); }
    },
  };
}

export type ReferenceCache = NonNullable<ReturnType<typeof openReferenceCache>>;
