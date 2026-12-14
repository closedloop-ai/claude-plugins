import { fstatSync, readSync } from "node:fs";

/** Read at most maxBytes from the end of an open log without loading its preceding output. */
export function readTail(fd, maxBytes = 4096) {
  const size = fstatSync(fd).size;
  const bytes = Buffer.alloc(Math.min(maxBytes, size));
  const count = bytes.length ? readSync(fd, bytes, 0, bytes.length, size - bytes.length) : 0;
  return bytes.toString("utf8", 0, count);
}
