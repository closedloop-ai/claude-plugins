import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PLAYWRIGHT_FAILURE = "VIBE_PLAYWRIGHT_FAILURE ";
export const PLAYWRIGHT_FILE = "VIBE_PLAYWRIGHT_FILE ";

// Write failure details as soon as Playwright finishes a test, and each file as it starts and finishes, before the
// final summary, so a run stopped at its deadline still shows how far it got.
const reporter = `const path = require("node:path");
module.exports = class {
  seen = new Set();
  files = new Map();
  name(test) { return test.location?.file && path.relative(process.cwd(), test.location.file); }
  emit(event) { process.stderr.write(${JSON.stringify(PLAYWRIGHT_FILE)} + JSON.stringify(event) + "\\n"); }
  onBegin(config, suite) {
    for (const test of suite.allTests()) {
      const file = this.name(test);
      const entry = this.files.get(file) ?? { total: 0, done: new Map(), started: false };
      entry.total++;
      this.files.set(file, entry);
    }
  }
  onTestBegin(test) {
    const file = this.name(test), entry = this.files.get(file);
    if (!entry || entry.started) return;
    entry.started = true;
    this.emit({ file });
  }
  count(test, result) {
    const file = this.name(test), entry = this.files.get(file);
    if (!entry || (result.status !== test.expectedStatus && result.retry < test.retries)) return;
    entry.done.set(test.id, result.status === "skipped" ? null : result.status === test.expectedStatus);
    if (entry.done.size !== entry.total) return;
    const count = (passed) => [...entry.done.values()].filter((value) => value === passed).length;
    this.emit({ file, passed: count(true), failed: count(false) });
  }
  onTestEnd(test, result) {
    this.count(test, result);
    if (result.status === test.expectedStatus || !result.errors.length || this.seen.has(test.id)) return;
    this.seen.add(test.id);
    const title = test.titlePath().filter(Boolean).join(" › ");
    const error = result.errors[0].message ?? result.errors[0].stack ?? "";
    process.stderr.write(${JSON.stringify(PLAYWRIGHT_FAILURE)} + JSON.stringify({ title, error }) + "\\n");
  }
};`;

/** Add a live reporter to a disposable checkout without disturbing configured reporters or relative config paths. */
export function stagePlaywrightReporter(root, file) {
  if (!file) return () => {};
  const config = path.resolve(root, file);
  if (!config.startsWith(root + path.sep) || realpathSync(config) !== config || !lstatSync(config).isFile()) {
    throw new Error("the pinned Playwright reporter config is not a regular checkout file");
  }
  const original = readFileSync(config, "utf8");
  const entry = /(^[ \t]*reporter:\s*\[)/m;
  if (!entry.test(original)) throw new Error("the pinned Playwright config does not declare its reporter array");
  const privateDir = mkdtempSync(path.join(root, ".git", "vibe-playwright-"));
  const script = path.join(privateDir, "reporter.cjs");
  const relative = path.relative(path.dirname(config), script);
  try {
    writeFileSync(script, reporter, { flag: "wx", mode: 0o644 });
    // Compose runs from the mounted checkout. The Desktop Playwright config runs from its own directory.
    const fromCwd = file.includes("/") ? relative : "./" + relative;
    writeFileSync(config, original.replace(entry, (_, opening) => opening + `\n    [${JSON.stringify(fromCwd)}],`));
  } catch (error) {
    rmSync(privateDir, { recursive: true, force: true });
    throw error;
  }
  return () => {
    try { writeFileSync(config, original); }
    finally { rmSync(privateDir, { recursive: true, force: true }); }
  };
}
