import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkflowLane } from "../../../lib/vibe/scripts/cloud-workflow-runner.mjs";
import { workflowLaneDefinitions } from "../../../lib/vibe/scripts/workflow-lane-definitions.mjs";
import { replayWorkflowLane } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";
import { fixture as fleetFixture, remoteConfig } from "../../fleet-orchestrator/scripts/fleet-test-support.mjs";
import { git, makeHome } from "./test-fixtures.mjs";
import { validationCommandKey, validationReceiptName } from "../../../lib/vibe/scripts/cloud-receipts.mjs";
import { cloudStepAlias } from "./lane-cloud-receipt.mjs";

const SCRIPT = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
const TIMEOUT = { timeout: 120_000 };
const NODE_MAJOR = process.versions.node.split(".")[0];

test("ISS-15803 the committed CI integration step maps only its declared cloud equivalent", t => {
  const step = "pnpm --filter=api test:integration";
  const cloudCommand = "pnpm --filter api test:integration:cloud";
  const repo = workflowRepo(t, undefined, step);
  const aliases = [{ workflow: ".github/workflows/ci.yml", step, cloudCommand }];
  assert.equal(cloudStepAlias(repo.worktree, repo.head, step, aliases), cloudCommand);
  assert.equal(cloudStepAlias(repo.worktree, repo.head, "pnpm --filter=api test:compatibility", aliases), null);
  const compound = workflowRepo(t, undefined, step + "\npnpm --filter=api test:compatibility");
  assert.throws(() => cloudStepAlias(compound.worktree, compound.head, step, aliases), /exact committed CI step/);
});
test("AC-018 pre-PR lanes records the exact declared workflow recipe for non-pnpm CI", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-workflow-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  git(worktree, ["remote", "add", "origin", "https://github.com/acme/widgets.git"], home);
  const workflow = ".github/workflows/ci.yml";
  const workflowText = JSON.stringify({ on: "push", jobs: { python: { "runs-on": "ubuntu-latest",
    steps: [{ run: "uv run pytest -q" }] } } });
  mkdirSync(path.join(worktree, path.dirname(workflow)), { recursive: true });
  writeFileSync(path.join(worktree, workflow), workflowText);
  writeFileSync(path.join(worktree, "vibe-handoff-paths.json"), JSON.stringify({ laneSource: { kind: "github-workflow", path: workflow } }));
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "workflow"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const reportFile = path.join(root, "lanes.json");
  const matches = workflowLaneDefinitions(workflowText).map(({ name, command }) => ({ name, command }));
  assert.match(matches[0].command, /uv run pytest -q/);
  const report = { source: { kind: "github-workflow", path: workflow, commit: head,
    sha256: createHash("sha256").update(workflowText).digest("hex") }, matches };
  writeFileSync(reportFile, JSON.stringify(report));
  const run = (action, ...args) => spawnSync(process.execPath, [SCRIPT, action, "--worktree", worktree, "--report", reportFile, ...args], {
    cwd: worktree, env: { ...process.env, HOME: home, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" }, encoding: "utf8",
  });
  const needed = run("check");
  assert.equal(needed.status, 1, needed.stderr);
  assert.ok(needed.stdout.includes(`MISSING-LANE ${matches[0].command}`));
  const triedShell = run("run", "--head", head, "--command", matches[0].command);
  assert.equal(triedShell.status, 2, triedShell.stderr);
  assert.match(triedShell.stderr, /workflow recipe is a CI lane identity/);
  const cloudResult = path.join(root, "cloud-result.json");
  writeFileSync(cloudResult, JSON.stringify({ commit: head, repository: "acme/widgets",
    provenance: { host: "claude-cloud-1", remote: "true", origin: "https://github.com/acme/widgets.git", commit: head },
    laneSource: report.source,
    lanes: [{ name: "python", command: matches[0].command, exitCode: 0, passed: true }] }));
  const wrongRepo = path.join(root, "wrong-repo.json");
  writeFileSync(wrongRepo, readFileSync(cloudResult, "utf8").replaceAll("acme/widgets", "elsewhere/repo"));
  const refusedCloud = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", wrongRepo);
  assert.equal(refusedCloud.status, 2, refusedCloud.stderr);
  assert.match(refusedCloud.stderr, /repository differs/);
  const cloudLog = path.join(root, "cloud-python.log");
  writeFileSync(cloudLog, "uv run pytest -q\n1 passed\n");
  const cloudTree = git(worktree, ["rev-parse", "HEAD^{tree}"], home);
  const cloudManifest = JSON.parse(readFileSync(cloudResult, "utf8"));
  cloudManifest.provenance.gitTree = cloudTree;
  cloudManifest.lanes[0].privateStreams = { stdout: { sha256: createHash("sha256").update(readFileSync(cloudLog)).digest("hex") } };
  writeFileSync(cloudResult, JSON.stringify(cloudManifest));
  const noLog = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", cloudResult);
  assert.equal(noLog.status, 2, "AC-5: a cloud pass with no run log is refused");
  assert.match(noLog.stderr, /needs --run-log/);
  const requestDigest = "1".repeat(64);
  const sessionId = "cse_fixture";
  const receipt = path.join(worktree, ".git", validationReceiptName(head, requestDigest));
  const local = { commit: head, status: "completed", requestDigest, sessionId, outcomeTransport: "machine-v2",
    laneKeys: [validationCommandKey(matches[0].command)], validationReport: cloudManifest };
  writeFileSync(receipt, JSON.stringify(local));
  writeFileSync(cloudResult, JSON.stringify({ ...cloudManifest, provider: "claude", sessionId, receipt,
    lanes: cloudManifest.lanes.map(lane => ({ ...lane, ranOn: "claude-cloud" })) }));
  const privateLog = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", cloudResult);
  assert.equal(privateLog.status, 0, privateLog.stderr);
  assert.equal(run("check").status, 0);
  writeFileSync(receipt, JSON.stringify({ ...local, sessionId: "cse_wrong" }));
  assert.match(run("check").stdout, /^WITNESS-MISMATCH-LANE /m);
  writeFileSync(cloudResult, JSON.stringify(cloudManifest));
  // AC-5: the cloud lane's retained output stream is its run log (retarget: the record now needs --run-log).
  const recorded = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", cloudResult, "--run-log", cloudLog);
  assert.equal(recorded.status, 0, recorded.stderr);
  const evidence = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"))[0];
  assert.deepEqual({ host: evidence.ranOn.host, repository: evidence.ranOn.repository, proofCommit: evidence.ranOn.proofCommit,
    lane: evidence.ranOn.lane, source: evidence.ranOn.source }, {
    host: "claude-cloud-1", repository: "acme/widgets", proofCommit: head, lane: "python", source: "cloud-worker",
  });
  assert.equal(run("check").status, 0);
  cloudManifest.provenance.gitTree = "0".repeat(40);
  writeFileSync(cloudResult, JSON.stringify(cloudManifest));
  const wrongTree = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", cloudResult, "--run-log", cloudLog);
  assert.equal(wrongTree.status, 2);
  assert.match(wrongTree.stderr, /tree differs/);
  assert.match(run("check").stdout, /^WITNESS-MISMATCH-LANE /m);
  cloudManifest.provenance.gitTree = cloudTree;
  writeFileSync(cloudResult, JSON.stringify(cloudManifest));
  const unrelatedLog = path.join(root, "unrelated.log");
  writeFileSync(unrelatedLog, "unrelated output\n");
  const wrongLog = run("record", "--head", head, "--command", matches[0].command, "--result", "pass", "--cloud-result", cloudResult, "--run-log", unrelatedLog);
  assert.equal(wrongLog.status, 2);
  assert.match(wrongLog.stderr, /log differs/);
  writeFileSync(reportFile, JSON.stringify({ ...report, matches: [{ name: "python", command: "uv run pytest -q" }] }));
  const tampered = run("check");
  assert.equal(tampered.status, 2, tampered.stderr);
  assert.match(tampered.stderr, /every exact workflow job\/matrix recipe/);
});

