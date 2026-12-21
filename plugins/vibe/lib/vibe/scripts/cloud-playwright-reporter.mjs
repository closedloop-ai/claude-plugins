import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PLAYWRIGHT_FAILURE = "VIBE_PLAYWRIGHT_FAILURE ";

// Write failure details as soon as Playwright finishes a test, before its final summary.
const reporter = `module.exports = class {
  seen = new Set();
  onTestEnd(test, result) {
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
