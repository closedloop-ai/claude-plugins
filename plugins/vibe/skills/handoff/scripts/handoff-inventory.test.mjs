import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";

import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, runNode } from "../../vibe/scripts/test-fixtures.mjs";
import { writeCheckoutFile as write } from "../../vibe/scripts/test-fixtures.mjs";
import { followSessionWork } from "../../vibe/scripts/vibe-session-worktrees.mjs";
import { moveCriterion, resolveFrozenStoryMoves, ticketMoveCriteria } from "./frozen-story-moves.mjs";
import { storybookSchemeOf } from "./storybook-taxonomy.mjs";

import { CLAUDE_PLUGIN_POLICY, HERE, INVENTORY, PATH_POLICY, SESSIONS, setup } from "./handoff-inventory-test-support.mjs";

test("only a matching finding rejection with valid producer and consumer citations clears handoff", (t) => {
  const producer = "apps/app/ship.ts";
  const consumer = "apps/app/read-shipment.ts";
  const retainedProducer = "packages/shipping/remote-producer.ts";
  const contract = "apps/app/shipment-contract.ts";
  const { worktree, home } = setup(t, "rejected-finding", {
    [producer]: "import type { Shipment } from './shipment-contract';\nexport const shipment = {\n  destination: 'North',\n  tracking: '309',\n};\n",
    [consumer]: "import type { Shipment } from './shipment-contract';\nexport const read = (shipment: Shipment) => shipment.tracking;\n",
    [contract]: "export interface Shipment {\n  tracking?: string;\n  destination?: string;\n}\n",
    [retainedProducer]: "export const restoredShipment = () => ({ tracking: '309' });\n",
  }, { repoName: "maple-bird", remoteUrl: "https://github.com/maple-bird/cargo.git" });
  const command = (...args) => git(worktree, args, home);
  writeFileSync(path.join(worktree, producer), "export const shipment = {};\n");
  command("commit", "-qam", "Update shipment producer");
  const head = command("rev-parse", "HEAD");
  const inventory = () => runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home).json;
  const before = inventory().diffRules.blocking.filter(({ rule }) => rule === "orphaned-type-member");
  assert.equal(before.length, 2);
  const accepted = before.find(({ problem }) => problem.includes(".tracking "));
  const unrelated = before.find(({ problem }) => problem.includes(".destination "));
  const recordPath = path.join(command("rev-parse", "--absolute-git-dir"), "vibe-session.json");
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const rejection = { ...accepted, head, producer: { file: retainedProducer, line: 1 }, consumer: { file: consumer, line: 2 } };
  writeFileSync(recordPath, JSON.stringify({ ...record, findingRejections: [rejection] }));
  const ruled = inventory().diffRules;
  assert.deepEqual(ruled.rejected, [{ ...accepted, rejection }]);
  assert.deepEqual(ruled.blocking.filter(({ rule }) => rule === "orphaned-type-member"), [unrelated]);
  writeFileSync(recordPath, JSON.stringify({ ...record, findingRejections: [{ ...rejection, consumer: { file: consumer, line: 99 } }] }));
  assert.deepEqual(inventory().diffRules.blocking.filter(({ rule }) => rule === "orphaned-type-member"), before);
});
test("frontend-only work reports no backend change", (t) => {
  const { home, worktree } = setup(t, "frontend-only");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  write(worktree, "packages/app/tags/components/tag-menu.tsx", "const TagMenu = 1;\n");
  write(worktree, "apps/desktop/src/renderer/view.tsx", "const view = 1;\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.backendChanged, false);
  assert.deepEqual(result.json.backendFiles, []);
});

test("handoff policy reads an owned session after its branch is renamed", async t => {
  const { home, worktree } = setup(t, "rename");
  git(worktree, ["branch", "-m", "renamed"], home);
  await followSessionWork(worktree);
  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "policy"], home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.branch, "renamed");
  assert.equal(result.json.sessionSlug, "rename");
});

test("backend work is allowed and reported for the full checks", (t) => {
  const { home, worktree } = setup(t, "backend", { "packages/database/__tests__/migrations.test.ts": "test();\n" });
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  write(worktree, "apps/api/app/tags/route.ts", "export const GET = 1;\n");
  write(worktree, "packages/api/src/types/tag.ts", "type Tag = string;\n");
  write(worktree, "packages/database/prisma/migrations/1_tags/migration.sql", "select 1;\n");
  write(worktree, "apps/desktop/src/main/tags.ts", "const tags = 1;\n");
  writeFileSync(path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], home), "vibe-changes.md"), "Migration test: 1_tags: packages/database/__tests__/migrations.test.ts\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(result.json.forbidden, []);
  assert.deepEqual(result.json.outsideAllowed, []);
  assert.equal(result.json.backendChanged, true);
  assert.deepEqual(
    result.json.backendFiles.map((file) => file.path),
    [
      "apps/api/app/tags/route.ts",
      "apps/desktop/src/main/tags.ts",
      "packages/api/src/types/tag.ts",
      "packages/database/prisma/migrations/1_tags/migration.sql",
    ]
  );
});

test("a migration outside the backend packages and a local-fix backend file count the right way", (t) => {
  const { home, worktree } = setup(t, "migration-elsewhere");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  write(worktree, "apps/desktop/src/server/fix.ts", "export const fix = 1;\n");
  runNode(
    SESSIONS,
    ["local-fix", "--worktree", worktree, "--ticket", "ISS-77", "--path", "apps/desktop/src/server/fix.ts"],
    home
  );
  const withoutBackend = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(withoutBackend.json.backendChanged, false);

  write(worktree, "apps/mcp/prisma/migrations/2_x/migration.sql", "select 1;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.backendChanged, true);
  assert.deepEqual(result.json.backendFiles, [{ path: "apps/mcp/prisma/migrations/2_x/migration.sql", status: "A" }]);
  assert.deepEqual(result.json.outsideAllowed, [{ path: "apps/mcp/prisma/migrations/2_x/migration.sql", status: "A" }]);
});

test("a desktop prisma file that is not .sql still counts as backend", (t) => {
  const { home, worktree } = setup(t, "desktop-prisma-non-sql");
  write(worktree, "apps/desktop/prisma/migrations/migration_lock.toml", 'provider = "sqlite"\n');
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.backendChanged, true);
  assert.deepEqual(result.json.backendFiles, [{ path: "apps/desktop/prisma/migrations/migration_lock.toml", status: "A" }]);
});

