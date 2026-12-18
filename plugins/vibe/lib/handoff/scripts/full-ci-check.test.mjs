import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repositoryLaneReportProblems } from "../../../skills/handoff/scripts/ci-job-shape.mjs";
import { CI_LANES_OVERRIDE, fullCiProblem, packageLaneRequirements, unrunCiLanes } from "./full-ci-check.mjs";
import { ciRepository, recordLanes } from "./full-ci-fixture.mjs";
import { evidenceFingerprint } from "./handoff-evidence.mjs";

test("class B: a head whose only recorded run is its focused test files has every CI job unrun, the version bump check included", (t) => {
  const r = ciRepository(t);
  r.record(["node --test plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs"]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(({ name }) => name), ["plugin-version-bump", "node-tests"]);
  assert.match(fullCiProblem(r.worktree, r.head) ?? "", /2 have no witnessed passing run of [0-9a-f]{12}: plugin-version-bump, node-tests; full-ci-check\.mjs report --worktree \S+ names each job's run/);
});

test("class B: each job needs a passing run of the head's exact tree with a witness that still holds", (t) => {
  const r = ciRepository(t);
  const [bump, node] = r.lanes.map(({ command }) => command);
  r.record([bump]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(({ name }) => name), ["node-tests"]);
  r.record([bump, node], "0".repeat(64));
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2, "a run of another tree is not a run of this head");
  r.record([bump, node], undefined, { retained: false, recordedBy: "record" });
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2, "a typed pass with no run witness does not count");
  r.record([bump, node], undefined, { retained: false });
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2, "a stale run record without its retained witness does not cover a workflow job");
  r.record([bump, node], undefined, { result: "fail" });
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2);
  r.record([bump, node]);
  writeFileSync(path.join(r.git("rev-parse", "--absolute-git-dir"), "fixture-lane-0.log"), "different output");
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(({ name }) => name), ["plugin-version-bump"]);
  r.record([bump, node]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head), []);
  assert.equal(fullCiProblem(r.worktree, r.head), null);
});

test("class B: only a ticketed override for ci lanes that quotes its ruling covers the skip; an undeclared repository is not asked", (t) => {
  const r = ciRepository(t);
  assert.equal(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: ${CI_LANES_OVERRIDE}: "skip the Node suite for this docs-only change" (operator, 2026-12-02)\n` }), null);
  assert.ok(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: ${CI_LANES_OVERRIDE}: ran the focused files\n` }), "an unquoted reason covers nothing");
  assert.ok(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: visual QA: "a ruling"\n` }), "an override for another check covers nothing");
  const undeclared = ciRepository(t, { declared: false });
  assert.deepEqual(unrunCiLanes(undeclared.worktree, undeclared.head), []);
});

test("ISS-15204 cloud workflow credit binds the retained result to the committed workflow source and repository", t => {
  const r = ciRepository(t);
  const repository = "example/fixture";
  r.git("remote", "add", "origin", `https://github.com/${repository}.git`);
  const [job] = r.lanes;
  const workflow = ".github/workflows/ci.yml";
  const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");
  const log = path.join(r.git("rev-parse", "--absolute-git-dir"), "result.log");
  const receiptFile = path.join(path.dirname(log), "cloud-result.json");
  writeFileSync(log, "completed committed workflow\n");
  const gitTree = r.git("rev-parse", "HEAD^{tree}");
  const baseline = {
    commit: r.head, repository,
    provenance: { commit: r.head, origin: `https://github.com/${repository}.git`, gitTree, host: "cloud-1", remote: "true" },
    laneSource: { kind: "github-workflow", path: workflow, commit: r.head,
      sha256: sha256Of(readFileSync(path.join(r.worktree, workflow))) },
    lanes: [{ name: job.name, command: job.command, passed: true, exitCode: 0,
      privateStreams: { stdout: { sha256: sha256Of(readFileSync(log)) } } }],
  };
  function record(result) {
    writeFileSync(receiptFile, JSON.stringify(result));
    r.record([job.command], undefined, {
      retained: false, recordedBy: "record", cloudEvidence: evidenceFingerprint(receiptFile), runLog: evidenceFingerprint(log),
      ranOn: { host: result.provenance.host, repository: result.repository, gitTree: result.provenance.gitTree,
        proofCommit: r.head, lane: job.name, command: job.command, source: "cloud-worker" },
    });
  }
  record(baseline);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(lane => lane.name), ["node-tests"]);
  for (const change of [
    { laneSource: { ...baseline.laneSource, sha256: "f".repeat(64) } },
    { repository: "example/other", provenance: { ...baseline.provenance, origin: "https://github.com/example/other.git" } },
    { provenance: { ...baseline.provenance, gitTree: "f".repeat(40) } },
  ]) {
    record({ ...baseline, ...change });
    assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(lane => lane.name), r.lanes.map(lane => lane.name), JSON.stringify(change));
  }
});

