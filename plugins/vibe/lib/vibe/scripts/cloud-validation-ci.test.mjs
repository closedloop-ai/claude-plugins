import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { validationLanes } from "./cloud-worker.mjs";
import { directValidationLanes } from "./cloud-check-command.mjs";
import { executeCloudValidation } from "./cloud-validation-environment.mjs";
import { cloudHostInstruction } from "./cloud-validation-environment.mjs";
import { routeArgv, runCloudHostPlan, writeHostLaneFiles } from "./cloud-validation-host.mjs";
import { workflowSuiteSteps } from "./workflow-lane-definitions.mjs";
import { ciSecretRedactor } from "./cloud-redaction.mjs";

const workflow = ".github/workflows/integration.yml";
const integration = {
  name: "integration",
  command: "pnpm --filter api test:integration",
};
const ci = `on: pull_request
jobs:
  api-db:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        ports: ["5432:5432"]
    steps:
      - run: pnpm --filter=api test:integration
        env:
          DATABASE_URL: postgresql://test:private-fixture-password@localhost:5432/test
      - run: pnpm --filter=api test:unit
`;

test("service-backed steps without a managed runtime name the exact CI route", t => {
  const f = makeHome("cloud-ci-services-");
  t.after(f.cleanup);
  const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout"), files: { [workflow]: ci } });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  for (const request of [
    { worktree, commit, lanes: [integration] },
    { worktree, commit, lanes: [{ name: "api-db" }], laneSource: {
      kind: "github-workflow", path: workflow, commit, sha256: createHash("sha256").update(ci).digest("hex"),
    } },
  ]) {
    const { warning } = validationLanes(request).lanes.at(-1);
    assert.equal(warning.code, "CLOUD_CI_SERVICES_UNAVAILABLE");
    assert.equal(warning.command, `GitHub Actions workflow ${workflow}, job api-db, at the validation commit`);
    assert.doesNotMatch(JSON.stringify(warning), /private-fixture-password|\bL2\b/);
  }
  const ordinary = validationLanes({ worktree, commit, lanes: [{ name: "unit", command: "pnpm --filter api test:unit" }] });
  assert.equal(ordinary.lanes.at(-1).name, "unit");
  assert.equal(ordinary.lanes.at(-1).warning, undefined);
});

test("a service-backed CI step runs as the provider's cloud equivalent while that exact step is committed", t => {
  const f = makeHome("cloud-ci-alias-");
  t.after(f.cleanup);
  const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout"), files: { [workflow]: ci } });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const readCommitted = (file) => git(worktree, ["show", `${commit}:${file}`], f.home);
  const step = "pnpm --filter=api test:integration";
  const cloudCommand = "pnpm --filter api test:integration:cloud";
  const lanes = (aliases, command = step) => directValidationLanes({ worktree, commit, lanes: [{ name: "integration", command }] },
    { readCommitted, currentHead: () => commit, aliases });
  assert.deepEqual(lanes([{ workflow, step, cloudCommand }]), [{ name: "integration", command: cloudCommand }]);
  assert.deepEqual(lanes([{ workflow, step, cloudCommand }], "pnpm --filter api test:integration"), [{ name: "integration", command: cloudCommand }],
    "the requested command matches the step by its argv, not its spelling");
  const stale = lanes([{ workflow, step: "pnpm --filter=api test:integration --shard=1", cloudCommand }]);
  assert.equal(stale[0].command, step);
  assert.equal(stale[0].warning.code, "CLOUD_CI_SERVICES_UNAVAILABLE");
  const missing = lanes([{ workflow: ".github/workflows/absent.yml", step, cloudCommand }]);
  assert.equal(missing[0].command, step);
  assert.equal(missing[0].warning.code, "CLOUD_CI_SERVICES_UNAVAILABLE");
});

