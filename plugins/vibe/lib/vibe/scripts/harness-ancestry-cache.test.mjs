import assert from "node:assert/strict";
import test from "node:test";
import { fakePs, HARNESS_IDS } from "./fake-ps-test-fixture.mjs";
import { Harness, harnessActor, processAncestry } from "./harness-identity.mjs";
import { sessionBinding } from "./provider.mjs";

test("repeated session binding shares a single ancestry walk and preserves nearest-harness answers", (t) => {
  const parent = process.ppid;
  const outer = parent + 1;
  const switched = parent + 2;
  const reads = fakePs(t, {
    [parent]: `${outer} /opt/claude/versions/2.1.319 --permission-mode auto`,
    [outer]: "1 /opt/bin/codex app-server",
    [switched]: `${parent} /opt/bin/codex app-server`,
  });
  const readSwitched = () => processAncestry(switched);
  for (let call = 0; call < 20; call += 1) {
    sessionBinding(null, HARNESS_IDS);
    assert.deepEqual(harnessActor(HARNESS_IDS), { runtime: Harness.Claude, id: HARNESS_IDS.CLAUDE_CODE_SESSION_ID });
    assert.deepEqual(harnessActor(HARNESS_IDS, { ancestry: readSwitched }), { runtime: Harness.Codex, id: HARNESS_IDS.CODEX_THREAD_ID });
  }
  assert.deepEqual(reads(), [`-p${parent}`, `-p${outer}`, `-p${switched}`, `-p${parent}`, `-p${outer}`]);
});