// The story cases below run on a base with no story-group-order.ts, so the
// version scheme (pre-#8867) applies; handoff-inventory-storybook-scheme.test.mjs
// covers the lifecycle scheme and the move between them.
test("a v1.0 story file is frozen: an edit or move blocks, and new states go in a new v2.0 entry", (t) => {
  const v1Meta = (title, tags) => `export default { title: "${title}", tags: [${tags.map((tag) => `"${tag}"`).join(", ")}] };\n`;
  const subtree = "apps/storybook/stories/composites/sortable-subtree.stories.tsx";
  const treeRow = "apps/storybook/stories/composites/tree-row.stories.tsx";
  const movedTreeRow = "apps/storybook/stories/tree/tree-row.stories.tsx";
  const { home, worktree } = setup(t, "story-taxonomy", {
    [subtree]: v1Meta("Primitives/Data Display/Sortable Subtree", ["autodocs"]),
    [treeRow]: `${v1Meta("Composites/Data Display/Tree Row", ["v1.0"])}export const Default = { args: { label: "Row" } };\n`,
    "apps/storybook/stories/composites-v2/grid-groups.stories.tsx": v1Meta("Composites v2.0/Artifacts/Grid Groups", ["v2.0"]),
  });
  write(worktree, subtree, `${v1Meta("Primitives/Data Display/Sortable Subtree", ["autodocs"])}export const Grouped = {};\n`);
  mkdirSync(path.join(worktree, "apps/storybook/stories/tree"), { recursive: true });
  git(worktree, ["mv", treeRow, movedTreeRow], home);
  write(worktree, "apps/storybook/stories/composites-v2/grid-groups.stories.tsx", v1Meta("Composites v2.0/Artifacts/Grid Groups", ["v2.0", "v1.0"]));
  write(worktree, "packages/app/documents/components/documents-grid-groups-body.stories.tsx", v1Meta("Composites/Documents/Documents Grid Groups Body", ["v1.0"]));
  write(worktree, "apps/storybook/stories/composites-v2/documents-grid-groups-body.stories.tsx", v1Meta("Composites v2.0/Artifacts/Documents/Grid Groups Body", ["v2.0"]));
  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.storiesInV2Taxonomy, false);
  assert.deepEqual(result.json.v1Stories, [
    { path: "apps/storybook/stories/composites-v2/grid-groups.stories.tsx", status: "M", reasons: ["tag"] },
    { path: subtree, status: "M", reasons: ["frozen"] },
    { path: movedTreeRow, status: "A", from: treeRow, reasons: ["frozen"] },
    { path: "packages/app/documents/components/documents-grid-groups-body.stories.tsx", status: "A", reasons: ["title", "tag"] },
  ]);
  assert.deepEqual(result.json.retitledStories, []);

  git(worktree, ["mv", movedTreeRow, treeRow], home);
  git(worktree, ["checkout", "-q", "--", subtree, "apps/storybook/stories/composites-v2/grid-groups.stories.tsx"], home);
  git(worktree, ["clean", "-qfd", "packages/app"], home);
  write(worktree, "apps/storybook/stories/primitives-v2/sortable-subtree-grouping.stories.tsx", `${v1Meta("Primitives v2.0/Data Display/Sortable Subtree Grouping", ["v2.0"])}export const Grouped = {};\n`);
  const clean = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(clean.json.blocking.storiesInV2Taxonomy, true, JSON.stringify(clean.json.v1Stories));
  assert.deepEqual(clean.json.v1Stories, []);
  assert.equal(clean.status, 0, JSON.stringify(clean.json));
});

test("a compile-only repair of a v1.0 story file passes for engineering review; a story, title, tag or move change still blocks", (t) => {
  const dir = "apps/storybook/stories/composites";
  const v1File = (name, { title = `Composites/Data Display/${name}`, tags = ["v1.0", "autodocs"], prop = "label", from = "@repo/design-system/tree-row", stories = ["Default", "Selected"] } = {}) =>
    [
      `import type { Meta } from "@storybook/react";`,
      `import { TreeRow } from "${from}";`,
      "const meta = {",
      `  title: "${title}",`,
      "  component: TreeRow,",
      `  tags: [${tags.map((tag) => `"${tag}"`).join(", ")}],`,
      "} satisfies Meta<typeof TreeRow>;",
      "export default meta;",
      ...stories.map((story) => `export const ${story} = { args: { ${prop}: "${story}" } };`),
      "",
    ].join("\n");
  const cases = {
    propRename: "Prop Rename",
    addedStory: "Added Story",
    removedStory: "Removed Story",
    renamedStory: "Renamed Story",
    retitled: "Retitled",
    retagged: "Retagged",
    moved: "Moved",
  };
  const file = (key) => `${dir}/${key}.stories.tsx`;
  const movedTo = "apps/storybook/stories/tree/moved.stories.tsx";
  const { home, worktree } = setup(
    t,
    "story-compile-only",
    Object.fromEntries(Object.entries(cases).map(([key, name]) => [file(key), v1File(name)]))
  );
  const repaired = { prop: "text", from: "@repo/design-system/tree/tree-row" };
  write(worktree, file("propRename"), v1File(cases.propRename, repaired));
  write(worktree, file("addedStory"), v1File(cases.addedStory, { ...repaired, stories: ["Default", "Selected", "Disabled"] }));
  write(worktree, file("removedStory"), v1File(cases.removedStory, { ...repaired, stories: ["Default"] }));
  write(worktree, file("renamedStory"), v1File(cases.renamedStory, { ...repaired, stories: ["Default", "Active"] }));
  write(worktree, file("retitled"), v1File(cases.retitled, { ...repaired, title: "Composites/Data Display/Retitled Row" }));
  write(worktree, file("retagged"), v1File(cases.retagged, { ...repaired, tags: ["v1.0"] }));
  mkdirSync(path.join(worktree, "apps/storybook/stories/tree"), { recursive: true });
  git(worktree, ["mv", file("moved"), movedTo], home);
  write(worktree, movedTo, v1File(cases.moved, repaired));

  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.storiesInV2Taxonomy, false);
  assert.deepEqual(result.json.compileOnlyV1Repairs, [{ path: file("propRename"), status: "M" }]);
  assert.deepEqual(result.json.v1Stories, [
    { path: file("addedStory"), status: "M", reasons: ["frozen"] },
    { path: file("removedStory"), status: "M", reasons: ["frozen"] },
    { path: file("renamedStory"), status: "M", reasons: ["frozen"] },
    { path: file("retagged"), status: "M", reasons: ["frozen"] },
    { path: file("retitled"), status: "M", reasons: ["frozen"] },
    { path: movedTo, status: "A", from: file("moved"), reasons: ["frozen"] },
  ]);

  git(worktree, ["mv", movedTo, file("moved")], home);
  git(worktree, ["checkout", "-q", "--", ...["addedStory", "removedStory", "renamedStory", "retitled", "retagged", "moved"].map(file)], home);
  const repairOnly = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(repairOnly.status, 0, JSON.stringify(repairOnly.json));
  assert.equal(repairOnly.json.blocking.storiesInV2Taxonomy, true);
  assert.deepEqual(repairOnly.json.v1Stories, []);
  assert.deepEqual(repairOnly.json.compileOnlyV1Repairs, [{ path: file("propRename"), status: "M" }]);
});

test("Start Here is unversioned: its Version History and other pages may be edited, re-tagged and retitled while other v1.0 files stay frozen", (t) => {
  const page = (title, tags, releases) =>
    [
      `import type { Meta } from "@storybook/react";`,
      `import packageJson from "../package.json";`,
      `const RELEASES = [${releases.map((version) => `{ version: "${version}" }`).join(", ")}];`,
      "const meta = {",
      `  title: "${title}",`,
      `  tags: [${tags.map((tag) => `"${tag}"`).join(", ")}],`,
      "} satisfies Meta;",
      "export default meta;",
      "export const Page = { args: { releases: RELEASES, version: packageJson.version } };",
      "",
    ].join("\n");
  const history = "apps/storybook/stories/start-here-version-history.stories.tsx";
  const catalog = "apps/storybook/stories/start-here-catalog.stories.tsx";
  const treeRow = "apps/storybook/stories/composites/tree-row.stories.tsx";
  const treeRowMeta = `export default { title: "Composites/Data Display/Tree Row", tags: ["v1.0"] };\nexport const Default = {};\n`;
  const { home, worktree } = setup(t, "start-here-unversioned", {
    [history]: page("Start Here/Version History", ["v1.0"], ["2.0.30"]),
    [catalog]: page("Start Here/Catalog", ["v1.0"], []),
    [treeRow]: treeRowMeta,
  });
  write(worktree, history, page("Start Here/Version History", ["v2.0"], ["2.0.31", "2.0.30"]));
  write(worktree, catalog, page("Start Here/Component Catalog", ["v1.0"], []));
  write(worktree, treeRow, `${treeRowMeta}export const Selected = {};\n`);

  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.storiesInV2Taxonomy, false);
  assert.deepEqual(result.json.v1Stories, [{ path: treeRow, status: "M", reasons: ["frozen"] }]);
  assert.deepEqual(result.json.compileOnlyV1Repairs, []);
  assert.equal(result.json.blocking.existingStoryTitlesKept, true);
  assert.deepEqual(result.json.retitledStories, []);

  git(worktree, ["checkout", "-q", "--", treeRow], home);
  const startHereOnly = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(startHereOnly.status, 0, JSON.stringify(startHereOnly.json));
  assert.equal(startHereOnly.json.blocking.storiesInV2Taxonomy, true);
  assert.deepEqual(startHereOnly.json.v1Stories, []);
  assert.deepEqual(startHereOnly.json.retitledStories, []);
  assert.deepEqual(startHereOnly.json.changedFiles.map((file) => file.path), [catalog, history]);
});

