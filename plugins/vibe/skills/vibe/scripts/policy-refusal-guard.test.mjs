// @vibe-test-reads plugins/vibe/
// Guard for the operator ruling (2026-12-11) that vibe never blocks work: a new policy refusal in vibe's
// scripts fails here unless it warns, records and continues, or is one of the allowed classes.
import assert from "node:assert/strict";
import test from "node:test";
import { baselineProblems, classify, readBaseline, RefusalClass, scanText, scanTree } from "./policy-refusal-guard.mjs";

const POLICY_ENTRIES_AT_INTRODUCTION = 154;
const STATUSES = new Set(["pending", "held", "deferred"]);

test("no policy refusal in plugins/vibe is missing from the reviewed baseline, and none of its entries is stale", () => {
  const { unlisted, stale } = baselineProblems(scanTree(), readBaseline());
  assert.deepEqual(unlisted.map((site) => `${site.file}:${site.line} ${site.key} ${site.statement.slice(0, 120)}`), [],
    "a new refusal must warn, record and continue (policy-advisory.mjs); an allowed one needs a baseline entry with its class and reason");
  assert.deepEqual(stale.map((entry) => entry.key), [], "a converted or removed refusal leaves the baseline");
});

test("the baseline's policy entries only shrink, and every entry names its class and reason", () => {
  const { entries } = readBaseline();
  const policy = entries.filter((entry) => entry.class === RefusalClass.Policy);
  assert.ok(policy.length <= POLICY_ENTRIES_AT_INTRODUCTION, `policy entries grew to ${policy.length}`);
  for (const entry of entries) {
    assert.ok(Object.values(RefusalClass).includes(entry.class), entry.key);
    assert.ok(entry.reason?.trim(), `${entry.key} has a reason`);
    if (entry.class === RefusalClass.Policy) assert.ok(STATUSES.has(entry.status), `${entry.key} has a status`);
  }
  assert.equal(new Set(entries.map((entry) => entry.key)).size, entries.length);
});

const FIXTURES = [
  [RefusalClass.Policy, "plugins/vibe/skills/vibe/scripts/example.mjs", 'if (!ruling) throw new Error("launch refused: no recorded ruling");'],
  [RefusalClass.Policy, "plugins/vibe/skills/vibe/scripts/example.mjs", "return problems.length === 0 ? 0 : 1;"],
  [RefusalClass.Policy, "plugins/vibe/skills/vibe/scripts/example.mjs", 'return { kind: "refused", why: "no routing line" };'],
  [RefusalClass.Safety, "plugins/vibe/hooks/kill-guard.mjs", 'throw new Error("refused: the process is not yours");'],
  [RefusalClass.Safety, "plugins/vibe/hooks/merge-guard.mjs", 'throw new Error("merge refused: no approval");'],
  [RefusalClass.Safety, "plugins/vibe/hooks/shell-safety-guard.mjs", 'throw new Error("unsafe command refused");'],
  [RefusalClass.Safety, "plugins/vibe/hooks/protected-write-guard.mjs", 'throw new Error("protected write refused");'],
  [RefusalClass.Safety, "plugins/vibe/hooks/app-binary-guard.mjs", 'throw new Error("app launch refused");'],
  [RefusalClass.SecondPass, "plugins/vibe/lib/handoff/scripts/code-review-pass.mjs", "throw new Error(question);"],
  [RefusalClass.Error, "plugins/vibe/skills/vibe/scripts/example.mjs", "throw error;"],
  [RefusalClass.Error, "plugins/vibe/skills/vibe/scripts/example.mjs", "process.exit(result.status ?? 1);"],
  [RefusalClass.Error, "plugins/vibe/skills/vibe/scripts/example.mjs", 'throw new Error(`cannot parse ${file}: not valid JSON`);'],
  [RefusalClass.Error, "plugins/vibe/skills/vibe/scripts/example.mjs", 'throw new Error(`git fetch failed: ${stderr}`);'],
  [RefusalClass.Usage, "plugins/vibe/skills/vibe/scripts/example.mjs", 'throw new Error("Usage: example.mjs <worktree>");'],
  [RefusalClass.Usage, "plugins/vibe/skills/vibe/scripts/example.mjs", 'throw new Error("--worktree is required");'],
];

for (const [expected, file, source] of FIXTURES) {
  test(`a ${expected} fixture is classified ${expected}: ${source}`, () => {
    const [site] = scanText(file, `function f() {\n  ${source}\n}\n`);
    assert.ok(site, "the statement is found");
    assert.equal(site.class, expected);
    assert.equal(classify(file, site.statement), expected);
  });
}

test("an allowed baseline entry stays live until its statement is removed", () => {
  const [, file, source] = FIXTURES.find(([kind]) => kind === RefusalClass.Error);
  const [site] = scanText(file, source + "\n");
  const entry = { key: site.key, class: site.class, reason: "An operation error must propagate." };
  const baseline = { entries: [entry] };
  assert.deepEqual(baselineProblems([site], baseline), { unlisted: [], stale: [] });
  assert.deepEqual(baselineProblems([], baseline), { unlisted: [], stale: [entry] });
});

test("every safety fixture loses its exemption outside the named guard path", () => {
  for (const [kind, file, source] of FIXTURES) {
    if (kind !== RefusalClass.Safety) continue;
    const moved = file.replace("/hooks/", "/skills/vibe/scripts/");
    const [site] = scanText(moved, `${source}\n`);
    assert.equal(site.class, RefusalClass.Policy, moved);
    assert.deepEqual(baselineProblems([site], { entries: [] }).unlisted, [site]);
  }
});

test("a new policy refusal fails the guard, and an allowed or converted one does not", () => {
  const baseline = readBaseline();
  const sites = scanTree();
  const added = scanText("plugins/vibe/skills/vibe/scripts/new-gate.mjs", 'if (!admitted) throw new Error("work refused until admission");\n');
  const allowed = FIXTURES.filter(([kind]) => kind !== RefusalClass.Policy)
    .flatMap(([, file, source]) => scanText(file, `${source}\n`));
  assert.deepEqual(baselineProblems([...sites, ...added], baseline).unlisted.map((site) => site.file), ["plugins/vibe/skills/vibe/scripts/new-gate.mjs"]);
  assert.deepEqual(baselineProblems([...sites, ...allowed], baseline).unlisted, []);
  const converted = scanText("plugins/vibe/skills/vibe/scripts/new-gate.mjs",
    'if (!admitted) policyAdvisory({ code: "ADMISSION", found: "no admission", suggest: "take a slot" });\n');
  assert.deepEqual(converted, []);
});
