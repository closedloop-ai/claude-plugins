// Runs the pairs in an ubuntu:26.04 container with the CI job's Node, alone and beside other test files.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NODE = "22.24.0";
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const out = mkdtempSync(path.join(os.tmpdir(), "slot-admission-container-"));
chmodSync(out, 0o777);
const run = (command, args, options) => spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
const text = file => { try { return readFileSync(path.join(out, file), "utf8").trim(); } catch { return null; } };
const json = file => { try { return JSON.parse(text(file)); } catch { return null; } };
const steps = [];
const step = (name, result) => { steps.push({ name, status: result.status, error: result.error?.message, tail: result.status ? `${result.stdout}${result.stderr}`.slice(-600) : undefined }); return result.status === 0; };
const hostVersions = run("bash", [path.join(here, "versions.sh")]).stdout.trim();

// The proxy and certificates of this machine, by name: apt and the tests use the same network as the host.
const NETWORK = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const network = NETWORK.filter(name => process.env[name]).flatMap(name => ["--env", name]);
const arch = process.arch;
const fetched = path.join(out, "node.tgz");
let ready = step("node from nodejs.org", run("curl", ["-fsSL", "--retry", "3", "-m", "120", "-o", fetched, `https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-${arch}.tar.gz`]))
  && step("unpack node", run("tar", ["-xzf", fetched, "-C", out, "--strip-components=2", `node-v${NODE}-linux-${arch}/bin/node`]));
if (!ready) {
  ready = step("node from npm", run("npm", ["pack", "--silent", "--pack-destination", out, `node-linux-${arch}@${NODE}`]))
    && step("unpack npm node", run("tar", ["-xzf", path.join(out, `node-linux-${arch}-${NODE}.tgz`), "-C", out, "--strip-components=2", "package/bin/node"]));
}
if (!ready && process.version.startsWith("v22.")) { copyFileSync(process.execPath, path.join(out, "node")); ready = true; }
const env = { ...process.env, ALONE: "600", SECONDS_ALONE: "240", LOADED: "450", SECONDS_LOADED: "240" };
const image = "ubuntu:26.04";
if (ready && existsSync(path.join(out, "node"))) {
  chmodSync(path.join(out, "node"), 0o755);
  step("pull", run("docker", ["pull", "--quiet", image], { timeout: 180_000 }));
  step("container", run("docker", ["run", "--rm", "--init", "--network", "host", ...network, "--env", "ALONE", "--env", "SECONDS_ALONE",
    "--env", "LOADED", "--env", "SECONDS_LOADED", "--volume", `${repo}:/src:ro`, "--volume", `${out}:/out`, image, "bash", "/src/scripts/slot-admission-repro/inner.sh"],
  { env, timeout: 900_000 }));
}
const hostMkdir = run("bash", [path.join(here, "mkdir-race.sh"), run("bash", ["-c", "command -v mkdir"]).stdout.trim(), "1000"]).stdout?.trim();
const digest = run("docker", ["image", "inspect", "--format", "{{join .RepoDigests \" \"}}", image]).stdout?.trim();
const loads = Object.fromEntries(readdirSync(out).filter(name => name.startsWith("load-")).map(name => [name, text(name)?.slice(-900)]));
const alone = json("alone.json"), loaded = json("loaded.json");
// Small enough to publish: the first calls of a few refusals, without the tests' own output.
for (const report of [alone, loaded]) {
  if (!report) continue;
  report.failures = report.failures.map(({ trace, ...failure }) => ({ ...failure, ppid: trace?.ppid, slotsAtExit: trace?.slotsAtExit, calls: trace?.calls.slice(0, 7) }));
}
const failures = [alone, loaded].flatMap(report => report?.failures ?? []);
const result = { hostMkdir, containerMkdir: text("mkdir.txt")?.split("\n"), hostVersions: hostVersions.split("\n"), containerVersions: text("versions-container.txt")?.split("\n") ?? null, image: digest,
  steps, alone, aloneText: text("alone.txt")?.slice(-1500), loaded, loadedText: text("loaded.txt")?.slice(-1500), loads,
  setupTail: alone ? undefined : [text("apt.log")?.slice(-1500), text("clone.log")?.slice(-600)] };
writeFileSync(path.join(here, "result.json"), `${JSON.stringify(result, null, 1)}\n`);
const say = (name, report) => { const s = report?.summaries.find(({ kind }) => kind === "lane"); return s ? `${name} ${s.pairs} pairs ${s.refused} refused ${s.errors} errors` : `${name} missing`; };
console.log(result.hostVersions.concat(result.containerVersions ?? []).join("\n"));
console.log(`RESULT ${say("alone", alone)}; ${say("loaded", loaded)}`);
const parts = Object.entries(Object.groupBy(failures, ({ part }) => part)).map(([part, list]) => `${part}=${list.length}`).join(" ");
console.log(`MKDIR host ${hostMkdir}; container ${text("mkdir.txt")?.replaceAll("\n", "; ")}`);
console.log(`PARTS ${parts || "none"} ${String(failures[0]?.warning ?? "").replace(/^.*slot admission /, "").slice(0, 180)}`);
// A failed lane returns only the last 220 characters of its stderr, so the verdict is one short line there.
const mkdirs = (text("mkdir.txt") ?? "").split("\n").map(line => /^(\S+) (\d+) rounds: (\d+) with .*?, (\d+) with/.exec(line)).filter(Boolean).map(([, tool, rounds, exits, prints]) => `${tool} ${exits}/${prints} of ${rounds}`).join(", ");
const shared = failures.filter(({ calls, ppid }) => {
  const list = calls?.find(({ call }) => call === "readdirSync")?.value ?? [];
  const pid = calls?.find(({ target }) => /\/pid$/.test(target))?.value;
  return list.length === 1 && Number(pid) > 1 && Number(pid) !== ppid;
}).length;
const count = report => { const s = report?.summaries.find(({ kind }) => kind === "lane"); return s ? `${s.refused}+${s.errors}e/${s.pairs}` : "none"; };
const version = (name, pattern) => pattern.exec((result.containerVersions ?? []).find(line => line.startsWith(name)) ?? "")?.[0] ?? "?";
console.error(`V bash ${version("bash:", /\d+\.\d+\.\d+/)} ${version("os:", /\d+\.\d+(?:\.\d+)?/)} node ${version("node:", /[\d.]+$/)}; two winners exit/print: ${mkdirs}; alone ${count(alone)}, loaded ${count(loaded)}; ${parts || "no part"}; ${shared} shared slot`);
process.exitCode = 1;
