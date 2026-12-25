// @vibe-test-reads plugins/**/*.{js,cjs,mjs,ts,cts,mts}
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commentlessAst } from "./dist/qa-impact-parser.mjs";

const repo = fileURLToPath(new URL("../../../../..", import.meta.url));
const asyncWrite = String.raw`(?:process\.stdout\.write|console\.(?:log|info|table|dir))`;
const writesReport = new RegExp(String.raw`\b${asyncWrite}\(`);
const exitAfterWrite = new RegExp(String.raw`\b${asyncWrite}\([^\r\n]*\);\s*process\.exit\(`);
const exitWithMain = /\bprocess\.exit\((?:await )?main\(/;
const exitWithCode = /\(\s*(\w+)\s*\)\s*=>\s*process\.exit\(\1\)/;

test("plugin report scripts allow asynchronous stdout to drain before exit", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "plugins"], { cwd: repo, encoding: "utf8" }).split("\0");
  const offenders = [];
  for (const file of files) {
    if (!/\.[cm]?[jt]s$/.test(file) || /(?:\.test\.|\.min\.js$|\/fixtures\/|-fixture\.|test-fixture|test-support)/.test(file)) continue;
    const source = readFileSync(path.join(repo, file), "utf8");
    if (!source.includes("process.exit") || !writesReport.test(source)) continue;
    // Dependencies bundled for other tools may write diagnostics and expose their own exit APIs.
    if (/\/dist\/parser-[\w-]+\.mjs$/.test(file)) continue;
    const code = commentlessAst(file, source);
    if (code && writesReport.test(code) && (exitAfterWrite.test(code) || exitWithMain.test(code) || exitWithCode.test(code))) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [], "let stdout drain with process.exitCode, or write synchronously before a required hard exit");
});