test("pre-PR checks advise on unfiltered workflow steps outside the lane report", t => {
  const { worktree, home, report } = workflowRepo(t, undefined, "uv run pytest -q");
  const definition = JSON.parse(readFileSync(report, "utf8"));
  writeFileSync(path.join(worktree, "vibe-handoff-paths.json"),
    JSON.stringify({ laneSource: { kind: "github-workflow", path: definition.source.path } }));
  writeFileSync(path.join(worktree, ".github/workflows/smoke.yml"), `on:
  pull_request:
    types: [opened, synchronize, reopened]
jobs:
  smoke:
    runs-on: ubuntu-latest
    steps:
      - run: |
          node scripts/check-migration.js
          node scripts/check-index.js
`);
  writeFileSync(path.join(worktree, ".github/workflows/deploy.yml"), `on: push
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: node deploy.js
`);
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "configure alternate PR workflows"], home);
  const base = git(worktree, ["rev-parse", "HEAD"], home);
  writeFileSync(path.join(worktree, "migration.sql"), "CREATE INDEX sample ON records (id);\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "migration"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  definition.source.commit = head;
  writeFileSync(report, JSON.stringify(definition));
  const result = spawnSync(process.execPath, [SCRIPT, "check", "--worktree", worktree, "--base", base, "--report", report], {
    cwd: worktree, env: { ...process.env, HOME: home, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" }, encoding: "utf8",
  });
  const withoutDiff = spawnSync(process.execPath, [SCRIPT, "check", "--worktree", worktree, "--base", head, "--report", report], {
    cwd: worktree, env: { ...process.env, HOME: home, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" }, encoding: "utf8",
  });
  assert.equal(result.status, withoutDiff.status, result.stderr);
  assert.match(result.stderr, /PR_WORKFLOW_CHECKS_UNVERIFIED/);
  assert.match(result.stderr, /smoke\.yml job smoke.*node scripts\/check-migration\.js.*node scripts\/check-index\.js/);
  assert.doesNotMatch(result.stderr, /ci\.yml|deploy\.yml/);
  assert.doesNotMatch(withoutDiff.stderr, /PR_WORKFLOW_CHECKS_UNVERIFIED/);
  const metadata = git(worktree, ["rev-parse", "--absolute-git-dir"], home);
  assert.match(readFileSync(path.join(metadata, "vibe-policy-advisories.jsonl"), "utf8"), /PR_WORKFLOW_CHECKS_UNVERIFIED/);
});

/** A committed repository whose workflow job writes what its environment saw to `out`, and its JSON lane report. */
function workflowRepo(t, out, step = `printf '%s\\n' "CI=$CI" "JOB=$JOB_VAR" "WORKFLOW=$WORKFLOW_VAR" "AGENT=\${CLAUDECODE-unset}" "NODE=$(node --version)" "PYTHON=$UV_PYTHON" "UV=$(uv --version)" > ${JSON.stringify(out)}`) {
  const { root, home, cleanup } = makeHome("vibe-workflow-replay-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=iss-42", worktree], home);
  git(worktree, ["remote", "add", "origin", "https://github.com/acme/widgets.git"], home);
  const workflow = ".github/workflows/ci.yml";
  const workflowText = JSON.stringify({ on: "pull_request", env: { WORKFLOW_VAR: "from-workflow" }, jobs: { unit: { "runs-on": "ubuntu-latest",
    env: { JOB_VAR: "from-job" }, steps: [
      { uses: "actions/setup-node@v4", with: { "node-version": NODE_MAJOR } },
      { uses: "astral-sh/setup-uv@v6", with: { "python-version": "3.13" } },
      { run: step },
    ] } } });
  mkdirSync(path.join(worktree, path.dirname(workflow)), { recursive: true });
  writeFileSync(path.join(worktree, workflow), workflowText);
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "workflow"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const matches = workflowLaneDefinitions(workflowText).map(({ name, command }) => ({ name, command }));
  const report = path.join(root, "lanes.json");
  writeFileSync(report, JSON.stringify({ source: { kind: "github-workflow", path: workflow, commit: head,
    sha256: createHash("sha256").update(workflowText).digest("hex") }, matches }));
  return { root, home, worktree, head, report, recipe: matches[0].command };
}

