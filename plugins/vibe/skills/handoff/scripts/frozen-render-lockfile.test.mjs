import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { frozenAffectedStoryFiles, frozenBaseInputDigests, frozenGlobalInputAffectsRender, frozenInputs } from "./frozen-render.mjs";
import { lockfileChangesImporterResolution } from "./lockfile-manifest.mjs";
import { run } from "./diff-rules-test-fixture.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// The render manifests come from the provider this repository ships, so these run bound to it.
bindProviderInProcess(after);

const ROOTS = ["apps/storybook", "packages/design-system", "packages/app"];
const LOCKFILE = "pnpm-lock.yaml";

// The shape pnpm 11 writes: an environment document, then the workspace document. apps/storybook links to the
// design system, which links to analytics; apps/api is reachable from none of the render manifests' importers.
const ENVIRONMENT = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.14.0
        version: 12.14.0

packages:

  pnpm@12.14.0:
    resolution: {integrity: sha512-pnpm}

snapshots:

  pnpm@12.14.0: {}
`;

function workspace({ storybookDnd = "6.3.1(react@19.2.9)", tslib = "2.8.1", reactIntegrity = "sha512-react", apiZod = "4.3.6",
  analyticsLinks = "", storybookSpecifier = "^6.3.1", analyticsDate = "4.1.0" } = {}) {
  return `---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  apps/api:
    dependencies:
      zod:
        specifier: ^4.3.0
        version: ${apiZod}

  apps/storybook:
    dependencies:
      '@dnd-kit/core':
        specifier: ${storybookSpecifier}
        version: ${storybookDnd}
      '@repo/design-system':
        specifier: workspace:*
        version: link:../../packages/design-system
      tw3:
        specifier: npm:tailwindcss@3.4.17
        version: tailwindcss@3.4.17

  packages/analytics:
    dependencies:
      date-fns:
        specifier: ^4.1.0
        version: ${analyticsDate}${analyticsLinks}

  packages/design-system:
    dependencies:
      '@repo/analytics':
        specifier: workspace:*
        version: link:../analytics
      react:
        specifier: ^19.2.0
        version: 19.2.9

packages:

  '@dnd-kit/core@6.3.1':
    resolution: {integrity: sha512-dnd}

  '@dnd-kit/core@6.3.2':
    resolution: {integrity: sha512-dnd2}

  date-fns@4.1.0:
    resolution: {integrity: sha512-date}

  date-fns@4.2.0:
    resolution: {integrity: sha512-date2}

  react@19.2.9:
    resolution: {integrity: ${reactIntegrity}}

  tailwindcss@3.4.17:
    resolution: {integrity: sha512-tw}

  tslib@2.8.1:
    resolution: {integrity: sha512-tslib}

  tslib@2.8.2:
    resolution: {integrity: sha512-tslib2}

  zod@4.3.6:
    resolution: {integrity: sha512-zod}

  zod@4.3.7:
    resolution: {integrity: sha512-zod2}

snapshots:

  '@dnd-kit/core@6.3.1(react@19.2.9)':
    dependencies:
      react: 19.2.9
      tslib: ${tslib}

  '@dnd-kit/core@6.3.2(react@19.2.9)':
    dependencies:
      react: 19.2.9
      tslib: ${tslib}

  date-fns@4.1.0: {}

  date-fns@4.2.0: {}

  react@19.2.9: {}

  tailwindcss@3.4.17: {}

  tslib@2.8.1: {}

  tslib@2.8.2: {}

  zod@4.3.6: {}

  zod@4.3.7: {}