test("an existing non-v1.0 story file whose meta title changed blocks unless recorded as a replacement's entry", (t) => {
  const meta = (title, tags) => `const meta = {\n  title: "${title}",\n  tags: [${tags.map((tag) => `"${tag}"`).join(", ")}],\n};\nexport default meta;\n`;
  const table = "apps/storybook/stories/grid-table-v2.stories.tsx";
  const toolbar = "apps/storybook/stories/grid-table-toolbar.stories.tsx";
  const footer = "apps/storybook/stories/grid-table-footer.stories.tsx";
  const card = "apps/storybook/stories/grid-table-card.stories.tsx";
  const { home, worktree } = setup(t, "story-retitle", {
    [table]: meta("Composites v2.0/Data Display/Tables/Grid Table V2", ["v2.0"]),
    [toolbar]: meta("Composites v2.0/Data Display/Tables/Grid Table Toolbar", ["v2.0"]),
    [footer]: `${meta("Composites v2.0/Data Display/Tables/Grid Table Footer", ["v2.0"])}export const Default = { args: { label: "Rows" } };\n`,
    [card]: `${meta("Composites v2.0/Data Display/Tables/Grid Table Card", ["v2.0"])}export const Default = { args: { label: "Card" } };\n`,
  });
  write(worktree, table, `${meta("Composites v2.0/Tables/Grid Table V2", ["v2.0"])}export const Grouped = {};\n`);
  write(worktree, toolbar, `${meta("Composites v2.0/Data Display/Tables/Grid Table Toolbar", ["v2.0"])}export const Grouped = { args: { title: "Composites v2.0/Not a meta title" } };\n`);
  mkdirSync(path.join(worktree, "apps/storybook/stories/tables"), { recursive: true });
  git(worktree, ["mv", footer, "apps/storybook/stories/tables/grid-table-footer.stories.tsx"], home);
  write(worktree, "apps/storybook/stories/tables/grid-table-footer.stories.tsx", `${meta("Composites v2.0/Tables/Grid Table Footer", ["v2.0"])}export const Default = { args: { label: "Rows" } };\n`);
  git(worktree, ["mv", card, "apps/storybook/stories/tables/grid-table-card.stories.tsx"], home);
  git(worktree, ["commit", "--quiet", "-m", "redeploy 1"], home);

  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.existingStoryTitlesKept, false);
  assert.deepEqual(result.json.v1Stories, []);
  assert.deepEqual(result.json.retitledStories, [
    { path: table, baseTitle: "Composites v2.0/Data Display/Tables/Grid Table V2", title: "Composites v2.0/Tables/Grid Table V2", replacement: null },
    {
      path: "apps/storybook/stories/tables/grid-table-footer.stories.tsx",
      from: footer,
      baseTitle: "Composites v2.0/Data Display/Tables/Grid Table Footer",
      title: "Composites v2.0/Tables/Grid Table Footer",
      replacement: null,
    },
  ]);

  const rejected = runNode(SESSIONS, ["story-replacement", "--worktree", worktree, "--path", "apps/app/page.tsx", "--replacement", "GridTableV3"], home);
  assert.equal(rejected.status, 1);
  assert.match(rejected.json.error, /must name a story file/);
  for (const story of [table, footer]) {
    const recorded = runNode(SESSIONS, ["story-replacement", "--worktree", worktree, "--path", story, "--replacement", "GridTableV3"], home);
    assert.equal(recorded.status, 0, JSON.stringify(recorded.json));
  }
  const replaced = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(replaced.json.blocking.existingStoryTitlesKept, true, JSON.stringify(replaced.json.retitledStories));
  assert.equal(replaced.status, 0, JSON.stringify(replaced.json.blocking));
  assert.deepEqual(replaced.json.retitledStories.map((story) => story.replacement), ["GridTableV3", "GridTableV3"]);
});

test("all of apps/storybook is allowed while root scripts, .github and AGENTS.md stay out", (t) => {
  const { home, worktree } = setup(t, "storybook-wiring", {
    "apps/storybook/.storybook/main.ts": "export default {};\n",
    "apps/storybook/.storybook/preview.tsx": "export default {};\n",
    "apps/storybook/TAXONOMY.md": "# Taxonomy\n",
    "apps/storybook/scripts/taxonomy-classification.mjs": "export const DS_PRIMITIVES = [];\n",
    "apps/storybook/AGENTS.md": "# Storybook\n",
  });
  const storybook = [
    "apps/storybook/.storybook/decorators/flag-decorator.tsx",
    "apps/storybook/.storybook/main.ts",
    "apps/storybook/.storybook/manager.ts",
    "apps/storybook/.storybook/preview.tsx",
    "apps/storybook/scripts/taxonomy-classification.mjs",
    "apps/storybook/TAXONOMY.md",
  ];
  for (const file of storybook) write(worktree, file, "export const changed = true;\n");
  const allowed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(allowed.status, 0, JSON.stringify(allowed.json));
  assert.deepEqual(allowed.json.changedFiles.map((file) => file.path), storybook);
  assert.deepEqual(allowed.json.outsideAllowed, []);
  assert.deepEqual(allowed.json.forbidden, []);

  write(worktree, "scripts/lint/rules/no-threaded-feature-flag.ts", "export {};\n");
  write(worktree, ".github/workflows/storybook-release.yml", "on: release\n");
  write(worktree, "apps/storybook/AGENTS.md", "# Storybook, changed\n");
  const refused = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(refused.status, 1);
  assert.equal(refused.json.blocking.forbiddenPaths, false);
  assert.deepEqual(refused.json.forbidden, [
    { path: ".github/workflows/storybook-release.yml", status: "A" },
    { path: "apps/storybook/AGENTS.md", status: "M" },
  ]);
  assert.deepEqual(refused.json.outsideAllowed, [{ path: "scripts/lint/rules/no-threaded-feature-flag.ts", status: "A" }]);
});

test("diff rule findings block the inventory and its required tests are reported, local fixes left out", (t) => {
  const { home, worktree } = setup(t, "diff-rules", {
    "apps/app/__tests__/grid-table-v2-surface-capability-parity.test.ts": "test\n",
    "packages/design-system/lib/grid-table-v2-types.ts": "export type A = 1;\n",
  });
  write(worktree, "packages/design-system/lib/grid-table-v2-types.ts", "export type A = 2;\n");
  const clean = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(clean.status, 0, JSON.stringify(clean.json));
  assert.equal(clean.json.blocking.diffRulesClear, true);
  assert.deepEqual(clean.json.diffRules.requiredTests.map((entry) => entry.path), ["apps/app/__tests__/grid-table-v2-surface-capability-parity.test.ts"]);

  const write_ = "await tx.artifactLink.deleteMany({ where: { targetId: id } });\n";
  write(worktree, "apps/api/app/links/fix.ts", write_);
  runNode(SESSIONS, ["local-fix", "--worktree", worktree, "--ticket", "ISS-77", "--path", "apps/api/app/links/fix.ts"], home);
  assert.equal(runNode(INVENTORY, ["--worktree", worktree], home).json.blocking.diffRulesClear, true);

  write(worktree, "apps/api/app/links/service.ts", write_);
  const blocked = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.blocking.diffRulesClear, false);
  assert.deepEqual(blocked.json.diffRules.blocking.map((finding) => [finding.rule, finding.file]), [["artifact-link-delete", "apps/api/app/links/service.ts"]]);
});