/** The fleet fixture with a remote host config, its node shim running the replay entry with real Node. */
function remoteFleet(t) {
  const f = fleetFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(path.join(f.orch, "config.env"), remoteConfig(f.root));
  const shim = path.join(f.root, "bin", "node");
  writeFileSync(shim, readFileSync(shim, "utf8").replace("#!/usr/bin/env bash\n",
    `#!/usr/bin/env bash\nif [[ "$1" == *workflow-lane-replay.mjs || "$1" == *lane-run-witness.mjs || "$1" == *pre-pr-lanes.mjs ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\n`));
  writeFileSync(path.join(f.root, "bin", "uv"), "#!/bin/sh\nprintf 'fixture uv\\n'\n", { mode: 0o755 });
  return f;
}

function runRemote(repo, f, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, "run", "--worktree", repo.worktree, "--head", repo.head, "--command", repo.recipe, "--report", repo.report,
    "--fleet-where", "remote", "--fleet-orch", f.orch, "--fleet-owner", "w1"], { encoding: "utf8", timeout: 110_000,
    env: { ...process.env, ...f.bound, HOME: repo.home, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CLAUDECODE: "1",
      PATH: [f.bound.PATH, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), SLOT_LOCK_DIR: path.join(f.root, "locks"), ...env } });
}

