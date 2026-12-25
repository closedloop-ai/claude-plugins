// Repeats the install test in an ubuntu:26.04 container with the CI job's Node. Usage: container.mjs <main|fixed>
// The verdict is one short last line on stderr with exit 1, because a Docker lane returns nothing else.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const variant = process.argv[2];
const NODE = "22.24.0";
const image = "ubuntu:26.04";
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = mkdtempSync(path.join(os.tmpdir(), "atomic-install-container-"));
chmodSync(out, 0o777);
const text = (file) => { try { return readFileSync(path.join(out, file), "utf8").trim(); } catch { return ""; } };
const failures = [];
const step = (name, command, args, options) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) failures.push(`${name}: ${result.error?.message ?? `${result.stdout}${result.stderr}`.trim().slice(-90)}`);
  return result.status === 0;
};
// The proxy settings of this machine, by name: apt and git use the same network as the host.
const network = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"].filter((name) => process.env[name]).flatMap((name) => ["--env", name]);
const fetched = path.join(out, "node.tgz");
let ready = step("node", "curl", ["-fsSL", "--retry", "3", "-m", "120", "-o", fetched, `https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-${process.arch}.tar.gz`])
  && step("unpack", "tar", ["-xzf", fetched, "-C", out, "--strip-components=2", `node-v${NODE}-linux-${process.arch}/bin/node`]);
if (!ready) {
  ready = step("npm node", "npm", ["pack", "--silent", "--pack-destination", out, `node-linux-${process.arch}@${NODE}`])
    && step("unpack npm", "tar", ["-xzf", path.join(out, `node-linux-${process.arch}-${NODE}.tgz`), "-C", out, "--strip-components=2", "package/bin/node"]);
}
if (!ready && process.version.startsWith("v22.")) { copyFileSync(process.execPath, path.join(out, "node")); ready = true; }
if (ready && existsSync(path.join(out, "node"))) {
  failures.length = 0;
  chmodSync(path.join(out, "node"), 0o755);
  if (step("pull", "docker", ["pull", "--quiet", image], { timeout: 180_000 })) {
    step("container", "docker", ["run", "--rm", "--init", "--network", "host", ...network, "--env", "SECONDS_EACH=440",
      "--volume", `${repo}:/src:ro`, "--volume", `${out}:/out`, image, "bash", "/src/scripts/atomic-install-repro/inner.sh", variant], { timeout: 1_260_000 });
  }
}
for (const name of ["versions", "stopped", "alone", "loaded", "load"]) console.log(`--- ${name}\n${text(`${name}.txt`).slice(-5000)}`);
const say = (name) => {
  let r;
  try { r = JSON.parse(text(`${name}.json`)); } catch { return `${name} missing`; }
  // runs, failed runs, runs in one second, failures without a process of the same name, runs of the same name that passed, other failures, unexpected lines
  return `${name} ${r.runs}r ${r.failedRuns}f ${r.sameSecondRuns}s ${r.leftoverRuns}l ${r.failedWithoutSharedName}u ${r.sharedNamePassed}p ${r.otherFailures}o ${r.unexplainedLines}n`;
};
const coreutils = text("versions.txt").split("\n")[0]?.replace(/[()]/g, "").slice(0, 30);
console.error(`${variant}: ${["stopped", "alone", "loaded"].map(say).join("; ")}; ${coreutils}${failures.length ? `; ${failures.join("; ").slice(0, 90)}` : ""}`);
process.exitCode = 1;
