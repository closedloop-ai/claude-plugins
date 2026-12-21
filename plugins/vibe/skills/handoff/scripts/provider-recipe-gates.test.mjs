import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { copyVibe, git, makeCheckout, makeHome, runNode, writeCheckoutFile } from "../../vibe/scripts/test-fixtures.mjs";

const PROVIDER = "petal-provider";
const OPT_IN = ".petal/vibe-recipes.json";
const PREVIEW = "storybook/preview.ts";
const ORDER = "storybook/group-order.ts";
const STORY = "storybook/stories/petal.stories.tsx";
const OLD_STORY = "storybook/stories/old.stories.tsx";
const LANE = "pnpm test:lanes";

test("frozen render and lane evidence recover the installed repository recipe and diagnose a missing binding", async (t) => {
  const fixture = makeHome("provider-recipe-gates-");
  t.after(fixture.cleanup);
  const sessionEnv = { HOME: fixture.home, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  for (const [key, value] of Object.entries(sessionEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? Reflect.deleteProperty(process.env, key) : (process.env[key] = previous));
  }
  const checkout = path.join(fixture.root, "petal");
  makeCheckout({ ...fixture, checkout, remoteUrl: "https://example.invalid/starling/petal.git", files: {
    [OPT_IN]: JSON.stringify({ schema: 1, provider: PROVIDER }),
    [PREVIEW]: "export const decorators = []",
    [ORDER]: 'export const StorybookLifecycle = { Deprecated: "deprecated" };\nexport const storybookBaselineVersion = "v1.0";\n',
    [STORY]: 'export default { title: "Composites v1.0/Petal", tags: ["deprecated"] };\nexport const Default = {};\n',
    [OLD_STORY]: 'export default { title: "Composites/Old", tags: ["v1.0"] };\nexport const Default = {};\n',
  } });
  const base = git(checkout, ["rev-parse", "HEAD"], fixture.home);
  git(checkout, ["switch", "--quiet", "-c", "vibe/petal"], fixture.home);
  const root = copyVibe(fixture.root);
  cpSync(new URL("../../vibe/scripts/dist", import.meta.url), path.join(root, "skills/vibe/scripts/dist"), { recursive: true });
  const modelPolicy = path.join(root, "evals/codex/model-policy.json");
  mkdirSync(path.dirname(modelPolicy), { recursive: true });
  cpSync(new URL("../../../evals/codex/model-policy.json", import.meta.url), modelPolicy);
  for (const file of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    const manifest = path.join(root, file);
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), name: "vibe" }));
  }
  const providerDir = path.join(root, "provider");
  mkdirSync(providerDir);
  const contract = {
    vibeProvider: 1, name: PROVIDER, references: "references",
    capabilities: { recipes: { needs: [`repo-file:${OPT_IN}`] }, graph: { needs: ["connection:graph"] } },
    data: { recipes: { layout: { storyGroupOrder: ORDER, storybookPreviewEntry: "^storybook/preview\\.ts$" }, prEvidence: { laneReport: LANE } } },
  };
  const saveContract = (value) => writeFileSync(path.join(providerDir, "provider.json"), JSON.stringify(value));
  saveContract(contract);
  const from = (file) => import(pathToFileURL(path.join(root, file)));
  const [{ runDiffRules }, { repositoryLaneReportProblems }, { writeSessionRecord }, { sessionBinding }, { frozenGate, GateExit }] = await Promise.all([
    from("skills/handoff/scripts/diff-rules.mjs"), from("skills/handoff/scripts/ci-job-shape.mjs"),
    from("lib/vibe/scripts/session-record.mjs"), from("lib/vibe/scripts/provider.mjs"), from("skills/handoff/scripts/frozen-render-gate.mjs"),
  ]);
  const findings = () => runDiffRules({ worktree: checkout, base }).blocking.filter(({ rule }) => rule === "frozen-render");
  const laneProblems = () => repositoryLaneReportProblems({ source: { kind: "command", command: LANE }, matches: [] }, checkout, base);
  const out = path.join(fixture.root, "render");
  const gate = () => frozenGate({ repo: checkout, base, out, changeLog: path.join(out, "changes.md") }, {
    compare: () => assert.fail("unrelated changes select no renders"),
  });
  writeCheckoutFile(checkout, "README.md", "unrelated edit\n");
  const expectMissing = (reason, remedy) => {
    const [finding] = findings();
    assert.equal(finding.file, null, "repository setup has no source location");
    assert.match(finding.problem, reason);
    assert.match(finding.fix, remedy);
    const [problem] = laneProblems();
    assert.match(problem, reason);
    assert.match(problem, remedy);
  };

  expectMissing(/no session record/, /new --recover/);
  assert.match((await gate()).line, /no session record.*--lead-provider/);

  const record = { slug: "petal", provider: { state: "none" } };
  writeSessionRecord(checkout, record);
  assert.deepEqual(findings(), []);
  assert.deepEqual(laneProblems(), []);
  assert.equal((await gate()).exitCode, GateExit.Pass);
  assert.deepEqual(sessionBinding(checkout), record.provider, "recipe recovery grants no session capabilities");

  writeCheckoutFile(checkout, PREVIEW, "export const decorators = [() => null]");
  assert.deepEqual(findings().map(({ file }) => file), [STORY], "a changed provider-defined global still affects frozen stories");
  const inventory = () => runNode(path.join(root, "skills/handoff/scripts/handoff-inventory.mjs"),
    ["--worktree", checkout, "--phase", "build"], fixture.home, sessionEnv).json;
  const selected = inventory();
  assert.equal(selected.storybookScheme.name, "lifecycle");
  assert.deepEqual(selected.diffRules.deferredToHandoff.map(({ file }) => file), [STORY]);

  saveContract({ ...contract, data: { recipes: {} } });
  expectMissing(/provider petal-provider has no .* recipe/, /Install a provider release that declares the recipe/);
  assert.match((await gate()).line, /provider petal-provider has no layout recipe/);
  assert.match(inventory().diffRules.deferredToHandoff[0].problem, /has no layout recipe/,
    "a provider change invalidates cached frozen findings even with the same checkout");

  saveContract({ ...contract, capabilities: { recipes: { needs: ["repo-file:.petal/other.json"] } } });
  writeCheckoutFile(checkout, ".petal/other.json", JSON.stringify({ schema: 1, provider: PROVIDER }));
  expectMissing(/no provider for this repository/, /Commit the repository's valid opt-in/);
});