// vibe SKILL.md section 5 runs heavy validation only at handoff; a build-phase
// frozen-render gate held a writer's first commit for hours (2026-10-26).
test("a frozen render is settled at handoff: the build phase reports it without blocking, handoff and pull-request phases block", (t) => {
  const row = "apps/storybook/stories/row.stories.tsx";
  const { home, worktree } = setup(t, "frozen-render-phase", {
    [row]: "import { Row } from \"@repo/design-system/components/row\";\nexport default { title: \"Composites/Row\", tags: [\"v1.0\"] };\nexport const Default = {};\n",
    "packages/design-system/components/row.tsx": "export const Row = 1;\n",
  });
  write(worktree, "packages/design-system/components/row.tsx", "export const Row = 2;\n");
  const build = runNode(INVENTORY, ["--worktree", worktree, "--phase", "build"], home);
  assert.equal(build.json.blocking.diffRulesClear, true, JSON.stringify(build.json.diffRules));
  assert.deepEqual(build.json.diffRules.blocking, []);
  assert.deepEqual(build.json.diffRules.deferredToHandoff.map((finding) => [finding.rule, finding.file]), [["frozen-render", row]]);
  for (const phase of ["handoff", "pull-request"]) {
    const later = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.equal(later.json.blocking.diffRulesClear, false, phase);
    assert.deepEqual(later.json.diffRules.blocking.map((finding) => finding.rule), ["frozen-render"], phase);
    assert.deepEqual(later.json.diffRules.deferredToHandoff, [], phase);
  }
});

test("a new comparator outside the pull-request phase clears with its tie test listed as missing (ISS-13321)", (t) => {
  const { home, worktree } = setup(t, "comparator-tie", { "apps/app/rank.ts": "export const rank = (rows) => rows;\n" });
  write(worktree, "apps/app/rank.ts", "export const rank = (rows) => rows.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id));\n");
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"], home).trim();
  const ties = (phase) => runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home).json.diffRules.blocking.filter((finding) => finding.rule === "comparator-tie");
  assert.match(ties("handoff")[0].fix, /list the tie test under Missing tests, and record `Comparator: <file>: missing test listed`/);
  writeFileSync(path.join(gitDir, "vibe-changes.md"), "Comparator: apps/app/rank.ts: missing test listed\n");
  assert.deepEqual(ties("build"), []);
  assert.deepEqual(ties("handoff"), []);
  assert.equal(ties("pull-request").length, 1, "the pull-request turn writes the tie test");
});


test("root lane metadata is typed without widening path permissions or accepting unknown declaration fields", t => {
  for (const [name, patch] of [["invalid-source", { laneSource: { kind: "environment", name: "LANES" } }],
    ["unknown-field", { laneSources: [] }]]) {
    const policy = { ...JSON.parse(CLAUDE_PLUGIN_POLICY), ...patch };
    const { home, worktree } = setup(t, `lane-${name}`, { [PATH_POLICY]: JSON.stringify(policy) }, {
      repoName: "claude-plugins", declared: false,
    });
    const result = runNode(INVENTORY, ["--worktree", worktree], home);
    assert.equal(result.json.blocking.forbiddenPaths, false);
    assert.match(result.json.pathPolicyProblem, /typed laneSource|expected fields/);
  }
});


test("lane source bootstrap admits only metadata for the sole unchanged committed workflow", t => {
  const before = JSON.parse(CLAUDE_PLUGIN_POLICY); delete before.laneSource;
  const workflow = "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test\n";
  const { home, worktree } = setup(t, "lane-source-bootstrap", { [PATH_POLICY]: JSON.stringify(before),
    ".github/workflows/ci.yml": workflow }, { repoName: "claude-plugins", declared: false });
  const after = { ...before, laneSource: { kind: "github-workflow", path: ".github/workflows/ci.yml" } };
  write(worktree, PATH_POLICY, JSON.stringify(after));
  const inspect = () => runNode(INVENTORY, ["--worktree", worktree], home).json;
  assert.equal(inspect().blocking.forbiddenPaths, true);
  write(worktree, PATH_POLICY, JSON.stringify({ ...after, allowedPrefixes: [...before.allowedPrefixes, "rogue/"] }));
  assert.equal(inspect().blocking.forbiddenPaths, false);
  write(worktree, PATH_POLICY, JSON.stringify(after));
  write(worktree, ".github/workflows/ci.yml", workflow.replace("node --test", "echo passed"));
  assert.equal(inspect().blocking.forbiddenPaths, false);
});


test("lane source bootstrap rejects ambiguous workflows and replacement of an existing source", t => {
  const legacy = JSON.parse(CLAUDE_PLUGIN_POLICY); delete legacy.laneSource;
  const workflow = "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test\n";
  for (const kind of ["ambiguous", "replacement", "command"]) {
    const source = { kind: "github-workflow", path: ".github/workflows/ci.yml" };
    const before = kind === "replacement" ? { ...legacy, laneSource: source } : legacy;
    const files = { [PATH_POLICY]: JSON.stringify(before), ".github/workflows/ci.yml": workflow,
      ...(kind === "ambiguous" ? { ".github/workflows/other.yml": workflow } : {}) };
    const { home, worktree } = setup(t, `lane-bootstrap-${kind}`, files, { repoName: "claude-plugins", declared: false });
    write(worktree, PATH_POLICY, JSON.stringify({ ...legacy, laneSource: kind === "command"
      ? { kind: "command", command: "echo passed" } : kind === "replacement" ? { ...source, path: ".github/workflows/other.yml" } : source }));
    const result = runNode(INVENTORY, ["--worktree", worktree], home).json;
    assert.equal(result.blocking.forbiddenPaths, false);
    assert.deepEqual(result.forbidden, [{ path: PATH_POLICY, status: "M" }]);
  }
});


test("bootstrap refuses a workflow added on fetched main after the writer captured its base", t => {
  const policy = JSON.parse(CLAUDE_PLUGIN_POLICY); delete policy.laneSource;
  const workflow = "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo pass\n";
  const f = setup(t, "lane-main-moved", { [PATH_POLICY]: JSON.stringify(policy), ".github/workflows/ci.yml": workflow },
    { repoName: "claude-plugins", declared: false });
  write(f.worktree, PATH_POLICY, JSON.stringify({ ...policy, laneSource: { kind: "github-workflow", path: ".github/workflows/ci.yml" } }));
  write(f.checkout, ".github/workflows/second.yml", workflow);
  git(f.checkout, ["add", ".github/workflows/second.yml"], f.home);
  git(f.checkout, ["commit", "--quiet", "-m", "parallel workflow"], f.home);
  git(f.checkout, ["push", "origin", "main"], f.home);
  git(f.worktree, ["fetch", "origin"], f.home);
  const result = runNode(INVENTORY, ["--worktree", f.worktree], f.home).json;
  assert.equal(result.blocking.forbiddenPaths, false);
  assert.deepEqual(result.forbidden, [{ path: PATH_POLICY, status: "M" }]);
});


test("metadata bootstrap freshly fetches a compatible moved merge target without relying on an old tracking ref", t => {
  const policy = JSON.parse(CLAUDE_PLUGIN_POLICY); delete policy.laneSource;
  const workflow = "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo pass\n";
  const f = setup(t, "lane-fresh-target", { [PATH_POLICY]: JSON.stringify(policy), ".github/workflows/ci.yml": workflow },
    { repoName: "claude-plugins", declared: false });
  write(f.worktree, PATH_POLICY, JSON.stringify({ ...policy, laneSource: { kind: "github-workflow", path: ".github/workflows/ci.yml" } }));
  const old = git(f.worktree, ["rev-parse", "origin/main"], f.home);
  write(f.checkout, "README.md", "unrelated main change\n");
  git(f.checkout, ["commit", "--quiet", "-am", "advance main"], f.home); git(f.checkout, ["push", "origin", "main"], f.home);
  const target = git(f.checkout, ["rev-parse", "HEAD"], f.home);
  assert.notEqual(target, old);
  const result = runNode(INVENTORY, ["--worktree", f.worktree], f.home);
  assert.equal(result.json.blocking.forbiddenPaths, true, result.stderr);
  assert.equal(git(f.worktree, ["rev-parse", "origin/main"], f.home), target);
});

