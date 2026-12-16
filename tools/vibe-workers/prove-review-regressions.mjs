import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const cloud = vibe + "/lib/vibe/scripts";
const dockerDaemon = cloud + "/cloud-docker-daemon";
const probe = cloud + "/cloud-capability-probe";
const container = cloud + "/cloud-validation-container";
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
  ["Docker Hub mirror default", dockerDaemon + ".test.mjs", "ISS-16011 both cloud Docker drivers default to a public mirror",
    [dockerDaemon + ".mjs"], "remove-mirror"],
  ["Docker probe rate limit", probe + ".test.mjs", "ISS-16011 the capability probe reports registry rate limits separately from daemon readiness",
    [probe + ".mjs"]],
  ["Docker lane rate limit", cloud + "/cloud-validation-e2e.test.mjs", "ISS-16011 the container lane reports registry rate limits after trying both drivers",
    [container + ".mjs"]],
];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
}

function expectRegression(checkout, testFile, testName, label, expectedError) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", testName, testFile],
    { cwd: checkout, encoding: "utf8", timeout: 120_000 });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  assert.ifError(result.error);
  assert.equal(result.status, 1, label);
  const failure = result.stdout.split("\n").some(line => /^not ok \d+ - /.test(line) && line.endsWith(testName));
  assert.ok(failure && /code: 'ERR_ASSERTION'/.test(result.stdout), `${label}: the named assertion must fail`);
  if (expectedError) assert.match(result.stdout, expectedError, label);
}

/** Reproduce CI's isolated edition builder setup before running the selected version assertion. */
function validateVersionContract() {
  const setup = spawnSync("npm", ["ci"], { cwd: path.join(root, "tools/vibe-closedloop-build"), stdio: "inherit" });
  if (setup.error || setup.status !== 0) {
    if (setup.error) console.error(setup.error.message);
    return setup.status ?? 1;
  }
  const run = spawnSync("uv", ["run", "--group", "dev", "pytest", "-q",
    "plugins/vibe/tools/python/test_vibe_ws8_load_contract.py", "-k", "test_current_version_and_prior_release_notes"],
  { cwd: root, stdio: "inherit" });
  if (run.error) console.error(run.error.message);
  return run.status ?? 1;
}

const mode = process.argv[2];
if (mode === "--version-contract") process.exit(validateVersionContract());
assert.ok(mode === undefined || mode === "--docker-and-pr" || mode === "--last-fixes",
  "use --docker-and-pr, --last-fixes, --version-contract, or omit the mode for every proof");
const lastFixes = mode === "--last-fixes";
const revertSource = lastFixes ? "77644d969214171f8065f13c663276ab3957ca25" : base;
const selected = mode === "--docker-and-pr"
  ? cases.filter(([label, file]) => label === "unreported PR workflow" || file.startsWith(cloud + "/"))
  : cases;
const individualReverts = lastFixes ? [
  ["committed workflow diff", scripts + "/pre-pr-lanes-workflow-replay.test.mjs",
    "pre-PR checks advise on unfiltered workflow steps outside the lane report",
    [scripts + "/pre-pr-lanes.mjs"], null, /a worktree and Git inventory command are required/],
  ["retained pull diagnostic", probe + ".test.mjs",
    "ISS-14874 AC-2 a failed capability check returns each failing command's last lines, secrets redacted",
    [probe + ".test.mjs"], null, /'pull failed'/],
] : selected;

const scratch = mkdtempSync(path.join(tmpdir(), "vibe-review-proof-"));
try {
  try { git(root, "cat-file", "-e", revertSource + "^{commit}"); }
  catch { git(root, "fetch", "--no-tags", "origin", revertSource); }
  const head = git(root, "rev-parse", "HEAD");
  const original = path.join(scratch, "original");
  const reverted = path.join(scratch, "reverted");
  if (!lastFixes) {
    git(root, "worktree", "add", "--detach", original, base);
    try {
      for (const file of new Set(selected.map(([, file]) => file))) {
        mkdirSync(path.dirname(path.join(original, file)), { recursive: true });
        copyFileSync(path.join(root, file), path.join(original, file));
      }
      for (const [label, testFile, testName] of selected) {
        process.stdout.write(`Baseline ${base} · ${label}\n`);
        expectRegression(original, testFile, testName, label);
      }
    } finally { git(root, "worktree", "remove", "--force", original); }
  }
  git(root, "worktree", "add", "--detach", reverted, head);
  try {
    for (const [label, testFile, testName, files, mutation, expectedError] of individualReverts) {
      process.stdout.write(`Revert on ${head} · ${label}\n`);
      if (mutation === "remove-mirror") {
        // Keep the new shared exports available while removing only default mirror injection.
        const file = path.join(reverted, files[0]);
        const source = readFileSync(file, "utf8");
        const withoutMirror = source.replace("  if (!args.includes(HUB_MIRROR)) args.push(HUB_MIRROR);\n", "");
        assert.notEqual(withoutMirror, source, "the mutation must remove default mirror injection");
        writeFileSync(file, withoutMirror);
      } else {
        git(reverted, "restore", "--source", revertSource, "--", ...files);
      }
      try { expectRegression(reverted, testFile, testName, label, expectedError); }
      finally { git(reverted, "restore", "--source", head, "--", ...files); }
    }
  } finally { git(root, "worktree", "remove", reverted); }
  const baseline = lastFixes ? "" : `${selected.length} baseline failures and `;
  process.stdout.write(`${baseline}${individualReverts.length} individual revert failures matched their assertions\n`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
