import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { repairPnpmLauncher, runCloudHostPlan } from "./cloud-validation-host.mjs";
import { cloudHostInstruction, verifyCloudHostProtocol } from "./cloud-validation-environment.mjs";
import { portableHostInstruction, verifyPortableHost } from "./cloud-outcome-instruction.mjs";

const placeholder = "# pnpm's native binary replaces this file during installation\nprintf '12.14.0\\n'\n";
const versionScript = version => `#!/usr/bin/env node\nconsole.log("${version}");\n`;
const direct = 'const file=process.argv[1]; process.execve(file,[file,"--version"],process.env)';

function fixture(t, version, source, installer) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "cloud-launcher-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const checkout = path.join(directory, "checkout"), home = path.join(directory, "home");
  const file = path.join(home, ".local/share/pnpm/.tools/pnpm", version, "bin/pnpm");
  mkdirSync(checkout);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ packageManager: `pnpm@${version}` }));
  writeFileSync(path.join(path.dirname(file), "package.json"), JSON.stringify({ name: "pnpm", version, bin: { pnpm: "pnpm" } }));
  writeFileSync(file, source, { mode: 0o755 });
  if (installer) writeFileSync(path.join(path.dirname(file), "install.js"), installer);
  const env = { HOME: home, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH };
  return { directory, checkout, file, env };
}

test("repairs the published shell-only pnpm placeholder through its installer", { timeout: 5_000 }, t => {
  const source = versionScript("12.14.0");
  const { checkout, file, env } = fixture(t, "12.14.0", placeholder,
    `require("node:fs").writeFileSync(require("node:path").join(__dirname, "pnpm"), ${JSON.stringify(source)});`);
  const options = { cwd: checkout, env };
  const shell = spawnSync("sh", [file, "--version"], { ...options, encoding: "utf8" });
  assert.equal(shell.stdout.trim(), "12.14.0");
  assert.notEqual(spawnSync(process.execPath, ["-e", direct, "--", file], options).status, 0);
  const result = repairPnpmLauncher(file, "12.14.0", options);
  assert.equal(result.repaired, true);
  assert.equal(result.warning, undefined);
  assert.equal(spawnSync(process.execPath, ["-e", direct, "--", file], options).status, 0);
});

test("leaves executable Node launchers for pnpm 9 through 11 alone", { timeout: 5_000 }, t => {
  for (const version of ["9.15.0", "10.33.0", "11.28.4"]) {
    const source = versionScript(version);
    const { checkout, file, env } = fixture(t, version, source, 'throw new Error("unexpected installer run");');
    const outcome = repairPnpmLauncher(file, version, { cwd: checkout, env });
    assert.deepEqual(outcome, { file, format: "script with shebang" });
    assert.equal(readFileSync(file, "utf8"), source);
  }
});

test("reports a pnpm launcher that still fails direct execution and runs the lane", { timeout: 5_000 }, t => {
  const f = fixture(t, "12.14.0", placeholder, 'console.error("native package unavailable"); process.exit(1);');
  const warnings = [];
  const results = runCloudHostPlan({ ...f, uid: 1234, gid: 1234, environment: f.env, provisioned: true,
    lanes: [{ name: "independent", command: "node --version" }], onWarning: warning => warnings.push(warning),
    run(binary, args, { cwd, env, timeout }) {
      const child = spawnSync(binary, args, { cwd, env, timeout, encoding: "utf8" });
      return { exitCode: child.status, stdoutTail: child.stdout, stderrTail: child.stderr };
    },
  });
  assert.equal(results[0].exitCode, 0);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(f.file));
  assert.match(warnings[0], /placeholder script without a shebang.*native package unavailable.*optional dependency enabled/);
});

test("stages new transitive modules from the pinned host sources", { timeout: 5_000 }, () => {
  const tool = { commit: "a".repeat(40), ref: "refs/heads/main" };
  const lanes = [{ name: "unit", command: "node --test unit.mjs" }];
  const request = { commit: "b".repeat(40), runtimeTool: tool };
  const sources = new Map([
    ["cloud-validation-host.mjs", 'import { load } from "./new-runtime.mjs";\nload();'],
    ["new-runtime.mjs", 'export const load = () => import("./new-helper.mjs");'],
    ["new-helper.mjs", "export const value = true;"],
  ]);
  const read = file => {
    assert.ok(sources.has(path.basename(file)), file);
    return sources.get(path.basename(file));
  };
  const protocol = verifyCloudHostProtocol(tool, lanes, { read });
  const managed = cloudHostInstruction({ tool, affected: [], ...protocol }, { lanes, commit: request.commit });
  const portable = verifyPortableHost(request, lanes, tool, (_tool, inspect) => inspect(read));
  const brief = portableHostInstruction(request, lanes, null, null, { host: portable });
  for (const instruction of [managed, brief]) {
    const stage = instruction.split("\n").find(line => line.startsWith("node -e ") && line.includes("JSON.parse(mapping)"));
    assert.ok(stage, "the verified modules are staged by the direct Node setup");
    const files = JSON.parse(/ '(\[.*\])'$/.exec(stage)[1]);
    assert.deepEqual(files, ["cloud-validation-host.mjs", "new-runtime.mjs", "new-helper.mjs"]);
  }
});
