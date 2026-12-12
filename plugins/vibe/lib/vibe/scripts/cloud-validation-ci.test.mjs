import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { validationLanes } from "./cloud-worker.mjs";
import { directValidationLanes } from "./cloud-check-command.mjs";
import { executeCloudValidation } from "./cloud-validation-environment.mjs";
import { routeArgv } from "./cloud-validation-host.mjs";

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

test("a service-backed step carries advice through either entry point while a unit step has none", t => {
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
    assert.equal(warning.command, "fleet.sh remote slot heavy");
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
    const result = await executeCloudValidation({ file, digest: "fixture-digest", request: { commit: "a".repeat(40) },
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
    assert.equal(alerts.length, allAdvised ? 3 : 1);
    assert.match(alerts[0], /ALERT CLOUD_NODE_SUITE_ROUTED suite.*fleet\.sh remote slot heavy/);
    assert.deepEqual(result.lanes.map(({ exitCode }) => exitCode), [0, 0, 0]);
    assert.equal(result.lanes.filter(({ warning }) => warning).length, alerts.length);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(saved.laneWarnings, result.laneWarnings);
    assert.deepEqual(saved.validationReport.lanes[0].warning, result.lanes[0].warning);
  });
}
