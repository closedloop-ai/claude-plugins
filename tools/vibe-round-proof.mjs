/** Temporary proof runner. Build in an isolated tree and return a patch through the validation artifact. */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { ciSecretRedactor } from "../plugins/vibe/lib/vibe/scripts/cloud-redaction.mjs";
import { ensureGitCommits } from "./shared/git-commit-fixture.mjs";

const repo = process.cwd();
const root = mkdtempSync(path.join(os.tmpdir(), "fleet-release-proof-"));
const base = "daf6a67a75a925a48bf73c5535212ac257122b46";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
const head = git(repo, "rev-parse", "HEAD").trim();
const build = path.join(root, "build");
const main = path.join(root, "base");
const output = { head, base, rebuild: [], failingFirst: [] };
const trees = [];
const redact = ciSecretRedactor(process.env);
const identityCases = [
  ["plugins/vibe/lib/vibe/scripts/cloud-validation-host.test.mjs", "only the managed web suite gets the provider"],
  ["plugins/vibe/lib/vibe/scripts/cloud-failure-window.test.mjs", "declared browser identity is redacted"],
];

function run(cwd, bin, args) {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 24 * 1024 * 1024, env: process.env });
  return { command: [bin, ...args].join(" "), exit: result.status, signal: result.signal,
    stdout: redact(result.stdout ?? ""), stderr: redact(result.stderr ?? ""), error: result.error?.message };
}

/** The shallow local upstream omits the published release snapshots that these tool suites archive. */
function prepareReleaseHistory() {
  const bench = readFileSync(path.join(repo, "tools/vibe-bench/src/upgrade-resume-eval.test.ts"), "utf8");
  const refs = /const RELEASE_REFS = \[([\s\S]*?)\] as const;/.exec(bench)?.[1];
  if (!refs) throw new Error("cannot read benchmark release fixtures");
  const worker = readFileSync(path.join(repo, "tools/vibe-workers/src/pinned-releases.ts"), "utf8");
  const commits = [...new Set([...(`${refs}\n${worker}`).matchAll(/"([a-f0-9]{40})"/g)].map(([, sha]) => sha))];
  ensureGitCommits(repo, commits, "https://github.com/closedloop-ai/claude-plugins.git");
  console.log(`available release fixtures: ${commits.length}`);
}

function historicalReleaseChecks() {
  prepareReleaseHistory();
  output.historicalReleaseChecks = ["vibe-bench", "vibe-workers"].flatMap(tool =>
    [["ci"], ["test"]].map(args => {
      const result = run(path.join(repo, "tools", tool), "npm", args);
      console.log(`${tool} ${args.join(" ")}: exit ${result.exit}`);
      if (result.exit !== 0) process.exitCode = 1;
      return { tool, ...result };
    }));
}

function contractRepairs() {
  const files = [
    "plugins/vibe/hooks/context-guard.test.mjs",
    "plugins/vibe/skills/handoff/scripts/unit-review-imports.test.mjs",
    "plugins/vibe/skills/vibe/scripts/review-class-guards.test.mjs",
    "plugins/vibe/skills/vibe/scripts/vibe-sessions.test.mjs",
    "plugins/vibe/skills/fleet-orchestrator/scripts/fleet-cloud-writer.test.mjs",
  ];
  output.contractRepairs = run(repo, process.execPath, ["--test", "--test-reporter=spec", ...files]);
  console.log(`release contract repairs: exit ${output.contractRepairs.exit}`);
  if (output.contractRepairs.exit !== 0) process.exitCode = 1;
}

function checkout(cwd, ref) {
  git(repo, "worktree", "add", "--quiet", "--detach", cwd, ref);
  trees.push(cwd);
}

