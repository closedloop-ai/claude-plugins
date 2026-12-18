import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [base, source, testFile, ...words] = process.argv.slice(2);
const name = words.join(" ");
const safeFile = file => /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[\w./-]+\.mjs$/.test(file ?? "");
assert.match(base ?? "", /^[a-f0-9]{40}$/);
assert.ok(safeFile(source) && safeFile(testFile) && source !== testFile);
assert.match(name, /^[\w ]+$/);
const git = (args, cwd = process.cwd()) => execFileSync("git", args, {
  cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
});
const head = git(["rev-parse", "HEAD"]).toString().trim();
assert.ok(base !== head, "the revert source must differ from the tested head");
git(["merge-base", "--is-ancestor", base, head]);
const directory = mkdtempSync(path.join(tmpdir(), "vibe-revert-proof-"));
const checkout = path.join(directory, "checkout");

// Check one named test in a disposable clone. A loader error or a missing test is not a revert proof.
try {
  git(["clone", "--quiet", "--shared", "--no-checkout", ".", checkout]);
  git(["checkout", "--quiet", "--detach", head], checkout);
  const testArgs = ["--test", "--test-reporter=tap", `--test-name-pattern=^${name}$`, testFile];
  const run = () => spawnSync(process.execPath, testArgs, { cwd: checkout, encoding: "utf8", timeout: 75_000 });
  const before = run();
  assert.equal(before.status, 0, before.stdout + before.stderr);
  assert.match(before.stdout, new RegExp(`^ok \\d+ - ${name}$`, "m"));
  writeFileSync(path.join(checkout, source), git(["show", `${base}:${source}`], checkout));
  const reverted = run();
  assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
  assert.match(reverted.stdout, new RegExp(`^not ok \\d+ - ${name}$`, "m"));
  assert.match(reverted.stdout, /ERR_ASSERTION/, reverted.stdout + reverted.stderr);
  console.log(`REVERT_PROOF ${head} ${source} ${testFile} ${name}`);
} finally { rmSync(directory, { recursive: true, force: true }); }
