import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { pristineInputReport } from "./dist/main-sync.mjs";
import { BUNDLED_TYPESCRIPT_VERSION, commentlessAst } from "./dist/qa-impact-parser.mjs";

test("ISS-14351 the shipped main-sync and QA-impact entries share a single licensed compiler chunk", () => {
  const dist = new URL("./dist/", import.meta.url);
  const contents = new Map(readdirSync(dist).filter(file => file.endsWith(".mjs")).map(file =>
    [file, readFileSync(new URL(file, dist), "utf8")]));
  const compilers = [...contents].filter(([, text]) => text.includes("typescript/lib/typescript.js:"));
  assert.equal(compilers.length, 1, "one chunk owns the TypeScript license");
  const [[file, compiler]] = compilers;
  assert.match(compiler, /Bundled license information:[\s\S]+Apache License, Version 2\.0/);
  for (const entry of ["main-sync.mjs", "qa-impact-parser.mjs"]) {
    assert.ok(contents.get(entry).includes(`"./${file}"`), `${entry} imports the shipped compiler chunk`);
  }
  assert.equal(typeof pristineInputReport, "function");
  assert.match(BUNDLED_TYPESCRIPT_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(commentlessAst("row.tsx", 'const row = <Label tone="muted" />; // note\n'),
    'const row = <Label tone="muted"/>;\n');
});
