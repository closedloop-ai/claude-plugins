import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Run the candidate assertions in disposable worktrees, first on the original
// release and then with one prevention at a time restored from that release.
const base = "62663fa12089ff196ed0eeb2c60aa8471b14c4ca";
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const vibe = "plugins/vibe";
const fleet = vibe + "/skills/fleet-orchestrator/scripts";
const scripts = vibe + "/skills/vibe/scripts";
const hooks = vibe + "/hooks";
const review = scripts + "/review-class-guards";
const helper = fleet + "/codex-disjoint-helper";
const cases = [
  ["edition parity", review + ".test.mjs", "reviewer rules shared by both editions cannot live in a provider replacement block",
    ["plugins/vibe-closedloop/agents/vibe-adversarial-reviewer.md"]],
  ["new hook denial", review + ".test.mjs", "a new process hook cannot return a deny result", [review + ".mjs"]],
  ["predecessor rule", review + ".test.mjs", "removing the writer's predecessor instruction fails the shared contract", [review + ".mjs"]],
  ["unreported PR workflow", scripts + "/pre-pr-lanes-workflow-replay.test.mjs", "pre-PR checks advise on unfiltered workflow steps outside the lane report",
    [scripts + "/pre-pr-lanes.mjs"]],
  ["helper report and remote status", helper + ".test.mjs", "a disjoint Codex helper starts outside the ticket writer board and returns scoped evidence",
    [helper + ".mjs"]],
  ["helper session routing", fleet + "/fleet.test.mjs", "session last routes a disjoint helper through its recorded turn", [fleet + "/fleet.sh"]],
  ["live environment guard", hooks + "/shell-safety-guard.test.mjs", "the shell safety guard refuses live environment disclosure in every command segment",
    [hooks + "/shell-safety-guard.mjs"]],
];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
}

function expectRegression(checkout, testFile, testName, label) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", testName, testFile],
    { cwd: checkout, encoding: "utf8", timeout: 120_000 });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  assert.ifError(result.error);
  assert.equal(result.status, 1, label);
  const failure = result.stdout.split("\n").some(line => /^not ok \d+ - /.test(line) && line.endsWith(testName));
  assert.ok(failure && /code: 'ERR_ASSERTION'/.test(result.stdout), `${label}: the named assertion must fail`);
}

const scratch = mkdtempSync(path.join(tmpdir(), "vibe-review-proof-"));
try {
  try { git(root, "cat-file", "-e", base + "^{commit}"); }
  catch { git(root, "fetch", "--no-tags", "origin", base); }
  const head = git(root, "rev-parse", "HEAD");
  const original = path.join(scratch, "original");
  const reverted = path.join(scratch, "reverted");
  git(root, "worktree", "add", "--detach", original, base);
  try {
    for (const file of new Set(cases.map(([, file]) => file))) {
      mkdirSync(path.dirname(path.join(original, file)), { recursive: true });
      copyFileSync(path.join(root, file), path.join(original, file));
    }
    for (const [label, testFile, testName] of cases) {
      process.stdout.write(`Baseline ${base} · ${label}\n`);
      expectRegression(original, testFile, testName, label);
    }
  } finally { git(root, "worktree", "remove", "--force", original); }
  git(root, "worktree", "add", "--detach", reverted, head);
  try {
    for (const [label, testFile, testName, files] of cases) {
      process.stdout.write(`Revert on ${head} · ${label}\n`);
      git(reverted, "restore", "--source", base, "--", ...files);
      try { expectRegression(reverted, testFile, testName, label); }
      finally { git(reverted, "restore", "--source", head, "--", ...files); }
    }
  } finally { git(root, "worktree", "remove", reverted); }
  process.stdout.write(`${cases.length} baseline failures and ${cases.length} individual revert failures matched their assertions\n`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