const records = (repo) => {
  const file = path.join(repo.worktree, ".git", "vibe-lane-results.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
};

function check(repo) {
  return spawnSync(process.execPath, [SCRIPT, "check", "--worktree", repo.worktree, "--report", repo.report], { encoding: "utf8",
    env: { ...process.env, HOME: repo.home, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
}

test("AC-11 AC-12 run --fleet-where remote replays a workflow-recipe lane's job on the heavy host with the job's environment and records it", TIMEOUT, (t) => {
  const f = remoteFleet(t);
  const out = path.join(f.root, "job-environment.txt");
  const repo = workflowRepo(t, out);
  const missing = check(repo);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /MISSING-LANE .*run --background --fleet-where remote/);
  const result = runRemote(repo, f);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(existsSync(path.join(f.root, "ssh-args")), "the job ran through the remote route");
  assert.deepEqual(readFileSync(out, "utf8").trim().split("\n"),
    ["CI=true", "JOB=from-job", "WORKFLOW=from-workflow", "AGENT=unset", `NODE=v${process.versions.node}`, "PYTHON=3.13", "UV=fixture uv"]);
  const [record] = records(repo);
  assert.deepEqual({ command: record.command, result: record.result, fleet: record.fleet },
    { command: repo.recipe, result: "pass", fleet: { where: "remote", owner: "w1", head: repo.head, replay: "workflow-job" } });
  const witness = JSON.parse(readFileSync(record.witness.path, "utf8"));
  assert.equal(witness.head, repo.head);
  assert.equal(witness.gitTree, git(repo.worktree, ["rev-parse", "HEAD^{tree}"], repo.home).trim());
  assert.equal(witness.command, repo.recipe);
  assert.deepEqual([witness.environment.CI, witness.environment.JOB_VAR, witness.environment.WORKFLOW_VAR], ["true", "from-job", "from-workflow"]);
  assert.match(readFileSync(witness.log.path, "utf8"), /CLOUD_WORKFLOW_STEP /);
  const passed = check(repo);
  assert.equal(passed.status, 0, passed.stdout);
  writeFileSync(witness.log.path, "changed\n");
  assert.match(check(repo).stdout, /WITNESS-MISMATCH-LANE /);
});

test("AC-11 a remote plugin version mismatch refuses before the workflow job starts", TIMEOUT, (t) => {
  const f = remoteFleet(t);
  const out = path.join(f.root, "job-environment.txt");
  const repo = workflowRepo(t, out);
  const root = path.join(f.root, "outdated-plugin");
  const manifest = path.join(root, ".codex-plugin");
  mkdirSync(manifest, { recursive: true });
  writeFileSync(path.join(manifest, "plugin.json"), JSON.stringify({ version: "0.0.1" }));

  const refused = runRemote(repo, f, { FAKE_REMOTE_PLUGIN_ROOT: root });
  assert.equal(refused.status, 78, `${refused.stdout}\n${refused.stderr}`);
  assert.match(refused.stderr, /remote vibe plugin is missing or not version/);
  assert.equal(existsSync(out), false);
  assert.equal(records(repo).some(({ result }) => result === "fail"), false);
});

test("a replayed job returning a reserved exit still records fail, and local workflow replay is refused", TIMEOUT, (t) => {
  const f = remoteFleet(t);
  const repo = workflowRepo(t, "", "exit 78");
  const failed = runRemote(repo, f);
  assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
  assert.deepEqual(records(repo).map((record) => record.result), ["fail"]);
  const local = spawnSync(process.execPath, [SCRIPT, "run", "--worktree", repo.worktree, "--head", repo.head, "--command", repo.recipe, "--report", repo.report],
    { encoding: "utf8", env: { ...process.env, HOME: repo.home, FLEET_HOME: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
  assert.equal(local.status, 2);
  assert.match(local.stderr, /workflow recipe is a CI lane identity\. Replay its job on the heavy host with run --fleet-where remote/);
});

test("AC-11 the replay refuses a worktree at another commit before any step runs", (t) => {
  const repo = workflowRepo(t, "");
  let ran = false;
  const outcome = replayWorkflowLane(repo.worktree, "0".repeat(40), Buffer.from(repo.recipe).toString("base64url"), { run: () => { ran = true; return { exitCode: 0 }; } });
  assert.equal(ran, false);
  assert.equal(outcome.exitCode, 78);
  assert.match(outcome.notRun, /is not the lane commit 0{40}/);
  const same = replayWorkflowLane(repo.worktree, repo.head, Buffer.from(repo.recipe).toString("base64url"), { run: ({ definition }) => ({ exitCode: definition.job.steps.length }) });
  assert.deepEqual(same, { exitCode: 3 }, "the recipe's job reaches the runner at the lane commit");
});

test("the replay runs each job under its own time limit, one over the cloud host's lane limit included", TIMEOUT, (t) => {
  const repo = workflowRepo(t, "");
  const replay = (job) => {
    const logged = t.mock.method(process.stdout, "write", () => true);
    try {
      const outcome = replayWorkflowLane(repo.worktree, repo.head, Buffer.from(JSON.stringify({ workflow: {}, job: { ...job, steps: [{ run: "true" }] } })).toString("base64url"));
      const line = logged.mock.calls.map((call) => String(call.arguments[0])).find((text) => text.startsWith("CLOUD_WORKFLOW_LANE ")) ?? "{}";
      return { ...outcome, limitMinutes: JSON.parse(line.slice(line.indexOf("{"))).limitMinutes };
    } finally { logged.mock.restore(); }
  };
  assert.deepEqual(replay({ "timeout-minutes": 40 }), { exitCode: 0, limitMinutes: 40 });
  assert.deepEqual(replay({ "timeout-minutes": 10 }), { exitCode: 0, limitMinutes: 10 });
  assert.deepEqual(replay({}), { exitCode: 0, limitMinutes: 15 });
});

test("a replayed step fetches from the worktree whatever its origin, and a cloud lane's clone keeps the worktree's origin", TIMEOUT, (t) => {
  t.mock.method(process.stdout, "write", () => true);
  const repo = workflowRepo(t, "");
  git(repo.worktree, ["branch", "main"], repo.home);
  const seen = path.join(repo.root, "origin.txt");
  const definition = { workflow: {}, job: { env: { GIT_SSH_COMMAND: "false" }, steps: [{ run: `git remote get-url origin > ${JSON.stringify(seen)}; git fetch --no-tags origin main` }] } };
  for (const origin of ["https://127.0.0.1:1/acme/widgets.git", "git@github.invalid:acme/widgets.git"]) {
    git(repo.worktree, ["remote", "set-url", "origin", origin], repo.home);
    const replayed = replayWorkflowLane(repo.worktree, repo.head, Buffer.from(JSON.stringify(definition)).toString("base64url"));
    assert.deepEqual([replayed, readFileSync(seen, "utf8").trim()], [{ exitCode: 0 }, repo.worktree], origin);
    const work = path.join(repo.root, `cloud-${origin.length}`);
    mkdirSync(work, { mode: 0o711 });
    const cloud = runWorkflowLane({ checkout: repo.worktree, commit: repo.head, definition, work, base: "main" });
    assert.deepEqual([cloud.exitCode, readFileSync(seen, "utf8").trim()], [128, origin], origin);
  }
});

test("ISS-15204 remote package recipes keep witnesses and opaque heavy commands do not claim a lane", TIMEOUT, (t) => {
  const f = remoteFleet(t);
  const repo = workflowRepo(t, path.join(f.root, "unused.txt"));
  const command = "pnpm turbo run test --filter=api --force";
  writeFileSync(repo.report, `    ${command}\n`);
  writeFileSync(path.join(f.root, "bin", "pnpm"), "#!/bin/sh\nprintf 'ran the exact package test\\n'\n", { mode: 0o755 });
  const result = runRemote({ ...repo, recipe: command }, f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [record] = records(repo);
  assert.equal(record.command, command);
  assert.equal(record.result, "pass");
  const witness = JSON.parse(readFileSync(record.witness.path, "utf8"));
  assert.equal(witness.head, repo.head);
  assert.match(readFileSync(witness.log.path, "utf8"), /ran the exact package test/);
  const direct = f.run(["remote", "slot", "heavy", "w1", repo.worktree, ...command.split(" ")],
    { HOME: repo.home, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "" });
  assert.equal(direct.status, 0, direct.stdout + direct.stderr);
  assert.equal(records(repo)[0].witness.path, record.witness.path);
});