test("broad direct Node suites carry an advisory even when sharded", () => {
  for (const command of [
    "node --test", "node --test --test-reporter spec",
    "node --test --test-shard=1/3 --test-reporter=spec plugins/**/*.test.{mjs,cjs,js}",
  ]) {
    const [lane] = validationLanes({ lanes: [{ name: "node-suite", command }] }).lanes;
    assert.equal(lane.warning.code, "CLOUD_NODE_SUITE_ROUTED");
    assert.equal(lane.warning.command, "fleet.sh remote slot heavy");
    assert.equal(lane.command, command);
    assert.equal(routeArgv(command)[0], "node");
  }
});

for (const allAdvised of [false, true]) {
  test(`cloud dispatch and receipt retain ${allAdvised ? "all advised lanes" : "two ordinary lanes alongside an advised lane"}`, async t => {
    const f = makeHome("cloud-warning-dispatch-");
    t.after(f.cleanup);
    const bin = path.join(f.root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "ps"), '#!/bin/sh\nprintf "fixture process %s\\n" "$4"\n', { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    t.after(() => { process.env.PATH = oldPath; });
    const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout") });
    const requested = [
      { name: "suite", command: "node --test" },
      { name: "first", command: allAdvised ? "node --test src" : "node --version" },
      { name: "second", command: allAdvised ? "node --test lib" : "node --test unit.test.mjs" },
    ];
    const { lanes } = validationLanes({ lanes: requested });
    const alerts = [];
    const file = path.join(f.root, "receipt.json");
    const env = { id: "fixture-env" };
    let dispatched = [];
    const result = await executeCloudValidation({ file, digest: "fixture-digest", request: { commit: "a".repeat(40), worktree },
      env, lanes, laneKeys: lanes.map(({ name }) => name), home: f.home, ledger: () => ({}), timeoutMs: 5000,
      alert: line => alerts.push(line), start: async () => {
        dispatched = lanes.map(({ command }) => command);
        return { status: "running", sessionId: "test-run", environment: env };
      },
      poll: async run => ({ ...run, status: "completed" }), mark: () => {},
      parse: () => ({ passed: true, lanes: lanes.map(({ name }) => ({ name, exitCode: 0 })) }), onReport: () => {},
    });
    assert.deepEqual(dispatched, requested.map(({ command }) => command));
    assert.equal(result.passed, true);
    const records = alerts.filter(line => line.startsWith("VIBE_POLICY_ADVISORY "));
    assert.equal(records.length, allAdvised ? 3 : 1);
    assert.match(alerts[0], /Warning \[CLOUD_NODE_SUITE_ROUTED\].*suite.*fleet\.sh remote slot heavy/);
    assert.deepEqual(result.lanes.map(({ exitCode }) => exitCode), [0, 0, 0]);
    assert.equal(result.lanes.filter(({ warning }) => warning).length, records.length);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(saved.laneWarnings, result.laneWarnings);
    assert.deepEqual(saved.validationReport.lanes[0].warning, result.lanes[0].warning);
  });
}

const realShape = `on: pull_request
env: { CI: "1", TARGET: workflow }
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm check:source-gates
  api-db:
    runs-on: ubuntu-latest
    if: \${{ !cancelled() && needs.changes.outputs.integration == 'true' }}
    outputs:
      result: \${{ steps.record.outputs.result }}
    strategy:
      matrix:
        shard: [1, 2]
    env: { TARGET: job, NODE_ENV: test, CI_ZERO: "0", FEATURE: true }
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: private-fixture-password
          OPTIONAL_SERVICE_TOKEN: \${{ secrets.IGNORED_SERVICE_VALUE }}
        ports: ["5432:5432"]
        options: --health-cmd pg_isready --health-interval 10s --health-retries 5
      redis:
        image: redis:7
        ports: ["6379:6379"]
        options: --health-cmd "redis-cli ping" --health-timeout=5s
    steps:
      - uses: ./.github/actions/setup-pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm prisma generate
        working-directory: packages/database
      - run: pnpm prisma migrate deploy
        working-directory: packages/database
      - run: pnpm --filter=api test:integration
        shell: bash scripts/test-step.sh bash -e {0}
        if: \${{ matrix.shard == 1 }}
        env:
          TARGET: step
          DATABASE_URL: postgresql://test:private-fixture-password@localhost:5432/test
          API_TOKEN: \${{ secrets.PRIVATE_FIXTURE }}
      - name: Unrelated dynamic step
        run: pnpm unrelated
        env:
          OTHER_ENV: \${{ vars.OTHER_FIXTURE }}
      - run: pnpm --filter=api test:unit
`;

function ciFixture(t, source = realShape) {
  const f = makeHome("cloud-ci-runtime-");
  t.after(f.cleanup);
  const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout"),
    files: { [workflow]: source, "packages/database/package.json": "{}", "scripts/test-step.sh": "#!/bin/bash\nexec \"$@\"\n" } });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const tool = { commit, ref: "refs/heads/main" };
  const resolve = (lanes, runtimeTool = tool) => directValidationLanes({ worktree, commit, runtimeTool, lanes }, {
    aliases: [], readCommitted: file => readFileSync(path.join(worktree, file), "utf8"),
  });
  return { ...f, worktree, commit, tool, resolve };
}

