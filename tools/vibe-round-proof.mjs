/** Temporary proof runner. Build in an isolated tree and return a patch through the validation artifact. */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

const repo = process.cwd();
const root = mkdtempSync(path.join(os.tmpdir(), "fleet-release-proof-"));
const base = "daf6a67a75a925a48bf73c5535212ac257122b46";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
const head = git(repo, "rev-parse", "HEAD").trim();
const build = path.join(root, "build");
const main = path.join(root, "base");
const output = { head, base, rebuild: [], failingFirst: [] };
const trees = [];

function run(cwd, bin, args) {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 24 * 1024 * 1024, env: process.env });
  return { command: [bin, ...args].join(" "), exit: result.status, signal: result.signal,
    stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error?.message };
}

function checkout(cwd, ref) {
  git(repo, "worktree", "add", "--quiet", "--detach", cwd, ref);
  trees.push(cwd);
}

function baselineRegressions() {
  if (run(repo, "git", ["cat-file", "-e", base + "^{commit}"]).exit !== 0) {
    git(repo, "fetch", "--depth=2", "origin", head);
  }
  checkout(main, base);
  const cases = [
    ["plugins/vibe/skills/vibe/scripts/session-branch-lifecycle.test.mjs", "new reports required options together"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet-remote-transaction.test.mjs", "remote writer option rejected before thread creation"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet.test.mjs", "heavy-slot completion logs both outcomes"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/fleet-home.test.mjs", "start and resume surface the run ledger"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/helpers-receipt-hardening.test.mjs", "research helper final and acceptance"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/rulings-lookup.test.mjs", "keyword lookup cites the run ledger"],
    ["plugins/vibe/lib/fleet-orchestrator/scripts/experiment-brief.test.mjs", "ordinary briefs cannot claim experiment search evidence"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/claude-session.test.mjs", "Claude fleet dispatch gets real experiment counts"],
    ["plugins/vibe/hooks/fleet-resume.test.mjs", "compaction migrates active rulings"],
    ["plugins/vibe/skills/vibe/scripts/changed-test-selection.test.mjs", "pre-PR adds instruction readers"],
    ["plugins/vibe/skills/vibe/scripts/plugin-version.test.mjs", "reloaded Skill tool uses Claude hook provenance"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/writer-placement.test.mjs", "fleet launch records all brief tickets"],
    ["plugins/vibe/skills/fleet-orchestrator/scripts/fleet-cloud-writer.test.mjs", "one cloud writer command converts"],
  ];
  for (const [file, pattern] of cases) {
    const target = path.join(main, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(repo, file), target);
    const result = run(main, process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern", pattern, file]);
    output.failingFirst.push({ file, pattern, ...result });
    console.log(`BASE ${file}: ${result.exit === null ? "did not complete" : `exit ${result.exit}`}`);
    if (result.exit !== 1) process.exitCode = 1;
  }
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

for (const action of [rebuild, baselineRegressions]) {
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
writeFileSync(path.join(repo, ".vibe-round-proof.json"), JSON.stringify(output) + "\n");
