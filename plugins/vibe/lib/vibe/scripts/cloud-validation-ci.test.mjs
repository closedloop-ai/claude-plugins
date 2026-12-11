import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { validationLanes } from "./cloud-worker.mjs";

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
`;

test("ISS-15845 a service-backed CI job routes before dispatch through either lane entry point", t => {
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
    assert.throws(() => validationLanes(request), error => {
      assert.match(error.message, /CLOUD_CI_SERVICES_UNAVAILABLE.*remote slot heavy/);
      if (!request.laneSource) {
        assert.match(error.message, /Run it on a heavy host \(fleet\.sh remote slot heavy\)/);
        assert.doesNotMatch(error.message, /\bL2\b/);
      }
      assert.doesNotMatch(error.message, /private-fixture-password/);
      return true;
    });
  }
  const ordinary = validationLanes({ worktree, commit, lanes: [{ name: "unit", command: "node --test unit.test.mjs" }] });
  assert.equal(ordinary.lanes.at(-1).name, "unit");
});

test("ISS-15845 broad direct Node suites route before dispatch even when sharded", () => {
  for (const command of [
    "node --test", "node --test --test-reporter spec",
    "node --test --test-shard=1/3 --test-reporter=spec plugins/**/*.test.{mjs,cjs,js}",
  ]) {
    assert.throws(() => validationLanes({ lanes: [{ name: "node-suite", command }] }), {
      code: "CLOUD_NODE_SUITE_ROUTED",
      message: /Run it on a heavy host \(fleet\.sh remote slot heavy\)/,
    });
  }
});