test("ISS-15845 a requested step uses its services and preparation in a workflow with GitHub-only fields", t => {
  const { root, worktree, commit, tool, resolve } = ciFixture(t);
  const [lane] = resolve([integration]);
  assert.ok(lane.ciRuntime);
  assert.equal(lane.warning.code, "CLOUD_CI_ENV_OMITTED");
  assert.match(lane.warning.reason, /API_TOKEN.*OPTIONAL_SERVICE_TOKEN/);
  assert.doesNotMatch(JSON.stringify(lane.warning), /PRIVATE_FIXTURE|IGNORED_SERVICE_VALUE|OTHER_ENV|private-fixture-password/);
  const brief = cloudHostInstruction({ tool, affected: [], ciRuntime: true }, { lanes: [lane], commit });
  assert.match(brief, /workflow-lane-definitions\.mjs/);
  assert.match(brief, /ciRuntime/);
  assert.doesNotMatch(brief, /private-fixture-password|DATABASE_URL|TARGET/);
  const operations = [];
  const result = runCloudHostPlan({ checkout: worktree, directory: root, lanes: [lane], uid: 1000, gid: 1000, workflowSuiteSteps,
    run(program, args, options) {
      const suite = program === "bash" && args[0] === path.join(worktree, "scripts/test-step.sh");
      operations.push(suite ? ["ci-shell", args[1]] : [program, program === "bash" ? args.at(-1) : args[0]]);
      if (program === "docker" && args[0] === "inspect") return { exitCode: 0, stdoutTail: "healthy" };
      if (program === "docker" && args[0] === "run") {
        const database = args.at(-1) === "postgres:16";
        assert.ok(args.includes(database ? "127.0.0.1:5432:5432/tcp" : "127.0.0.1:6379:6379/tcp"));
        assert.equal(args[args.indexOf("--health-cmd") + 1], database ? "pg_isready" : "redis-cli ping");
        assert.doesNotMatch(args.join(" "), /private-fixture-password/);
        const secrets = readFileSync(args[args.indexOf("--env-file") + 1], "utf8");
        assert.equal(secrets, database ? "POSTGRES_PASSWORD=private-fixture-password\n" : "");
      }
      if (program === "bash" && !suite) assert.equal(options.cwd, path.join(worktree, "packages/database"));
      if (suite) {
        assert.match(args.at(-1), /exec .*pnpm.*--filter.*api.*test:integration/);
        assert.equal(options.env.CI, "1");
        assert.equal(options.env.TARGET, "step");
        assert.equal(options.env.API_TOKEN, undefined);
        assert.equal(options.env.DATABASE_URL, "postgresql://test:private-fixture-password@localhost:5432/test");
        assert.equal(options.uid, 1000);
      }
      return { exitCode: 0, stdoutTail: suite ? "test: 1 passed, 0 failed; true private-fixture-password" : "", stderrTail: "" };
    },
  });
  assert.deepEqual(operations, [["docker", "info"], ["docker", "run"], ["docker", "inspect"], ["docker", "run"],
    ["docker", "inspect"], ["bash", "pnpm prisma generate"], ["bash", "pnpm prisma migrate deploy"],
    ["ci-shell", "bash"], ["docker", "rm"], ["docker", "rm"]]);
  assert.equal(result[0].exitCode, 0);
  assert.match(result[0].stdoutTail, /test: 1 passed, 0 failed; true/);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture-password/);
});

