import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/** Hold the matching completion write in the detached child until the test observes its record. */
export function holdRunLog(directory, script, prefix) {
  const entered = path.join(directory, "log-held");
  const release = path.join(directory, "log-release");
  const preload = path.join(directory, "hold-log.mjs");
  writeFileSync(preload, `import { existsSync, writeFileSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(script)}) {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = function (chunk, ...args) {
    if (!String(chunk).startsWith(${JSON.stringify(prefix)})) return write(chunk, ...args);
    writeFileSync(${JSON.stringify(entered)}, "");
    const deadline = Date.now() + 20_000;
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) return;
      clearInterval(timer);
      write(chunk, ...args);
    }, 20);
    return false;
  };
}
`);
  return { options: `--import=${pathToFileURL(preload)}`, entered: () => existsSync(entered), release: () => writeFileSync(release, "") };
}

/** Poll a specific observable state with a deadline. */
export async function waitForRunState(predicate, message) {
  const deadline = Date.now() + 15_000;
  while (!predicate() && Date.now() < deadline) await sleep(20);
  assert.ok(predicate(), message);
}