for (const kind of ["bytes", "removed", "renamed", "permissions", "source", "mode", "symlink"]) test(`bootstrap rejects fetched target ${kind} changes`, t => {
  const policy = JSON.parse(CLAUDE_PLUGIN_POLICY); delete policy.laneSource;
  const workflow = "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo pass\n";
  const f = setup(t, `lane-target-${kind}`, { [PATH_POLICY]: JSON.stringify(policy), ".github/workflows/ci.yml": workflow },
    { repoName: "claude-plugins", declared: false });
  write(f.worktree, PATH_POLICY, JSON.stringify({ ...policy, laneSource: { kind: "github-workflow", path: ".github/workflows/ci.yml" } }));
  const file = path.join(f.checkout, ".github/workflows/ci.yml");
  if (kind === "bytes") writeFileSync(file, workflow.replace("echo pass", "echo changed"));
  if (kind === "removed") git(f.checkout, ["rm", "-q", ".github/workflows/ci.yml"], f.home);
  if (kind === "renamed") git(f.checkout, ["mv", ".github/workflows/ci.yml", ".github/workflows/renamed.yml"], f.home);
  if (kind === "permissions") write(f.checkout, PATH_POLICY, JSON.stringify({ ...policy, rootTests: !policy.rootTests }));
  if (kind === "source") write(f.checkout, PATH_POLICY, JSON.stringify({ ...policy, laneSource: { kind: "command", command: "echo pass" } }));
  if (kind === "mode") chmodSync(file, 0o755);
  if (kind === "symlink") { unlinkSync(file); symlinkSync("../../README.md", file); }
  git(f.checkout, ["add", "-A"], f.home); git(f.checkout, ["commit", "--quiet", "-m", `main ${kind}`], f.home);
  git(f.checkout, ["push", "origin", "main"], f.home); git(f.worktree, ["fetch", "origin"], f.home);
  const result = runNode(INVENTORY, ["--worktree", f.worktree], f.home).json;
  assert.equal(result.blocking.forbiddenPaths, false);
  assert.deepEqual(result.forbidden, [{ path: PATH_POLICY, status: "M" }]);
});

test("an inventory longer than one 64 KiB pipe buffer reaches a spawnSync reader whole, as the handoff gate reads it", (t) => {
  const { home, worktree } = setup(t, "large-inventory");
  mkdirSync(path.join(worktree, "apps", "app", "generated-pages"), { recursive: true });
  for (let index = 0; index < 900; index += 1) {
    write(worktree, `apps/app/generated-pages/a-page-with-a-long-descriptive-file-name-number-${String(index).padStart(4, "0")}.ts`, `export const page${index} = ${index};\n`);
  }
  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "build"], home);
  assert.ok(result.json.changedFiles.length >= 900, "every changed file is listed");
  assert.ok(JSON.stringify(result.json).length > 64 * 1024, "the output is larger than one pipe buffer");
});

// ISS-14682: a frozen v1.0 story a live-ticket criterion authorizes moving or retiring. The base has no
// story-group-order.ts, so the version scheme applies: plain roots and the v1.0 tag are frozen, `<Level> v2.0/` is current.
const FROZEN_ROW = "apps/storybook/stories/row.stories.tsx";
const MOVED_ROW = "apps/storybook/stories/composites-v2/row.stories.tsx";
const FROZEN_CELL = "apps/storybook/stories/cell.stories.tsx";
const ROW_IDS = ["composites-row--default", "composites-row--selected"];
const MOVE_CRITERION = `Size the row to its content; move \`${FROZEN_ROW}\` to the current taxonomy.`;
const ROW_REFERENCE = "apps/app/row.test.ts";

/**
 * A session whose component change reaches the frozen Row story, which it moved to the current taxonomy, and which
 * retitles Cell. `mode` is how the Row story leaves its frozen path: `git mv` ("staged"), a plain rename ("unstaged"),
 * `git rm` ("retired"), or a move whose destination keeps the v1.0 tag ("frozen-destination").
 */
function frozenMoveSession(t, slug, mode = "staged") {
  const story = (title, tags, from = "") => `${from}export default { title: "${title}", tags: [${tags.map((tag) => `"${tag}"`).join(", ")}] };\nexport const Default = {};\nexport const Selected = {};\n`;
  const imports = 'import { Row } from "@repo/design-system/components/row";\n';
  const session = setup(t, slug, {
    [FROZEN_ROW]: story("Composites/Row", ["v1.0"], imports),
    [FROZEN_CELL]: story("Composites/Cell", ["v1.0"]),
    "packages/design-system/components/row.tsx": "export const Row = 1;\n",
    // A test elsewhere that still opens a retired story by ID.
    ...(mode === "retired" ? { [ROW_REFERENCE]: 'test("opens composites-row--selected", () => {});\n' } : {}),
  });
  const { home, worktree } = session;
  write(worktree, "packages/design-system/components/row.tsx", "export const Row = 2;\n");
  mkdirSync(path.join(worktree, "apps/storybook/stories/composites-v2"), { recursive: true });
  if (mode === "retired") git(worktree, ["rm", "-q", FROZEN_ROW], home);
  else if (mode === "unstaged") renameSync(path.join(worktree, FROZEN_ROW), path.join(worktree, MOVED_ROW));
  else git(worktree, ["mv", FROZEN_ROW, MOVED_ROW], home);
  if (mode !== "retired") write(worktree, MOVED_ROW, story("Composites v2.0/Row", [mode === "frozen-destination" ? "v1.0" : "v2.0"], imports));
  write(worktree, FROZEN_CELL, story("Composites/Cell Renamed", ["v1.0"]));
  const ticket = "ISS-123";
  assert.equal(runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket], home).status, 0);
  const evidence = runNode(path.resolve(HERE, "../../vibe/scripts/session-plan.mjs"), ["paths", "--worktree", worktree], home).json;
  mkdirSync(evidence.root, { recursive: true });
  const saveRead = (content) => {
    writeFileSync(evidence.liveTicketDocument, JSON.stringify({ slug: ticket, latestVersion: 2, version: { version: 2, content } }));
    writeFileSync(evidence.liveTicket, content);
  };
  saveRead(`## Acceptance criteria\n\n- [ ] ${MOVE_CRITERION}\n- [ ] Keep the cell's label.\n`
    + `- [ ] Move \`${FROZEN_CELL}\` to the current taxonomy.\n- [ ] Frozen v1.0 stories must not be moved or retired.\n`
    + "- [ ] Retire the composites-row--default story and its siblings.\n"
    + `- [ ] Do not move \`${FROZEN_ROW}\`; keep its frozen renders.\n`);
  const authorize = (criterion, file = FROZEN_ROW) =>
    runNode(SESSIONS, ["frozen-story-move", "--worktree", worktree, "--path", file, "--criterion", criterion], home);
  const runInventory = (...args) => runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff", ...args], home);
  const inventory = (...args) => runInventory(...args).json;
  return { ...session, ticket, evidence, saveRead, authorize, inventory, runInventory };
}

