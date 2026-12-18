import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ciRepository } from "../../../lib/handoff/scripts/full-ci-fixture.mjs";

const SCRIPT = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
const WHOLE_PACKAGE = "pnpm turbo run test --filter=web --force";
const CHANGED_TEST = "VITEST_SHARD= NODE_TEST_SHARD= AFFECTED_SCRIPT_SUITES= node --experimental-strip-types --test ./apps/web/only.test.mjs";

/** Divergent heads, a detached proof, and real clean run witnesses for the checks. */
export function mergedMainFixture(t, { packageLanes = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-merged-main-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { worktree, git } = ciRepository(t, { worktree: path.join(root, "candidate"), declared: false });
  git("checkout", "-q", "main");
  writeFileSync(path.join(worktree, "anchor.txt"), "shared\n");
  if (packageLanes) {
    mkdirSync(path.join(worktree, "apps", "web"), { recursive: true });
    writeFileSync(path.join(worktree, "pnpm-workspace.yaml"), "packages: ['apps/*']\n");
    writeFileSync(path.join(worktree, "turbo.json"), '{"tasks":{"test":{}}}');
    writeFileSync(path.join(worktree, "apps", "web", "package.json"),
      JSON.stringify({ name: "web", scripts: { test: "node --experimental-strip-types --test ./*.test.mjs" } }));
  }
  git("add", ".");
  git("commit", "-qm", "common workspace");
  git("checkout", "-qb", "candidate");
  const changed = packageLanes ? "apps/web/only.test.mjs" : "anchor.txt";
  writeFileSync(path.join(worktree, changed), packageLanes ? "export {};\n" : "candidate\n");
  git("add", ".");
  git("commit", "-qm", "candidate change");
  const head = git("rev-parse", "HEAD");
  const headTree = git("rev-parse", "HEAD^{tree}");
  git("checkout", "-q", "main");
  writeFileSync(path.join(worktree, "upstream.txt"), "default-only change\n");
  git("add", ".");
  git("commit", "-qm", "advance default");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("checkout", "-q", "candidate");

  const tree = git("merge-tree", "--write-tree", head, base);
  assert.notEqual(tree, headTree);
  const proof = git("commit-tree", tree, "-p", head, "-p", base, "-m", "detached merged-main proof");
  const detached = path.join(root, "proof");
  git("worktree", "add", "--quiet", "--detach", detached, proof);
  const command = packageLanes ? CHANGED_TEST : 'node -e "process.exit(0)"';
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${packageLanes ? WHOLE_PACKAGE : command}\n`);
  const env = { ...process.env };
  for (const key of ["VIBE_LAUNCHED_AGENT", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete env[key];
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8", timeout: 30_000 });
  const witness = (checkout, commit) => {
    const result = run("witness", "--worktree", checkout, "--head", commit, "--command", command);
    assert.equal(result.status, 0, result.stderr);
    const file = /^witness (.+)$/m.exec(result.stdout)[1];
    return ["--witness", file, "--run-log", JSON.parse(readFileSync(file, "utf8")).log.path];
  };
  const remote = (commit, gitTree, ...extra) => ["--ran-on", "fixture", "--proof-commit", commit, "--git-tree", gitTree, ...extra];
  const record = (...extra) => run("record", "--worktree", worktree, "--head", head, "--command", command,
    "--result", "pass", "--report", report, ...extra);
  return {
    worktree, git, head, headTree, base, tree, command, wholePackage: WHOLE_PACKAGE,
    recordProof: () => record(...remote(proof, tree, "--merged-main", base), ...witness(detached, proof)),
    recordHead: () => record(...remote(head, headTree), ...witness(worktree, head)),
    check: () => run("check", "--worktree", worktree, "--report", report),
  };
}
