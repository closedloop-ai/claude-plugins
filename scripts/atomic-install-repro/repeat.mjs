// Repeat fleet-atomic-install.test.mjs on an instrumented copy: after every install, record its stderr and each process
// whose command line names a copy. Usage: repeat-install-test.mjs <scripts folder> <most runs> [--seconds n] [--same-second] [--out file]
// --same-second stops the test file's clock, so that all tests of one run name their copies in the same second.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [scripts, count, ...flags] = process.argv.slice(2);
const runs = Number(count);
const option = (name) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined);
const deadline = Date.now() + Number(option("--seconds") ?? 3600) * 1000;
const work = mkdtempSync(path.join(tmpdir(), "atomic-flake-"));
for (const name of ["fleet-atomic-install.sh", "fleet-atomic-install.test.mjs"]) cpSync(path.join(scripts, name), path.join(work, name));
const file = path.join(work, "fleet-atomic-install.test.mjs");
const source = readFileSync(file, "utf8");
const anchor = "    assert.equal(result.status, 0, result.stderr);\n    assert.equal(result.stdout.trim(), readlinkSync(`${target}.current`)";
if (source.split(anchor).length !== 2) throw new Error("the instrumented line moved");
const clock = "const now = () => Math.floor(Date.now() / 1000);";
if (source.split(clock).length !== 2) throw new Error("the clock line moved");
const stopped = flags.includes("--same-second") ? source.replace(clock, "const second = Math.floor(Date.now() / 1000);\nconst now = () => second;") : source;
writeFileSync(file, stopped.replace(anchor, `    {
      const ps = spawnSync("ps", ["-Aww", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "command="], { encoding: "utf8" });
      const naming = ps.stdout.split("\\n").filter((line) => /generation-[0-9]+-[0-9]+/.test(line));
      process.stderr.write("PROBE " + JSON.stringify({ test: t.name, at: Date.now(), oldest: names[0], stderr: result.stderr, sharesName: naming.some((line) => line.includes(names[0])), naming }) + "\\n");
    }
${anchor}`));

const tally = { runs: 0, failedRuns: 0, failedTests: {}, sameSecondRuns: 0, leftoverRuns: 0, sharedNameRuns: 0, failedWithoutSharedName: 0, sharedNamePassed: 0, otherFailures: 0, unexplainedLines: 0 };
const samples = [];
const TARGET = "a cleanup that fails leaves one line and the install succeeds";
const one = async () => {
  const child = spawn(process.execPath, ["--test", "--test-reporter=tap", file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  await new Promise((r) => child.once("close", r));
  const probes = [...out.matchAll(/PROBE (\{.*\})/g)].map((m) => JSON.parse(m[1]));
  if (!probes.length) throw new Error(`no probe line:\n${out.slice(0, 2000)}`);
  const failed = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]).filter((name) => !name.endsWith(".mjs"));
  const user = "old copies a running command or a session record names stay";
  const mine = (p) => p.naming.filter((line) => line.includes("wait.sh"));
  const target = probes.filter((p) => p.test === TARGET);
  const shared = target.some((p) => p.sharesName);
  tally.runs += 1;
  const second = (p) => p?.oldest.split("-")[1];
  if (second(target[0]) === second(probes.find((p) => p.test === user))) tally.sameSecondRuns += 1;
  // The second install of the failing test moves the copies aside; it should print nothing.
  if (target[1]?.stderr) tally.unexplainedLines += 1;
  if (failed.some((name) => name !== TARGET)) tally.otherFailures += 1;
  if (probes.some((p) => p.test !== user && mine(p).length)) tally.leftoverRuns += 1;
  if (shared) tally.sharedNameRuns += 1;
  if (failed.length) tally.failedRuns += 1;
  for (const name of failed) tally.failedTests[name] = (tally.failedTests[name] ?? 0) + 1;
  if (failed.includes(TARGET) && !shared) tally.failedWithoutSharedName += 1;
  if (!failed.includes(TARGET) && shared) tally.sharedNamePassed += 1;
  if (failed.length && samples.length < 2) samples.push({ failed, target, error: out.match(/error: .*/)?.[0] });
};
while (tally.runs < runs && Date.now() < deadline) await one();
rmSync(work, { recursive: true, force: true });
if (option("--out")) writeFileSync(option("--out"), JSON.stringify({ ...tally, samples }));
for (const sample of samples) console.log(`SAMPLE ${JSON.stringify(sample).slice(0, 2500)}`);
console.log(`VERDICT ${JSON.stringify({ platform: process.platform, node: process.version, flags, ...tally })}`);