test("class B: the report command writes the lane report pre-pr-lanes.mjs verifies, names each job still to run and warns instead of failing", (t) => {
  const r = ciRepository(t);
  r.record([r.lanes[0].command]);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./full-ci-check.mjs", import.meta.url)), "report", "--worktree", r.worktree], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /^Warning \[CI_LANES_UNPROVEN\]: 1 CI lanes have no witnessed passing run: node-tests for [0-9a-f]{40}\./m);
  assert.match(run.stdout, /^UNRUN node-tests$/m);
  assert.doesNotMatch(run.stdout, /UNRUN plugin-version-bump/);
  const report = JSON.parse(readFileSync(/^REPORT (.+)$/m.exec(run.stdout)[1], "utf8"));
  assert.deepEqual(repositoryLaneReportProblems(report, r.worktree, r.head), []);
});

test("advancing main and a same-tree merge preserve witnessed lanes for the original inputs", (t) => {
  const r = ciRepository(t);
  const commands = r.lanes.map(({ command }) => command);
  r.record(commands);
  const base = r.git("rev-parse", "main");
  const upstream = r.git("commit-tree", r.git("rev-parse", "main^{tree}"), "-p", base, "-m", "later main");
  r.git("update-ref", "refs/remotes/origin/main", upstream);
  assert.equal(fullCiProblem(r.worktree, r.head), null);
  r.git("merge", "--no-edit", upstream);
  const merged = r.git("rev-parse", "HEAD");
  assert.equal(r.git("rev-parse", "HEAD^{tree}"), r.git("rev-parse", `${r.head}^{tree}`));
  assert.equal(fullCiProblem(r.worktree, merged), null);
  r.git("commit", "--allow-empty", "-qm", "new session commit");
  assert.match(fullCiProblem(r.worktree, r.git("rev-parse", "HEAD")) ?? "", /2 have no witnessed passing run/);
});

test("non-Bitbucket origins keep the same workflow receipts and report", (t) => {
  const r = ciRepository(t);
  r.record(r.lanes.map(({ command }) => command));
  const report = () => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("./full-ci-check.mjs", import.meta.url)), "report", "--worktree", r.worktree], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const expected = report();
  r.git("remote", "add", "origin", "/srv/git/service-a.git");
  for (const origin of ["/srv/git/service-a.git", "git@my-ssh-alias:example-workspace/service-a.git",
    "ssh://git@ssh.github.com:443/example-workspace/service-a.git", "ssh://git@github.com:22/example-workspace/service-a.git",
    "https://git.example.org/example-workspace/service-a.git", "not a URL", "https://bitbucket.org.example.org/service-a"]) {
    r.git("remote", "set-url", "origin", origin);
    assert.equal(fullCiProblem(r.worktree, r.head), null, origin);
    assert.equal(report(), expected, origin);
  }
});

