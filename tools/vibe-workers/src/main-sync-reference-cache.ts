import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InputReference } from "./main-sync-input-references.js";

const ENTRY_BYTES = 2_048;
const SLOT_DIGITS = 4;
const AUTH_BYTES = 32;
const KEY_NAME = "vibe-input-references.key";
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

function cacheKey(common: string) {
  const file = join(common, KEY_NAME);
  try { writeFileSync(file, randomBytes(AUTH_BYTES), { flag: "wx", mode: 0o600 }); }
  catch { /* Another scanner may already have created the key. */ }
  const key = readBounded(file, AUTH_BYTES);
  return key?.length === AUTH_BYTES ? key : undefined;
}

/**
 * Fixed slots cap the number and size of records, even across versions and stopped scans.
 * Writers never wait for a slot. A stopped writer can leave one bounded staging file in its slot.
 * The key lives outside the entry directory so editing an entry alone cannot forge extraction output.
 */
export function openReferenceCache(common: string, scannerVersion: string) {
  const directory = join(common, "vibe-input-references");
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (realpathSync(directory) !== directory) return;
  } catch { return; }
  const key = cacheKey(common);
  if (!key) return;
  const signature = (data: Buffer) => createHmac("sha256", key).update(data).digest();
  const identify = (blob: string, path: string) => {
    const id = createHash("sha256").update(JSON.stringify([SCHEMA, scannerVersion, blob, path])).digest("hex");
    return { id, file: join(directory, id.slice(0, SLOT_DIGITS)) };
  };
  return {
    read(blob: string, path: string): PortableReference[] | undefined {
      const { id, file } = identify(blob, path);
      const record = readBounded(file, ENTRY_BYTES);
      if (!record || record.length <= AUTH_BYTES) return;
      const data = record.subarray(AUTH_BYTES);
      if (!timingSafeEqual(record.subarray(0, AUTH_BYTES), signature(data))) return;
      try {
        const [saved, references] = JSON.parse(data.toString("utf8"));
        if (saved === id && Array.isArray(references)) return references;
      } catch { /* Older or unreadable data is a miss. */ }
    },
    write(blob: string, path: string, references: PortableReference[]) {
      const { id, file } = identify(blob, path);
      const data = Buffer.from(JSON.stringify([id, references]));
      if (data.length + AUTH_BYTES > ENTRY_BYTES) return;
      const staging = file + ".pending";
      let fd: number | undefined;
      let renamed = false;
      try {
        fd = openSync(staging, "wx", 0o600);
        writeFileSync(fd, Buffer.concat([signature(data), data]));
        renameSync(staging, file);
        renamed = true;
      } catch { /* A busy slot or unusable cache leaves source scanning available. */ }
      finally {
        if (fd !== undefined) {
          closeSync(fd);
          if (!renamed) try { unlinkSync(staging); } catch { /* Cleanup is best effort. */ }
        }
      }
    },
  };
}

export type ReferenceCache = NonNullable<ReturnType<typeof openReferenceCache>>;