test("unsupported service shapes name the exact route and a service-free lint step is quiet", t => {
  const { resolve } = ciFixture(t, realShape.replace("postgres:16", "$" + "{{ vars.POSTGRES_IMAGE }}"));
  const [bad, lint, unit] = resolve([integration, { name: "lint", command: "pnpm check:source-gates" },
    { name: "unit", command: "pnpm --filter=api test:unit" }]);
  assert.equal(bad.ciRuntime, undefined);
  assert.equal(bad.warning.code, "CLOUD_CI_SERVICES_UNAVAILABLE");
  assert.match(bad.warning.command, /integration\.yml, job api-db, at the validation commit/);
  assert.doesNotMatch(JSON.stringify(bad), /PRIVATE_FIXTURE|POSTGRES_IMAGE|private-fixture-password/);
  assert.equal(lint.warning, undefined);
  assert.equal(unit.warning, undefined);
  assert.equal(unit.ciRuntime.services, false);
  const [withoutRuntime] = resolve([{ name: "unit", command: "pnpm --filter=api test:unit" }], null);
  assert.equal(withoutRuntime.ciRuntime, undefined);
  assert.equal(withoutRuntime.warning, undefined, "an unrelated service step must not trigger a warning for this command");
});

test("a failed CI runtime does not stop subsequent lanes and releases its own service", t => {
  const { root, worktree, resolve } = ciFixture(t);
  const [lane] = resolve([integration]);
  for (const invalidate of [true, false]) {
    const requested = invalidate ? { ...lane, ciRuntime: { ...lane.ciRuntime, sha256: "0".repeat(64) } } : lane;
    const removed = [];
    const results = runCloudHostPlan({ checkout: worktree, directory: root, uid: 1000, gid: 1000, workflowSuiteSteps,
      lanes: [requested, { name: "independent", command: "node --version" }],
      run(program, args) {
        if (program === "docker" && args[0] === "run") throw new Error("fixture service failure");
        if (program === "docker" && args[0] === "rm") removed.push(args.at(-1));
        return { exitCode: 0, stdoutTail: "", stderrTail: "" };
      },
    });
    assert.match(results[0].notRun, invalidate ? /workflow digest differs/ : /Docker service operation failed/);
    assert.equal(results[1].exitCode, 0);
    assert.equal(removed.length, invalidate ? 0 : 1);
  }
});

test("interrupted CI streams retain timing and redact credentials in the published files and tails", t => {
  const f = makeHome("cloud-ci-streams-");
  t.after(f.cleanup);
  const stdout = path.join(f.root, "lane.out"), stderr = path.join(f.root, "lane.err");
  const ordinaryOutput = "test: 1 passed, 0 failed; CI=1 CI_ZERO=0 FEATURE=true NODE_ENV=test";
  writeFileSync(stdout, ordinaryOutput + "\nprivate-fixture-password\n");
  writeFileSync(stderr, "secret-fixture-token\n");
  const clean = ciSecretRedactor({
    CI: "1", CI_ZERO: "0", FEATURE: "true", NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:private-fixture-password@localhost:5432/test",
    API_TOKEN: "secret-fixture-token",
  });
  const directory = writeHostLaneFiles(f.root, [{ name: "ci", exitCode: null, seconds: 12, notRun: "runner interrupted",
    streamFiles: { stdout, stderr } }], () => clean);
  const result = JSON.parse(readFileSync(path.join(directory, "0.json"), "utf8"));
  for (const file of ["0.stdout", "0.stderr", "0.json"]) {
    assert.doesNotMatch(readFileSync(path.join(directory, file), "utf8"), /private-fixture-password|secret-fixture-token/);
  }
  assert.equal(result.stdoutTail.split("\n")[0], ordinaryOutput);
  assert.equal(readFileSync(path.join(directory, "0.stdout"), "utf8").split("\n")[0], ordinaryOutput);
  assert.equal(result.seconds, 12);
});