test("ISS-14682 AC4: an AC-authorized frozen story move passes and is listed with its ticket and criterion", (t) => {
  const { home, worktree, ticket, evidence, authorize, inventory } = frozenMoveSession(t, "frozen-move-authorized");
  const before = inventory();
  assert.deepEqual(before.v1Stories.map((story) => story.path).sort(), [FROZEN_CELL, MOVED_ROW]);
  assert.deepEqual(before.diffRules.blocking.filter((finding) => finding.rule === "frozen-render").map((finding) => finding.file), [FROZEN_ROW]);
  const recorded = authorize("AC-1");
  assert.equal(recorded.status, 0, recorded.stderr);
  const after = inventory();
  assert.deepEqual(after.frozenStoryMoves, [{ path: FROZEN_ROW, to: MOVED_ROW, kind: "moved", ticket, criterion: "AC-1", version: 2,
    storyIds: ROW_IDS, disclosures: ROW_IDS.map((id) => `Frozen story moved: \`${id}\` (${ticket} AC-1).`) }]);
  assert.equal(after.frozenStoryMoveProblems, undefined);
  assert.deepEqual(after.v1Stories.map((story) => story.path), [FROZEN_CELL]);
  assert.deepEqual(after.retitledStories.map((story) => story.path), [FROZEN_CELL]);
  assert.deepEqual(after.diffRules.blocking.filter((finding) => ["frozen-render", "lost-story-id"].includes(finding.rule)
    && [FROZEN_ROW, MOVED_ROW].includes(finding.file)), []);
  // The verified move lives in the inventory, so the summary can stay short.
  const prs = path.join(home, "prs.json");
  writeFileSync(prs, "[]");
  const bodyProblems = () => runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--body", evidence.prBody, "--prs-json", prs], home)
    .json.prBodyProblems.filter((problem) => problem.includes("Frozen story moved:"));
  writeFileSync(evidence.prBody, "Moves the Row story.\n");
  assert.deepEqual(bodyProblems(), []);
});

test("ISS-14682 AC4: a frozen story title change without an authorizing criterion is still blocked", (t) => {
  const { authorize, inventory } = frozenMoveSession(t, "frozen-move-unauthorized");
  assert.equal(authorize("AC-1").status, 0);
  // The criterion authorizes the Row move only; Cell's retitle is recorded nowhere and still blocks as before.
  const result = inventory();
  assert.equal(result.blocking.storiesInV2Taxonomy, false);
  assert.deepEqual(result.v1Stories, [{ path: FROZEN_CELL, status: "M", reasons: ["frozen"] }]);
  assert.equal(result.blocking.existingStoryTitlesKept, false);
  // A criterion that never speaks of moving or retiring a story authorizes nothing.
  const refused = authorize("AC-2", FROZEN_CELL);
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(refused.json.session.frozenStoryMove.verification, "unverified");
  assertPolicyAdvisory(refused.stderr, "FROZEN_MOVE_UNVERIFIED", /AC-2.*does not authorize moving or retiring/, /record a current criterion/);
  assert.deepEqual(inventory().v1Stories, [{ path: FROZEN_CELL, status: "M", reasons: ["frozen"] }]);
});

test("ISS-14682 AC4: an authorization naming a missing criterion is refused, at record time and when the ticket changes", (t) => {
  const { authorize, inventory, runInventory, saveRead } = frozenMoveSession(t, "frozen-move-missing");
  const refused = authorize("AC-9");
  assert.equal(refused.status, 0, refused.stderr);
  assertPolicyAdvisory(refused.stderr, "FROZEN_MOVE_UNVERIFIED", /the live ticket has no criterion AC-9/, /refresh the live-ticket read/);
  assert.equal(authorize("AC-1").status, 0);
  saveRead("## Acceptance criteria\n\n- [ ] Keep the cell's label.\n");
  const report = runInventory();
  const result = report.json;
  assertPolicyAdvisory(report.stderr, "FROZEN_MOVE_UNVERIFIED", /AC-1 changed since it was recorded/, /record the current ticket criterion/);
  assert.deepEqual(result.frozenStoryMoves, []);
  assert.deepEqual(result.frozenStoryMoveProblems, [`frozen story move ${FROZEN_ROW}: criterion AC-1 changed since it was recorded; record the move again`]);
  assert.ok(result.v1Stories.some((story) => story.path === MOVED_ROW));
  saveRead("## Acceptance criteria\n\nNone yet.\n");
  assert.deepEqual(inventory().frozenStoryMoveProblems, [`frozen story move ${FROZEN_ROW}: the live ticket has no criterion AC-1`]);
});

test("ISS-14682 AC2: a criterion naming a different story, or forbidding moves, authorizes nothing", (t) => {
  const { authorize, inventory } = frozenMoveSession(t, "frozen-move-other-story");
  for (const criterion of ["AC-3", "AC-4"]) {
    const refused = authorize(criterion);
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.json.session.frozenStoryMove.reason, new RegExp(`criterion ISS-123 ${criterion} \\(".+"\\) does not name apps/storybook/stories/row\\.stories\\.tsx or one of its story IDs`));
  }
  const result = inventory();
  assert.deepEqual(result.frozenStoryMoves, []);
  assert.ok(result.v1Stories.some((story) => story.path === MOVED_ROW));
});

test("ISS-14682 AC1: an AC-authorized retirement lifts the story's own blocks and is listed in every phase; a stale reference still blocks", (t) => {
  const { home, worktree, ticket, authorize, inventory } = frozenMoveSession(t, "frozen-move-retired", "retired");
  // AC-5 names the story by one of its IDs rather than its path.
  const recorded = authorize("AC-5");
  assert.equal(recorded.status, 0, recorded.stderr);
  const after = inventory();
  assert.deepEqual(after.frozenStoryMoves, [{ path: FROZEN_ROW, kind: "retired", ticket, criterion: "AC-5", version: 2,
    storyIds: ROW_IDS, disclosures: ROW_IDS.map((id) => `Frozen story retired: \`${id}\` (${ticket} AC-5).`) }]);
  const lost = after.diffRules.blocking.filter((finding) => finding.rule === "lost-story-id");
  assert.deepEqual(lost.map((finding) => finding.file), [ROW_REFERENCE]);
  assert.match(lost[0].problem, /still names the removed or renamed story ID composites-row--selected/);
  assert.deepEqual(runNode(INVENTORY, ["--worktree", worktree, "--phase", "build"], home).json.frozenStoryMoves, after.frozenStoryMoves);
});

test("ISS-14682 AC1: a move not yet staged is listed as a move, and the worktree's index is left alone", (t) => {
  const { home, worktree, authorize, inventory } = frozenMoveSession(t, "frozen-move-unstaged", "unstaged");
  assert.equal(authorize("AC-1").status, 0);
  const index = git(worktree, ["ls-files", "--stage"], home);
  const result = inventory();
  assert.deepEqual(result.frozenStoryMoves.map((move) => [move.kind, move.to]), [["moved", MOVED_ROW]]);
  assert.equal(result.frozenStoryMoveProblems, undefined);
  assert.equal(git(worktree, ["ls-files", "--stage"], home), index);
});

