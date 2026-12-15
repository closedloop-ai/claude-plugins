import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { MainSyncError } from "./main-sync-contracts.js";

export const MAX_INPUT_BYTES = 128 * 1024 * 1024;

/** Read bounded regular input bytes without following a linked file or parent. */
export function readRegularValidationInput(root: string, file: string) {
  const path = join(root, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_INPUT_BYTES || (stat.mode & 0o111) || realpathSync(path) !== path) {
    throw new MainSyncError(`Generated-input verification requires a bounded canonical regular file: ${file}`, "NEEDS_CHANGE");
  }
  return readFileSync(path);
}

/** Bind an input to the exact regular blob the caller selected, preserving binary data and trailing whitespace. */
export function readVerifiedCommittedInput(root: string, headSha: string, file: string) {
  const bytes = execFileSync("git", ["show", `${headSha}:${file}`], { cwd: root, timeout: 10000, maxBuffer: MAX_INPUT_BYTES });
  const entry = execFileSync("git", ["ls-tree", "-z", headSha, "--", file], { cwd: root, encoding: "utf8", timeout: 10000 });
  if (!/^100644 blob [a-f0-9]+\t/.test(entry) || !entry.endsWith(`\t${file}\0`)) {
    throw new MainSyncError(`Generated-input verification requires a committed regular non-executable file: ${file}`, "NEEDS_CHANGE");
  }
  if (!readRegularValidationInput(root, file).equals(bytes)) {
    throw new MainSyncError(`Committed validation inputs differ from tested HEAD: ${file}`, "NEEDS_CHANGE");
  }
  return bytes;
}