`;
}

const lockfile = (options) => ENVIRONMENT + workspace(options);
const changes = (options) => lockfileChangesImporterResolution(lockfile(), lockfile(options), ROOTS);
const ANALYTICS_DESIGN_SYSTEM_LINK = `
      '@repo/design-system':
        specifier: workspace:*
        version: link:../design-system`;

test("the fast empty selection leaves unrelated changed blobs unread (ISS-14395)", () => {
  const story = "apps/storybook/stories/one.stories.tsx";
  const local = "docs/unrelated.md";
  const reads = [];
  const read = (file) => {
    reads.push(file);
    return file === story ? 'export default { title: "Composites v1.0/One" };' : null;
  };
  const files = new Set([story, local]);
  assert.deepEqual(frozenAffectedStoryFiles({
    changed: [{ path: local }],
    stories: [story],
    baseFiles: files,
    headFiles: files,
    baseText: read,
    headText: read,
  }), []);
  assert.ok(reads.includes(story));
  assert.ok(!reads.includes(local));
});

test("a lockfile edit that only rewrites specifiers or adds a workspace link changes no Storybook resolution (ISS-14395)", () => {
  assert.equal(changes({ storybookSpecifier: "^6.3.0" }), false);
  // ISS-13467's lockfile hunk: an importer Storybook reaches gains a link to a workspace package.
  assert.equal(changes({ analyticsLinks: ANALYTICS_DESIGN_SYSTEM_LINK }), false);
  assert.equal(changes({ apiZod: "4.3.7" }), false, "apps/api is not reachable from any render manifest's importer");
  const environmentOnly = lockfile().replace("specifier: 12.14.0\n        version: 12.14.0", "specifier: 12.15.0\n        version: 12.15.0");
  assert.notEqual(environmentOnly, lockfile());
  assert.equal(lockfileChangesImporterResolution(lockfile(), environmentOnly, ROOTS), false);
});

test("a resolved change Storybook can reach counts, directly, through a workspace link or transitively (ISS-14395)", () => {
  assert.equal(changes({ storybookDnd: "6.3.2(react@19.2.9)" }), true, "direct dependency of apps/storybook");
  assert.equal(changes({ analyticsDate: "4.2.0" }), true, "packages/analytics, reached through two workspace links");
  assert.equal(changes({ tslib: "2.8.2" }), true, "transitive snapshot dependency");
  assert.equal(changes({ reactIntegrity: "sha512-other" }), true, "same version, different package body");
  const aliased = lockfile().replace("tailwindcss@3.4.17:\n    resolution: {integrity: sha512-tw}", "tailwindcss@3.4.17:\n    resolution: {integrity: sha512-tw-other}");
  assert.equal(lockfileChangesImporterResolution(lockfile(), aliased, ROOTS), true, "npm alias resolves under its target name");
  const settings = lockfile().replace("autoInstallPeers: true", "autoInstallPeers: false");
  assert.equal(lockfileChangesImporterResolution(lockfile(), settings, ROOTS), true, "lockfile settings");
});

test("a changed patch contributes to frozen inputs only when its package is reachable (ISS-14395)", (t) => {
  const patched = (patches) => lockfile().replace("  excludeLinksFromLockfile: false\n",
    `  excludeLinksFromLockfile: false\n\npatchedDependencies:\n${patches}\n`);
  const original = patched("  tslib@2.8.1: original-hash\n  zod@4.3.6: original-hash");
  const unrelated = patched("  tslib@2.8.1: original-hash\n  zod@4.3.6: new-hash");
  const reachable = patched("  tslib@2.8.1: new-hash\n  zod@4.3.6: original-hash");
  const story = "apps/storybook/stories/one.stories.tsx";
  const fixture = run(t, { base: {
    [story]: 'export default { title: "Composites v1.0/One" };\nexport const Default = {};\n',
    [LOCKFILE]: original,
  }, head: { [LOCKFILE]: reachable } });
  assert.ok(fixture.blocking.some(({ rule }) => rule === "frozen-render"));
  const digest = frozenInputs(fixture.checkout, fixture.baseSha, [story]);
  writeFileSync(path.join(fixture.checkout, LOCKFILE), unrelated);
  const unrelatedDigest = frozenInputs(fixture.checkout, fixture.baseSha, [story]);
  assert.notEqual(unrelatedDigest, digest);
  writeFileSync(path.join(fixture.checkout, LOCKFILE), original);
  assert.equal(frozenInputs(fixture.checkout, fixture.baseSha, [story]), unrelatedDigest);
});

test("transitive file: packages affect selection and cache only when Storybook can reach them", (t) => {
  const story = "apps/storybook/stories/one.stories.tsx";
  const archive = "vendor/ui@2.tgz";
  const directoryFile = "vendor/theme/src/index.ts";
  const unused = "vendor/tools.tgz";
  const original = lockfile()
    .replace("\npackages:", "\npackages:") // the environment document stays untouched
    .replace("  tslib@2.8.1:\n    resolution:", [
      "  'ui@file:" + archive + "':", "    resolution: {integrity: sha512-original, tarball: file:" + archive + "}",
      "  'theme@file:vendor/theme':", "    resolution: {directory: vendor/theme, type: directory}",
      "  'tools@file:" + unused + "':", "    resolution: {integrity: sha512-tools, tarball: file:" + unused + "}",
      "  tslib@2.8.1:", "    resolution:",
    ].join("\n"))
    .replace("  tslib@2.8.1: {}", [
      "  tslib@2.8.1:", "    dependencies:", "      ui: file:" + archive, "      theme: file:vendor/theme",
      "  'ui@file:" + archive + "': {}", "  'theme@file:vendor/theme': {}", "  'tools@file:" + unused + "': {}",
    ].join("\n"))
    .replace("  zod@4.3.6: {}", "  zod@4.3.6:\n    dependencies:\n      tools: file:" + unused);
  const base = {
    [story]: 'export default { title: "Composites v1.0/One" };\nexport const Default = {};\n',
    [LOCKFILE]: original, [archive]: Buffer.from([0, 1, 2]), [directoryFile]: "export const color = 'blue';", [unused]: "original unused",
  };
  const originalFixture = run(t, { base, head: {} });
  const initial = frozenInputs(originalFixture.checkout, originalFixture.baseSha, [story]);
  const originalCache = frozenBaseInputDigests(originalFixture.checkout, originalFixture.baseSha, [story]).get(story);
  for (const [file, content, reachable] of [
    [archive, Buffer.from([0, 1, 3]), true], [directoryFile, "export const color = 'red';", true], [unused, "new unused", false],
    [LOCKFILE, original.replace("sha512-original", "sha512-new"), true],
    [LOCKFILE, original.replace("sha512-tools", "sha512-new"), false],
  ]) {
    const fixture = run(t, { base, head: { [file]: content } });
    assert.equal(fixture.blocking.some(({ rule }) => rule === "frozen-render"), reachable, file);
    assert.equal(frozenInputs(fixture.checkout, fixture.baseSha, [story]) !== initial, reachable, file);
    const next = run(t, { base: { ...base, [file]: content }, head: {} });
    assert.equal(frozenBaseInputDigests(next.checkout, next.baseSha, [story]).get(story) !== originalCache, reachable, file);
  }
});

test("an unreadable, added, removed or reshaped lockfile counts as a change (ISS-14395)", () => {
  assert.equal(lockfileChangesImporterResolution(lockfile(), "original pnpm-lock.yaml\n", ROOTS), true);
  assert.equal(lockfileChangesImporterResolution(null, lockfile(), ROOTS), true);
  assert.equal(lockfileChangesImporterResolution(lockfile(), null, ROOTS), true);
  assert.equal(lockfileChangesImporterResolution(lockfile(), workspace(), ROOTS), true, "document count changed");
  assert.equal(lockfileChangesImporterResolution(lockfile(), lockfile(), []), true, "no importer to judge from");
  const tabbed = lockfile().replace("  apps/storybook:", "\tapps/storybook:");
  assert.equal(lockfileChangesImporterResolution(lockfile(), tabbed, ROOTS), true);
  const flow = lockfile().replace("version: link:../../packages/design-system", "version: {link: x}");
  assert.equal(lockfileChangesImporterResolution(lockfile(), flow, ROOTS), true);
});

test("an unknown patch mapping records a warning and still compares other documents", () => {
  const withUnknown = (text, block = "unknown-a") => text.replace("lockfileVersion: '9.0'", "lockfileVersion: '9.0'\npatchedDependencies: [" + block + "]");
  const before = withUnknown(lockfile());
  const warnings = [];
  assert.equal(lockfileChangesImporterResolution(before, before, ROOTS, { warn: warning => warnings.push(warning) }), false);
  assert.deepEqual(warnings, ["document 1: PNPM_PATCH_MAPPING_UNKNOWN: comparing the raw patchedDependencies block"]);
  assert.equal(lockfileChangesImporterResolution(before, withUnknown(lockfile(), "unknown-b"), ROOTS, { warn: () => {} }), true);
  assert.equal(lockfileChangesImporterResolution(before, withUnknown(lockfile({ tslib: "2.8.2" })), ROOTS, { warn: () => {} }), true);
});

test("the render-manifest rule judges pnpm-lock.yaml by Storybook resolution and keeps the version-only manifest rule (ISS-14395, ISS-14171)", () => {
  assert.equal(frozenGlobalInputAffectsRender(LOCKFILE, new Set(), lockfile(), lockfile({ analyticsLinks: ANALYTICS_DESIGN_SYSTEM_LINK })), false);
  assert.equal(frozenGlobalInputAffectsRender(LOCKFILE, new Set(), lockfile(), lockfile({ tslib: "2.8.2" })), true);
  assert.equal(frozenGlobalInputAffectsRender(LOCKFILE, new Set(), null, lockfile()), true);
});

test("a render manifest edit that only bumps its version or rewrites dependency specifiers changes no render; other fields do (ISS-14395, ISS-14171)", () => {
  const manifest = "apps/storybook/package.json";
  const text = (fields) => JSON.stringify({ name: "storybook", version: "1.0.0", dependencies: { "@dnd-kit/core": "^6.3.1" }, ...fields });
  const affects = (fields) => frozenGlobalInputAffectsRender(manifest, new Set(), text(), text(fields));
  assert.equal(affects({ version: "1.1.0" }), false);
  assert.equal(affects({ dependencies: { "@dnd-kit/core": "^6.3.0" } }), false);
  assert.equal(affects({ dependencies: { "@dnd-kit/core": "^6.3.1", "@repo/analytics": "workspace:*" }, devDependencies: { vitest: "^5.0.0" },
    optionalDependencies: {}, peerDependencies: { react: "^19" } }), false);
  assert.equal(affects({ sideEffects: false }), true);
  assert.equal(affects({ exports: { ".": "./index.ts" } }), true);
  assert.equal(frozenGlobalInputAffectsRender(manifest, new Set(), text(), "not json"), true);
});

test("a lockfile or manifest edit Storybook cannot see selects no frozen story and keeps the frozen inputs; a reachable bump selects all (ISS-14395)", (t) => {
  const first = "apps/storybook/stories/first.stories.tsx";
  const second = "apps/storybook/stories/second.stories.tsx";
  const base = {
    [first]: "export default { title: \"Composites v1.0/First\" };\nexport const Default = {};\n",
    [second]: "export default { title: \"Composites v1.0/Second\" };\nexport const Default = {};\n",
    [LOCKFILE]: lockfile(),
  };
  const linkOnly = run(t, { base, head: { [LOCKFILE]: lockfile({ analyticsLinks: ANALYTICS_DESIGN_SYSTEM_LINK, storybookSpecifier: "^6.3.0" }) } });
  assert.equal(linkOnly.blocking.some((finding) => finding.rule === "frozen-render"), false);
  const digest = frozenInputs(linkOnly.checkout, linkOnly.baseSha, [first]);
  writeFileSync(path.join(linkOnly.checkout, LOCKFILE), lockfile());
  assert.equal(frozenInputs(linkOnly.checkout, linkOnly.baseSha, [first]), digest);

  const manifest = "apps/storybook/package.json";
  const manifestBase = { ...base, [manifest]: JSON.stringify({ name: "storybook", version: "1.0.0", dependencies: { "@dnd-kit/core": "^6.3.1" } }) };
  const specifierOnly = run(t, { base: manifestBase, head: {
    [manifest]: JSON.stringify({ name: "storybook", version: "1.1.0", dependencies: { "@dnd-kit/core": "^6.3.0" } }),
    [LOCKFILE]: lockfile({ storybookSpecifier: "^6.3.0" }),
  } });
  assert.equal(specifierOnly.blocking.some((finding) => finding.rule === "frozen-render"), false);

  const bumped = run(t, { base, head: { [LOCKFILE]: lockfile({ tslib: "2.8.2" }) } });
  const finding = bumped.blocking.find((entry) => entry.rule === "frozen-render");
  assert.ok(finding);
  assert.match(finding.problem, /2 frozen v1\.0 story files/);
  const bumpedDigest = frozenInputs(bumped.checkout, bumped.baseSha, [first]);
  writeFileSync(path.join(bumped.checkout, LOCKFILE), lockfile());
  assert.notEqual(frozenInputs(bumped.checkout, bumped.baseSha, [first]), bumpedDigest);
});