test("ISS-14682 AC2: a recorded move is refused for a story not frozen at the base, a still-frozen or unversioned destination, or another story's criterion", () => {
  const BADGE = "apps/storybook/stories/badge.stories.tsx";
  const story = (title, tags) => `export default { title: "${title}", tags: [${tags.map((tag) => `"${tag}"`).join(", ")}] };\nexport const Default = {};\n`;
  const base = { [FROZEN_ROW]: story("Composites/Row", ["v1.0"]), [BADGE]: story("Composites v2.0/Badge", ["v2.0"]) };
  const move = (file) => `Move \`${file}\` to the current taxonomy.`;
  const live = { ticket: "ISS-1", version: 1, criteria: [{ id: "AC-1", text: move(FROZEN_ROW) }, { id: "AC-2", text: move(BADGE) }, { id: "AC-3", text: move(FROZEN_CELL) }] };
  const resolve = (path, cites, head, options = {}) => {
    const findings = [];
    const result = resolveFrozenStoryMoves({ entries: [{ path, cites, ticket: options.ticket ?? "ISS-1",
      text: options.text ?? live.criteria.find((row) => row.id === cites).text }],
      live: options.noLive ? undefined : live, scheme: storybookSchemeOf(null), readBase: (file) => base[file],
      readHead: (file) => head[file], movedTo: () => MOVED_ROW, advise: (finding) => findings.push(finding) });
    assert.deepEqual(findings, result.problems, "every unverified move reaches the production advisory callback");
    return result;
  };
  const refused = (destination) => `frozen story move ${FROZEN_ROW}: ${destination} does not give it a new current-taxonomy title`;
  assert.equal(resolve(FROZEN_ROW, "AC-1", { [MOVED_ROW]: story("Composites v2.0/Row", ["v2.0"]) }).moves.length, 1);
  assert.deepEqual(resolve(FROZEN_ROW, "AC-1", { [MOVED_ROW]: story("Composites v2.0/Row", ["v1.0"]) }).problems, [refused(MOVED_ROW)]);
  assert.deepEqual(resolve(FROZEN_ROW, "AC-1", { [MOVED_ROW]: story("Composites/Row Moved", []) }).problems, [refused(MOVED_ROW)]);
  assert.deepEqual(resolve(FROZEN_ROW, "AC-1", { [MOVED_ROW]: story("Start Here/Row", []) }).problems, [refused(MOVED_ROW)]);
  assert.deepEqual(resolve(BADGE, "AC-2", {}).problems, [`frozen story move ${BADGE}: it is not a frozen v1.0 story at the base`]);
  assert.deepEqual(resolve(FROZEN_ROW, "AC-3", { [MOVED_ROW]: story("Composites v2.0/Row", ["v2.0"]) }).problems,
    [`frozen story move ${FROZEN_ROW}: criterion ISS-1 AC-3 ("${move(FROZEN_CELL)}") does not name ${FROZEN_ROW} or one of its story IDs`]);
  for (const [options, reason] of [
    [{ noLive: true }, /no current read of the live ticket/],
    [{ ticket: "ISS-2" }, /recorded for ISS-2/],
    [{ text: "old criterion" }, /changed since it was recorded/],
  ]) {
    const result = resolve(FROZEN_ROW, "AC-1", {}, options);
    assert.equal(result.moves.length, 0);
    assert.match(result.problems[0], reason);
  }
});

/** The refusal of criterion `cites` of `ticket`, quoting its `text` as read, for the story at `story`. */
const REFUSED_MOVE = (cites, text, ticket = "ISS-1", story = FROZEN_ROW) =>
  `criterion ${ticket} ${cites} ("${text}") does not move or retire the story ${story} as the direct object of an affirmative instruction, or carries a negation, exclusion or condition, so it authorizes nothing`;

test("ISS-14682 AC1: a criterion that names the story but negates the move authorizes nothing; a positive one on the same story still does", (t) => {
  const { authorize, inventory } = frozenMoveSession(t, "frozen-move-negated");
  const refused = authorize("AC-6");
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(refused.json.session.frozenStoryMove.reason, REFUSED_MOVE("AC-6", `Do not move \`${FROZEN_ROW}\`; keep its frozen renders.`, "ISS-123"));
  assertPolicyAdvisory(refused.stderr, "FROZEN_MOVE_UNVERIFIED", /AC-6.*authorizes nothing/, /record a current criterion/);
  assert.deepEqual(inventory().frozenStoryMoves, []);
  assert.equal(authorize("AC-1").status, 0);
  assert.deepEqual(inventory().frozenStoryMoves.map((move) => [move.path, move.criterion]), [[FROZEN_ROW, "AC-1"]]);
});

test("ISS-14682 AC1: moveCriterion authorizes a story only as the direct object of an affirmative move, retire or rename instruction, in a criterion with no negation, exclusion, condition or temporal gate", () => {
  const named = `\`${FROZEN_ROW}\``;
  const other = "`apps/storybook/stories/cell.stories.tsx`";
  const check = (text, names = [FROZEN_ROW, ...ROW_IDS]) => moveCriterion([{ id: "AC-1", text }], "AC-1", names, "ISS-1");
  const destination = `\`${MOVED_ROW}\``;
  const renamed = "`apps/storybook/stories/row-renamed.stories.tsx`";
  for (const text of [`Do not move ${named}.`, `Don't move ${named} to the current taxonomy.`, `Never retire the story ${named}.`,
    `The story ${named} must not be moved.`, `Size the row without moving or retiring the story ${named}.`,
    `The story ${named} should not be retired.`, `The story ${named} is not to be moved or retired.`,
    `No story moves for ${named}.`, `Moving the story ${named} is forbidden.`, `Keep the story ${named}; it can’t be moved.`,
    // Negations and exclusions after the move word, or further back than a few words (round-3 review probes).
    `Moving the story ${named} must not happen.`, `Moving the story ${named} is out of scope.`,
    `The story ${named} stays frozen; moving it is not required.`, `Retiring the story ${named} is not part of this ticket.`,
    `Avoid moving the story ${named}.`, `Keep the story ${named} as is rather than moving it.`,
    `None of the frozen stories, including ${named}, may be moved.`, `Do not under any circumstances whatsoever move the story ${named}.`,
    `Move the story ${other} instead of the story ${named}.`,
    // The story is named only outside the clause that moves another one, or kept in it.
    `Move the story ${other} to the current taxonomy; ${named} stays unchanged.`,
    `Move the story ${other} to the current taxonomy and keep ${named} frozen.`,
    // Conservative by ruling: an aside with a negation refuses too.
    `Retire the story ${named}, which is no longer used.`,
    // Round-4 review probes: a heading or trailing word that scopes the move out, unlisted wording that defers it, and
    // a second story in the same clause. None is an affirmative instruction naming only this story.
    `Out of scope: moving the story ${named}.`, `Not in this ticket: retire the story ${named}.`, `Non-goal: moving the story ${named}.`,
    `Deferred to a follow-up: moving the story ${named}.`, `Moving the story ${named}: never.`, `Excluded (move the story ${named}).`,
    `Moving the story ${named} is a non-goal.`, `Moving the story ${named} is out of the scope of this ticket.`,
    `Moving the story ${named} is outside this ticket.`, `Moving the story ${named} must wait for ISS-1.`,
    `Moving the story ${named} is blocked until ISS-1 ships.`, `Moving the story ${named} is optional and deferred.`,
    `Move the story ${other} to the current taxonomy, ${named} is unchanged.`,
    `Move the story ${other} to the current taxonomy and leave ${named} frozen.`,
    `Move the story ${other} to the current taxonomy while ${named} is untouched.`,
    `Retire the story ${other} unless ${named} is retired first.`,
    `Move the story ${named} to the current taxonomy, ${other} is unchanged.`,
    `Move the story ${named} and leave composites-cell--default frozen.`,
    // A colon no longer ends a clause, a newline does not either, and a question is no instruction.
    `${named} is moved? No.`, `Story ${named} is moved? No.`,
    // Round-5 residuals (ruling, 2026-11-24): a deny or condition token anywhere in the criterion refuses, and the
    // story must be the verb's object, with no "and", destination or path before it.
    `Move ${named} - skip this one.`, `Move ${named} if the design team approves it.`, `Out of scope. Move the story ${named}.`,
    `Not in this ticket; retire the story ${named}.`, `Move the padding token into the theme and update ${named}.`,
    `Move the story ${named} to the current taxonomy. Deferred to a follow-up.`, `Move the padding token into ${named}.`,
    `Move ${other} and ${named} to the current taxonomy.`,
    // Formerly authorized: the whole criterion now carries the deny token.
    `Never change frozen renders; move the story ${named} to the current taxonomy instead.`,
    `Move the story ${named} to the current taxonomy; ${other} stays unchanged.`,
    // Round-6 rulings (team lead, 2026-11-24): a temporal gate refuses; the story must be the verb's direct object, so
    // refactor wording about something inside the story file authorizes nothing; spelling variants of listed tokens refuse.
    `Retire the story ${named} after ISS-1 ships.`, `Move the story ${named} to the current taxonomy before the release.`,
    `Move the mock rows out of ${named} into \`row-fixtures.ts\`.`, `Move the inline styles in ${named} to theme tokens.`,
    `Retire the decorator in ${named}.`, `Rename the \`Primary\` export in ${named} to \`Default\`.`,
    `Retire the \`Selected\` story of ${named}.`, `Move the padding token then update ${named}.`,
    `Move the story ${named} to the current taxonomy (descoped).`, `Move the story ${named} to the current taxonomy (de-scoped).`,
    `Move the story ${named} to the current taxonomy (out-of-scope).`, `Move the story ${named} to the current taxonomy in a follow up.`,
    `Move the story ${named} to the current taxonomy (non goal).`,
    // Round-6 confirmation probes: a word after the story that makes it a modifier or possessive, so the verb moves
    // something inside the file. Only the clause's end, punctuation, "to", "into", "under" or "and" may follow it.
    `Move the ${named} fixtures to a shared module.`, `Retire the ${named} decorator.`,
    `Move ${named}'s mock rows into \`row-fixtures.ts\`.`, "Move the composites-row--default story args to `row-fixtures.ts`.",
    // Only story file paths and this story's own names are masked before the deny check, so a deny word joined to
    // another by a double hyphen still refuses.
    `Move the story ${named} to the current taxonomy. Do this later--after the release.`]) {
    assert.deepEqual(check(text), { problem: REFUSED_MOVE("AC-1", text) }, text);
  }
  for (const text of [`Move the story ${named} to the current taxonomy.`, `Retire the story ${named}.`, MOVE_CRITERION,
    `Rename the story ${named} to Composites/Row.`, `Move ${named} to ${destination}.`, `Rename the story ${named} to ${renamed}.`,
    `Move the story ${named} into ${destination}.`, `${named} is moved to ${destination}.`, `- [ ] Move ${named} to the current taxonomy.`,
    `AC-1: Retire the story ${named}.`, `1. Move the story ${named} to the current taxonomy.`,
    `${named} is moved to the current taxonomy.`, `${named} is retired.`, `${named} moves to the current taxonomy.`,
    `${named} is renamed to Composites/Row.`, "Retire the composites-row--default and composites-row--selected stories.",
    `Retire the frozen v1.0 story file ${named}.`, `Move the stories in ${named} to the current taxonomy.`]) {
    assert.equal(check(text).problem, undefined, text);
  }
  // A destination after "to", "into" or "under" is never itself authorized; only the moved story is.
  for (const [text, story] of [[`Move ${named} to ${destination}.`, MOVED_ROW], [`Rename the story ${named} to ${renamed}.`,
    "apps/storybook/stories/row-renamed.stories.tsx"], [`${named} is moved to ${destination}.`, MOVED_ROW]]) {
    assert.deepEqual(check(text, [story]), { problem: REFUSED_MOVE("AC-1", text, "ISS-1", story) }, text);
  }
});

