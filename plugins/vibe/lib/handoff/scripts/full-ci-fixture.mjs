// A repository that declares its CI workflow as its lane source, for the full-ci-check.mjs tests and the PR-create and
// push-check wiring tests.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { workflowLaneDefinitions } from "../../vibe/scripts/workflow-lane-definitions.mjs";
import { evidenceFingerprint } from "./handoff-evidence.mjs";

// The jobs CI ran on #457 that its writer did not: the version bump check and the whole Node suite.
const WORKFLOW = JSON.stringify({ on: "pull_request", jobs: {
  "plugin-version-bump": { name: "Plugin Version Bump", "runs-on": "ubuntu-latest", steps: [{ run: "node tools/version-bump.mjs" }] },
  "node-tests": { name: "Node Tests (skill scripts)", "runs-on": "ubuntu-latest", steps: [{ run: "node --test plugins" }] },
} });

/** Write the workflow and, when `declared`, the lane-source declaration naming it into `worktree` (uncommitted). */
export function writeCiDeclaration(worktree, { declared = true } = {}) {
  mkdirSync(path.join(worktree, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(worktree, ".github", "workflows", "ci.yml"), WORKFLOW);
  if (declared) writeFileSync(path.join(worktree, "vibe-handoff-paths.json"), JSON.stringify({ version: 1, laneSource: { kind: "github-workflow", path: ".github/workflows/ci.yml" } }));
}

/** The declared workflow's lanes, `[{ name, command }]`. */
export const CI_LANES = workflowLaneDefinitions(WORKFLOW);

/** Replace the worktree's lane records with passes of `commands` at `head`, as pre-pr-lanes.mjs run writes them. */
export function recordLanes(worktree, head, commands, { treeSha256 = committedSourceIdentity(worktree, head).treeSha256, retained = true, ...extra } = {}) {
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  const records = commands.map((command, index) => {
    const source = { head, treeSha256 };
    let witness;
    if (retained) {
      const log = path.join(gitDir, `fixture-lane-${index}.log`);
      const file = path.join(gitDir, `fixture-lane-${index}.json`);
      writeFileSync(log, `executed ${command}\n`);
      writeFileSync(file, JSON.stringify({ head, source, command, exitCode: 0, log: evidenceFingerprint(log) }));
      witness = evidenceFingerprint(file);
    }
    return { command, head, source, laneKey: "0123456789abcdef", result: "pass", provenance: "fresh",
      recordedBy: "run", ...(witness ? { witness } : {}), ...extra };
  });
  writeFileSync(path.join(gitDir, "vibe-lane-results.json"), JSON.stringify(records));
}

/** A repository declaring its CI workflow as its lane source, on a non-vibe branch with one commit past main. */
export function ciRepository(t, { declared = true, worktree = mkdtempSync(path.join(tmpdir(), "vibe-full-ci-")) } = {}) {
  mkdirSync(worktree, { recursive: true });
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  writeCiDeclaration(worktree, { declared });
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-q", "-b", "feat/cloud-scale");
  writeFileSync(path.join(worktree, "provider.json"), "{}\n");
  git("add", ".");
  git("commit", "-qm", "change provider data");
  const head = git("rev-parse", "HEAD");
  const record = (commands, treeSha256, extra = {}) => recordLanes(worktree, head, commands, { ...(treeSha256 ? { treeSha256 } : {}), ...extra });
  return { worktree, git, head, lanes: CI_LANES, record };
}