test("a Bitbucket pipeline checks the unchanged PR head after main advances", (t) => {
  const r = ciRepository(t, { declared: false });
  const main = r.git("rev-parse", "main");
  r.git("remote", "add", "origin", "git@ssh.bitbucket.org:example-workspace/service-a.git");
  writeFileSync(path.join(r.worktree, "bitbucket-pipelines.yml"), "pipelines:\n  default:\n    - step:\n        script: [npm test]\n");
  r.git("add", "bitbucket-pipelines.yml");
  r.git("commit", "-qm", "declare a pipeline");
  const head = r.git("rev-parse", "HEAD");
  const upstream = r.git("commit-tree", r.git("rev-parse", "main^{tree}"), "-p", main, "-m", "later main");
  r.git("update-ref", "refs/remotes/origin/main", upstream);
  const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = path.dirname(path.join(r.worktree, "bin", "bkt"));
  mkdirSync(bin);
  writeFileSync(path.join(bin, "bkt"), `#!/bin/sh
case "$1 $2" in
  "auth status") printf '%s\\n' '{"hosts":[{"kind":"cloud","base_url":"https://api.bitbucket.org","key":"fixture"}],"contexts":[{"host":"fixture","name":"fixture","workspace":"example-workspace"}]}' ;;
  api*) printf '%s\\n' '{"values":[]}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./full-ci-check.mjs", import.meta.url)), "report", "--worktree", r.worktree],
    { encoding: "utf8", env: { ...process.env, PATH: [bin, path.dirname(gitPath)].join(path.delimiter) } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`UNRUN Bitbucket Pipelines needs passing runs at ${head.slice(0, 12)}`));
  assert.match(run.stderr, /^Warning \[CI_LANES_UNPROVEN\]: .*Bitbucket Pipelines needs passing runs/m);
});

test("the committed workspace maps the diff to every touched package and its declared tiers", (t) => {
  const r = ciRepository(t, { declared: false });
  const write = (file, text) => {
    const dest = path.join(r.worktree, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  write("pnpm-workspace.yaml", "packages: ['apps/*', '!apps/excluded', 'tools']\n");
  write("turbo.json", '{"tasks":{"test":{}}}\n');
  for (const name of ["api", "app", "excluded", "unaffected"]) {
    write(`apps/${name}/package.json`, JSON.stringify({ name, scripts: { test: "vitest run", "test:compatibility": "vitest run --config compat.mts" } }));
  }
  write("tools/package.json", JSON.stringify({ name: "@repo/tools", scripts: { test: "node --test" } }));
  r.git("add", ".");
  r.git("commit", "-qm", "declare workspace packages");
  r.git("update-ref", "refs/remotes/origin/main", r.git("rev-parse", "HEAD"));
  for (const file of ["apps/api/source.ts", "apps/app/source.ts", "apps/excluded/source.ts", "tools/source.ts"]) write(file, "export {};\n");
  r.git("add", ".");
  r.git("commit", "-qm", "change multiple packages");
  const requirements = packageLaneRequirements(r.worktree, r.git("rev-parse", "HEAD"));
  assert.deepEqual(requirements.lanes.map(({ command }) => command), [
    "pnpm turbo run test --filter=api --force",
    "pnpm --filter=api test:compatibility",
    "pnpm turbo run test --filter=app --force",
    "pnpm --filter=app test:compatibility",
    "pnpm turbo run test --filter=@repo/tools --force",
  ]);
});

test("package lanes compare against the repository's fetched trunk", (t) => {
  const r = ciRepository(t, { declared: false });
  writeFileSync(path.join(r.worktree, "pnpm-workspace.yaml"), "packages: ['packages/*']\n");
  writeFileSync(path.join(r.worktree, "turbo.json"), '{"tasks":{"test":{}}}');
  r.git("add", ".");
  r.git("commit", "-qm", "workspace setup");
  r.git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  r.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(packageLaneRequirements(r.worktree, r.git("rev-parse", "HEAD")), { lanes: [] });
});