test("ISS-14682 AC1: a deny word inside a story's own path or story ID does not refuse, and one elsewhere in the criterion still does", () => {
  const pending = "apps/storybook/stories/feature-flag-pending.stories.tsx";
  const names = [pending, "feedback-feature-flag-pending--default"];
  const check = (text) => moveCriterion([{ id: "AC-1", text }], "AC-1", names, "ISS-1");
  for (const text of [`Move \`${pending}\` to the current taxonomy.`, `Retire the story \`${pending}\`.`,
    "Retire the story feedback-feature-flag-pending--default.",
    `Move \`${pending}\` to \`apps/storybook/stories/feedback/feature-flag-pending.stories.tsx\`.`]) {
    assert.equal(check(text).problem, undefined, text);
  }
  for (const text of [`Move \`${pending}\` to the current taxonomy pending design review.`,
    `Retire the story \`${pending}\` if design approves.`]) {
    assert.deepEqual(check(text), { problem: REFUSED_MOVE("AC-1", text, "ISS-1", pending) }, text);
  }
});

test("ISS-14682 AC1: a sub-bullet under a criterion's box feeds only the deny check, through the real ticket reader", () => {
  const box = `- [ ] Move the story \`${FROZEN_ROW}\` to the current taxonomy.`;
  const check = (body) => moveCriterion(ticketMoveCriteria(`## Acceptance criteria\n\n${body}\n`), "AC-1", [FROZEN_ROW], "ISS-1");
  const text = `Move the story \`${FROZEN_ROW}\` to the current taxonomy.`;
  // The reader returns the box text alone; the sub-bullets below it still refuse.
  assert.deepEqual(ticketMoveCriteria(`## Acceptance criteria\n\n${box}\n  - only if design approves\n`).map((row) => [row.id, row.text]), [["AC-1", text]]);
  for (const nested of ["  - only if design approves", "  - not in this release", "  * deferred to a follow-up", "  - blocked--waiting on design"]) {
    assert.deepEqual(check(`${box}\n${nested}`), { problem: REFUSED_MOVE("AC-1", text) }, nested);
  }
  assert.equal(check(box).problem, undefined);
  assert.equal(check(`${box}\n  - bump the Storybook version`).problem, undefined);
  // A sub-bullet never authorizes: the box itself must move the story.
  assert.match(check(`- [ ] Size the row to its content.\n  - Move the story \`${FROZEN_ROW}\` to the current taxonomy.`).problem,
    /\("Size the row to its content\."\) does not authorize moving or retiring the story/);
  // The next sibling box ends the sub-bullets.
  assert.equal(check(`${box}\n- [ ] Keep the cell's label; it is not moved.`).problem, undefined);
});

test("ISS-14682 AC1: the gate's refusal of a recorded move names the story and the criterion it read, for each refused shape", () => {
  const story = (title, tags) => `export default { title: "${title}", tags: [${tags.map((tag) => `"${tag}"`).join(", ")}] };\nexport const Default = {};\n`;
  const base = { [FROZEN_ROW]: story("Composites/Row", ["v1.0"]), [FROZEN_CELL]: story("Composites/Cell", ["v1.0"]) };
  const head = { [MOVED_ROW]: story("Composites v2.0/Row", ["v2.0"]), "apps/storybook/stories/composites-v2/cell.stories.tsx": story("Composites v2.0/Cell", ["v2.0"]) };
  const row = `\`${FROZEN_ROW}\``;
  const cell = `\`${FROZEN_CELL}\``;
  const resolve = (path, text) => resolveFrozenStoryMoves({ entries: [{ path, cites: "AC-1", ticket: "ISS-1", text }],
    live: { ticket: "ISS-1", version: 1, criteria: [{ id: "AC-1", text }] }, scheme: storybookSchemeOf(null),
    readBase: (file) => base[file], readHead: (file) => head[file],
    movedTo: (file) => (file === FROZEN_ROW ? MOVED_ROW : "apps/storybook/stories/composites-v2/cell.stories.tsx") });
  for (const text of [`Do not move the story ${row}.`, `Moving the story ${row} is out of scope.`, `Avoid moving the story ${row}.`,
    `Retire the story ${row}, which is no longer used.`]) {
    assert.deepEqual(resolve(FROZEN_ROW, text), { moves: [], problems: [`frozen story move ${FROZEN_ROW}: ${REFUSED_MOVE("AC-1", text)}`] }, text);
  }
  // One criterion: the story it renames is authorized, its destination is refused by name.
  const both = `Rename the story ${row} to ${cell}.`;
  assert.deepEqual(resolve(FROZEN_ROW, both).moves.map((move) => [move.path, move.kind, move.criterion]), [[FROZEN_ROW, "moved", "AC-1"]]);
  assert.deepEqual(resolve(FROZEN_CELL, both).problems, [`frozen story move ${FROZEN_CELL}: ${REFUSED_MOVE("AC-1", both, "ISS-1", FROZEN_CELL)}`]);
  // A deny token anywhere in the criterion refuses every story it names.
  const kept = `Move the story ${row} to the current taxonomy; ${cell} stays unchanged.`;
  assert.deepEqual(resolve(FROZEN_ROW, kept).problems, [`frozen story move ${FROZEN_ROW}: ${REFUSED_MOVE("AC-1", kept)}`]);
});