function baselineRegressions() {
  if (run(repo, "git", ["cat-file", "-e", base + "^{commit}"]).exit !== 0) {
    git(repo, "fetch", "--depth=1", "origin", base);
  }
  checkout(main, base);
  const cases = [
    ["plugins/vibe/skills/vibe/scripts/session-branch-lifecycle.test.mjs", "new reports required options together"],
    ["plugins/vibe/lib/vibe/scripts/provider.test.mjs", "an unprobed lead binding names the version check"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet-remote-transaction.test.mjs", "remote writer option rejected before thread creation"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet.test.mjs", "a remote new writer refuses an existing worktree"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet.test.mjs", "heavy-slot completion logs both outcomes"],
    ["plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs", "a validate request starts a Claude session bound"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/fleet-home.test.mjs", "start and resume surface the run ledger"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/helpers-receipt-hardening.test.mjs", "research helper final and acceptance"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/rulings-lookup.test.mjs", "keyword lookup cites the run ledger"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/experiment-brief.test.mjs", "ordinary briefs cannot claim experiment search evidence"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/board.test.mjs", "board delivery computes explicit experiment searches"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/codex-session.test.mjs", "steering an explicit experiment sends genuine zero counts"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/codex-session-recovery.test.mjs", "a fresh fleet thread accepts plain prose"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/claude-session.test.mjs", "Claude fleet dispatch gets real experiment counts"],
    ["plugins/vibe/hooks/fleet-resume.test.mjs", "compaction migrates active rulings"],
    ["plugins/vibe/skills/vibe/scripts/session-questions.test.mjs", "a verified operator reply preserves its wording"],
    ["plugins/vibe/skills/vibe/scripts/changed-test-selection.test.mjs", "pre-PR adds instruction readers"],
    ["plugins/vibe/skills/vibe/scripts/plugin-version.test.mjs", "reloaded Skill tool uses Claude hook provenance"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/writer-placement.test.mjs", "fleet launch records all brief tickets"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/writer-placement.test.mjs", "the fleet skill declares placement as the writer default"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet-cloud-writer.test.mjs", "one cloud writer command converts"],
    ["plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs", "start-only records one cloud writer"],
    ["plugins/vibe/lib/vibe/scripts/cloud-failure-window.test.mjs", "failed cloud receipt keeps the first error"],
  ];
  const selected = {
    identity: identityCases,
    diagnostics: cases.slice(-1),
    criteria: cases.slice(0, -1),
    "criteria-and-diagnostics": cases.slice(0, -1),
  }[process.argv[2]] ?? [...cases, ...identityCases];
  for (const [file, pattern] of selected) {
    const target = path.join(main, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(repo, file), target);
    const result = run(main, process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern", pattern, file]);
    output.failingFirst.push({ file, pattern, ...result });
    console.log(`BASE ${file}: ${result.exit === null ? "did not complete" : `exit ${result.exit}`}`);
    if (result.exit !== 1) process.exitCode = 1;
    if (process.argv[2] === "criteria" || process.argv[2] === "criteria-and-diagnostics") {
      const headResult = run(repo, process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern", pattern, file]);
      (output.acceptance ??= []).push({ file, pattern, ...headResult });
      console.log(`HEAD ${file}: exit ${headResult.exit}`);
      if (headResult.exit !== 0) process.exitCode = 1;
    }
  }
}

function identityChecks() {
  const tests = [
    ["managed and portable E2E contracts", build, process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern",
      "only the managed web suite gets the provider|declared browser identity is redacted", ...identityCases.map(([file]) => file)]],
    ["provider recipe contract", path.join(build, "tools", "vibe-closedloop-build"), "npm",
      ["test", "--", "-t", "declares every authenticated browser input"]],
  ];
  output.identityChecks = tests.map(([name, cwd, command, args]) => {
    const result = run(cwd, command, args);
    console.log(`${name}: exit ${result.exit}`);
    if (result.exit !== 0) process.exitCode = 1;
    return { name, ...result };
  });
}

function diagnosticChecks() {
  const files = ["cloud-failure-window", "cloud-outcome-transport", "cloud-validation-report", "cloud-validation-host",
    "cloud-worker", "cloud-workflow-runner"]
    .map(name => `plugins/vibe/lib/vibe/scripts/${name}.test.mjs`);
  files.push("plugins/vibe/skills/fleet-orchestrator/scripts/generic.test.mjs");
  const result = run(repo, process.execPath, ["--test", "--test-reporter=spec", ...files]);
  output.diagnosticChecks = result;
  console.log(`failure window readers: exit ${result.exit}`);
  if (result.exit !== 0) process.exitCode = 1;
  output.genericScan = run(repo, "uv", ["run", "pytest", "plugins/vibe/tools/python/test_vibe_generic_scan.py"]);
  console.log(`generic scan: exit ${output.genericScan.exit}`);
  if (output.genericScan.exit !== 0) process.exitCode = 1;
}

function rebuild() {
  checkout(build, head);
  for (const tool of ["vibe-workers", "vibe-closedloop-build"]) {
    for (const args of [["ci"], ["run", "build"]]) {
      const result = run(path.join(build, "tools", tool), "npm", args);
      output.rebuild.push({ tool, ...result });
      console.log(`BUILD ${tool} ${args.join(" ")}: exit ${result.exit}`);
      if (result.exit !== 0) throw new Error(`build step failed: ${tool} ${args.join(" ")}\n${result.stderr}`);
    }
  }
  const dirs = ["plugins/vibe-closedloop", "plugins/vibe/skills/vibe/scripts/dist", "plugins/vibe/lib/vibe/scripts"];
  git(build, "add", "-A", "--", ...dirs);
  const ignored = git(build, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...dirs)
    .split("\0").filter(file => /\/dist\/[^/]+\.mjs$/.test(file));
  if (ignored.length) git(build, "add", "-f", "--", ...ignored);
  const patch = git(build, "diff", "--cached", "--no-ext-diff", "--binary", "HEAD", "--", ...dirs);
  output.generatedPatch = gzipSync(patch).toString("base64");
  const words = run(build, process.execPath, ["plugins/vibe/skills/fleet-orchestrator/scripts/instruction-words.mjs",
    "--base", base, "--head", head, "--changelog", "CHANGELOG.md", "--version", "1.1.172"]);
  output.words = words;
  console.log(words.stdout.trim());
  if (words.exit !== 0 || words.stderr) process.exitCode = 1;
}

/** Validate every discovered reader plus the whole Python contract lane. */
function candidateTests() {
  const changed = new Set(git(repo, "diff", "--name-only", base, head).split("\n"));
  changed.add("plugins/vibe/tools/python/test_vibe_ws8_load_contract.py");
  const names = [...new Set([...changed].map(file => path.basename(file)))].join("\n") + "\n";
  const found = spawnSync("git", ["grep", "-lI", "-z", "-F", "-f", "-", head, "--",
    ":(glob)**/*.test.*", ":(glob)**/*.spec.*", ":(glob)**/test_*.py", ":(glob)**/*_test.py"],
    { cwd: repo, input: names, encoding: "utf8", maxBuffer: 12 * 1024 * 1024 });
  if (![0, 1].includes(found.status)) throw new Error(found.stderr || "reader discovery failed");
  const files = new Set([...changed, ...found.stdout.split("\0").filter(Boolean).map(file => file.slice(head.length + 1))]);
  files.add("plugins/vibe/skills/fleet-orchestrator/scripts/generic.test.mjs");
  files.add("plugins/vibe/tools/python/test_vibe_generic_scan.py");
  const node = [...files].filter(file => /^plugins\/.*\.test\.[cm]?js$/.test(file)).sort();
  const toolDirs = [...new Set([...files].flatMap(file => /^tools\/([^/]+)\/.*\.test\.ts$/.exec(file)?.[1] ?? []))].sort();
  const loose = [...files].filter(file => /^tools\/.*\.test\.mjs$/.test(file)).sort();
  output.readerFiles = [...files].filter(file => /\.test\.|\/test_[^/]+\.py$/.test(file)).sort();
  output.candidate = [];
  const check = (name, cwd, bin, args) => {
    const result = run(cwd, bin, args);
    output.candidate.push({ name, ...result });
    console.log(`${name}: exit ${result.exit}`);
    if (result.exit !== 0) process.exitCode = 1;
  };
  for (const tool of toolDirs) check(`install ${tool}`, path.join(repo, "tools", tool), "npm", ["ci"]);
  for (let shard = 1; shard <= 3; shard++) {
    check(`reader node ${shard}`, repo, process.execPath, ["--test", "--test-reporter=spec", `--test-shard=${shard}/3`, ...node]);
  }
  check("python contracts", repo, "uv", ["run", "pytest", "plugins/"]);
  if (toolDirs.some(tool => ["vibe-bench", "vibe-workers"].includes(tool))) prepareReleaseHistory();
  for (const tool of toolDirs) {
    check(`test ${tool}`, path.join(repo, "tools", tool), "npm", ["test"]);
    if (["vibe-workers", "vibe-closedloop-build"].includes(tool)) {
      check(`typecheck ${tool}`, path.join(repo, "tools", tool), "npm", ["run", "typecheck"]);
    }
  }
  if (loose.length && !toolDirs.includes("vibe-bench")) {
    check("release smoke fixtures", repo, process.execPath, ["--test", "--test-reporter=spec", ...loose]);
  }
}
const actions = {
  integration: [rebuild, candidateTests],
  repair: [rebuild, contractRepairs, historicalReleaseChecks],
  identity: [rebuild, identityChecks, baselineRegressions],
  criteria: [baselineRegressions],
  "criteria-and-diagnostics": [diagnosticChecks, baselineRegressions],
  candidate: [candidateTests],
  diagnostics: [rebuild, diagnosticChecks, baselineRegressions],
}[process.argv[2]] ?? [rebuild, baselineRegressions];
for (const action of actions) {
  try { action(); }
  catch (error) {
    (output.errors ??= []).push(error.message);
    console.error(error.message);
    process.exitCode = 1;
  }
}
for (const tree of trees.reverse()) {
  try { git(repo, "worktree", "remove", "--force", tree); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
rmSync(root, { recursive: true, force: true });
// The legacy carrier only transfers its result file after the report-producing lane exits zero.
// Test commands keep their own status in the evidence. This exit status reports the evidence transfer only.
output.checksExit = process.exitCode ?? 0;
const candidate = output.candidate;
if (candidate) {
  output.candidate = candidate.map(({ stdout, stderr, ...result }) => result);
  output.fullLogsGzip = gzipSync(JSON.stringify(candidate.map(({ name, stdout, stderr }) => ({ name, stdout, stderr })))).toString("base64");
}
writeFileSync(path.join(repo, ".vibe-round-proof.json"), JSON.stringify(output) + "\n");
process.exitCode = 0;
