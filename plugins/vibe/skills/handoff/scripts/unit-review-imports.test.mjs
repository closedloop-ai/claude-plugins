import assert from "node:assert/strict";
import test, { after } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

bindProviderInProcess(after);

const SCRIPT = fileURLToPath(new URL("./unit-review.mjs", import.meta.url));

test("ISS-14694 L-02: importing the unit review loads no cloud module, while the resolve hook that checks it does see cloud modules", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-imports-"));
  try {
    // A resolve hook that records each lib/vibe/scripts/cloud-*.mjs module the import graph reaches. It runs on the
    // loader thread, so it appends to a file synchronously; stderr from that thread can be lost when the process exits.
    writeFileSync(path.join(dir, "hook.mjs"), [
      "import { appendFileSync } from \"node:fs\";",
      "export async function resolve(specifier, context, next) {",
      "  const resolved = await next(specifier, context);",
      "  const name = /\\/lib\\/vibe\\/scripts\\/(cloud-[^/]+\\.mjs)$/.exec(resolved.url)?.[1];",
      "  if (name) appendFileSync(process.env.CLOUD_LOG, name + \"\\n\");",
      "  return resolved;",
      "}",
    ].join("\n"));
    writeFileSync(path.join(dir, "register.mjs"), `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(path.join(dir, "hook.mjs")).href)});\n`);
    const cloudModules = (file, log) => {
      writeFileSync(log, "");
      const result = spawnSync(process.execPath, ["--import", pathToFileURL(path.join(dir, "register.mjs")).href, "--input-type=module",
        "-e", `await import(${JSON.stringify(pathToFileURL(file).href)});`], { encoding: "utf8", timeout: 60_000, env: { ...process.env, CLOUD_LOG: log } });
      assert.equal(result.status, 0, result.stderr);
      return [...new Set(readFileSync(log, "utf8").split("\n").filter(Boolean))];
    };
    const control = cloudModules(fileURLToPath(new URL("../../../lib/vibe/scripts/cloud-import.mjs", import.meta.url)), path.join(dir, "control.log"));
    assert.ok(control.includes("cloud-worker.mjs"), `the hook sees a cloud module graph: ${control.join(", ")}`);
    assert.deepEqual(cloudModules(SCRIPT, path.join(dir, "unit-review.log")), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
