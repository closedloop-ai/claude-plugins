import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { e2eLaneRequirement, globMatcher, metaTitle, missingE2eSpecs, NO_GRAPH, recordedE2eEvidence, storybookId } from "./e2e-requirement.mjs";
import { targetedE2eCoverage, targetedRecord } from "./pre-pr-lanes.mjs";
import { desktopHarnessFixture, bindProvider, bindProviderInProcess, git, makeHome, passingPnpmPath, PROVIDER_BINDING, PROVIDER_ROOT, SYMPHONY_REMOTE, targetedWitnessFixture, witnessArgs } from "./test-fixtures.mjs";

const PRE_PR_LANES = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
const CONTRACT = JSON.parse(readFileSync(path.join(PROVIDER_ROOT, "provider.json"), "utf8"));
const PROVIDERS = [{ contract: CONTRACT }];
const DECLARED = CONTRACT.data.recipes.e2eRequirement;
const WEB = DECLARED.surfaces.web;
const DESKTOP = DECLARED.surfaces.desktop;
const WEB_LANE = `${path.posix.basename(DECLARED.workflow)}:${WEB.job}`;
const STORY_FRAME = "/iframe.html";
const DESKTOP_LANE = `${path.posix.basename(DECLARED.workflow)}:${DESKTOP.job}`;

// The target repository's change-detection job reduced to its shape: the same step ids, filter keys, and
// changed-spec classifiers (the web one inline, the Desktop one a script).
const WORKFLOW = `name: E2E Tests

on:
  pull_request:
    types: [opened, synchronize]

jobs:
  ${DECLARED.changesJob}:
    if: \${{ github.event_name != 'schedule' }}
    runs-on: ubuntu-latest
    outputs:
      e2e: \${{ steps.decide.outputs.e2e }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      # The filter step lists the changed paths of each filter.
      - name: Detect e2e-relevant changed paths
        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'
        id: ${DECLARED.filterStep}
        uses: dorny/paths-filter@v3
        with:
          base: \${{ github.event_name == 'merge_group' && github.event.merge_group.base_ref || '' }}
          list-files: shell
          filters: |
            # Paths that produce something to test.
            ${WEB.runs}:
              - 'apps/web/**'
              - 'packages/**'
              - 'e2e/**'
              - 'playwright.config.ts'
            # The suite itself.
            e2e_specs:
              - 'e2e/**/*.ts'
              - 'playwright.config.ts'
            desktop_e2e_specs:
              - 'apps/desktop/test/e2e/**'
              - 'e2e/helpers/**'
            ${DESKTOP.runs}:
              - 'apps/desktop/**'
              - 'e2e/helpers/**'

      - name: List the changed Playwright specs
        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'
        id: ${WEB.classifier}
        shell: bash
        env:
          E2E_SPEC_FILES: \${{ steps.${DECLARED.filterStep}.outputs.e2e_specs_files }}
        run: |
          set -euo pipefail
          selected=""
          for path in \${E2E_SPEC_FILES:-}; do
            case "\${path}" in
              e2e/*/*) selected=""; break ;;
              e2e/*[!A-Za-z0-9._-]*) selected=""; break ;;
              e2e/?*.spec.ts)
                if [ ! -f "\${path}" ] || [ -L "\${path}" ]; then selected=""; break; fi
                selected="\${selected:+\${selected} }\${path}"
                ;;
              *) selected=""; break ;;
            esac
          done
          echo "e2e_changed_specs=\${selected}" >> "$GITHUB_OUTPUT"

      - name: List the changed Electron specs
        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'
        id: ${DESKTOP.classifier}
        shell: bash
        env:
          DESKTOP_SPEC_FILES: \${{ steps.${DECLARED.filterStep}.outputs.desktop_e2e_specs_files }}
          EVENT_NAME: \${{ github.event_name }}
        run: bash apps/desktop/test/e2e-changed-specs.sh

  ${WEB.job}:
    needs:
      - ${DECLARED.changesJob}
    runs-on: ubuntu-latest
    steps:
      - run: echo suite

  ${DESKTOP.job}:
    needs:
      - ${DECLARED.changesJob}
    runs-on: ubuntu-latest
    steps:
      - run: echo suite
`;

const DESKTOP_CLASSIFIER = `set -euo pipefail
selected=""
for path in \${DESKTOP_SPEC_FILES:-}; do
  case "\${path}" in
    apps/desktop/test/e2e/*/*) selected=""; break ;;
    apps/desktop/test/e2e/*[!A-Za-z0-9._-]*) selected=""; break ;;
    apps/desktop/test/e2e/?*.spec.ts)
      if [ ! -f "\${path}" ] || [ -L "\${path}" ]; then selected=""; break; fi
      selected="\${selected:+\${selected} }\${path##*/}"
      ;;
    *) selected=""; break ;;
  esac
done
echo "desktop_e2e_changed_specs=\${selected}" >> "$GITHUB_OUTPUT"
`;

const TARGETED_POLICY = [
  "An e2e lane (`e2e`, `desktop-e2e`) is the exception: locally it is satisfied by the specs the graph selects for the diff (`code_tests_for_changes`), plus every spec the PR adds or edits.",
  "The full lane runs after merge.",
].join("\n");

const NARROW_LIST_SPEC = "e2e/grid-table-v2-narrow-list.local-trusted.spec.ts";
const NEW_SPEC = "e2e/org-issues-narrow-name-cap.spec.ts";
const HELPER = "e2e/helpers/pinned-name-strip.ts";
const STORY_DIR = "apps/storybook/stories";
const STORIES = {
  [`${STORY_DIR}/start-here-version-history.stories.tsx`]: "Start Here/Version History",
  [`${STORY_DIR}/surfaces-v2/v2-branches-list.stories.tsx`]: "Surfaces/Artifacts/Branches/Branches List",
  [`${STORY_DIR}/surfaces-v2/v2-documents-list.stories.tsx`]: "Surfaces/Artifacts/Documents/Documents List",
  [`${STORY_DIR}/surfaces-v2/v2-issues-list.stories.tsx`]: "Surfaces/Artifacts/Issues/Issues List",
  [`${STORY_DIR}/surfaces-v2/v2-projects-list.stories.tsx`]: "Surfaces/Your Teams/Projects List",
  [`${STORY_DIR}/surfaces-v2/v2-sessions-list.stories.tsx`]: "Surfaces/Artifacts/Sessions/Sessions List",
};

const story = (title, name = "Narrow") => [
  "import type { Meta, StoryObj } from \"@storybook/react\";",
  "",
  "const meta = {",
  `  title: "${title}",`,
  "  args: { heading: \"Not the title\" },",
  "} satisfies Meta;",
  "",
  "export default meta;",
  `export const ${name}: StoryObj = {};`,
  "",
].join("\n");

/** The base tree: the workflow, the Desktop classifier, two web specs (one opening stories by URL) and one Desktop spec. */
function repository(t, prefix, { remote = SYMPHONY_REMOTE, files = {} } = {}) {
  const { root, home, cleanup } = makeHome(prefix);
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  git(worktree, ["remote", "add", "origin", remote], home);
  write(worktree, {
    [DECLARED.workflow]: WORKFLOW,
    "apps/desktop/test/e2e-changed-specs.sh": DESKTOP_CLASSIFIER,
    "AGENTS.md": TARGETED_POLICY,
    "e2e/existing.spec.ts": "import { test } from \"./test\";\ntest(\"existing\", () => {});\n",
    [NARROW_LIST_SPEC]: [
      "const PRODUCTION_COMPACT_STORY_IDS = [\"surfaces-artifacts-sessions-sessions-list--narrow\"] as const;",
      "for (const storyId of PRODUCTION_COMPACT_STORY_IDS) {",
      `  test(storyId, async ({ page }) => { await page.goto(\`${STORY_FRAME}?id=\${storyId}&viewMode=story\`); });`,
      "}",
      "",
    ].join("\n"),
    "apps/desktop/test/e2e/home.spec.ts": "export const home = true;\n",
    "apps/desktop/test/e2e/helpers/app.ts": "export const app = true;\n",
    "packages/app/table.tsx": "export const table = 1;\n",
    ...Object.fromEntries(Object.entries(STORIES).map(([file, title]) => [file, story(title)])),
    ...files,
  });
  const base = commit(worktree, home, "base");
  return { root, home, worktree, base, change: (changes, message = "change") => { write(worktree, changes); return commit(worktree, home, message); } };
}

function write(worktree, files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(worktree, file);
    if (content === null) { rmSync(target); continue; }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function commit(worktree, home, message) {
  git(worktree, ["add", "-A"], home);
  git(worktree, ["commit", "--quiet", "-m", message], home);
  return git(worktree, ["rev-parse", "HEAD"], home);
}

const surface = (rows, name) => rows.find((row) => row.surface === name);

/** The stories and spec alone exercise selection by Storybook id. */
function storyChange() {
  return {
    [NEW_SPEC]: "import { pinnedNameStrip } from \"./helpers/pinned-name-strip\";\ntest(\"cap\", () => pinnedNameStrip());\n",
    ...Object.fromEntries(Object.entries(STORIES).map(([file, title]) => [file, story(title, "Narrower")])),
  };
}

/** The pull request that broke main also edited an existing shared E2E helper. */
const brokeMainChange = () => ({ ...storyChange(), [HELPER]: "export const pinnedNameStrip = () => 1;\n" });

test("a changed story owes every spec that opens it by its Storybook id, which the graph cannot select", (t) => {
  const repo = repository(t, "e2e-req-story-");
  const head = repo.change(storyChange());
  const rows = e2eLaneRequirement(repo.worktree, { base: repo.base, head, providers: PROVIDERS, graphSelection: { web: [], desktop: [] } });
  const web = surface(rows, "web");
  assert.equal(web.required, true);
  assert.equal(web.full, false, "the graph can narrow when the suite inputs are unchanged");
  assert.deepEqual(web.specs, [NARROW_LIST_SPEC, NEW_SPEC].sort());
  assert.deepEqual(web.reasons, ["surfaces-artifacts-sessions-sessions-list"]);
  assert.equal(web.lane, WEB_LANE);
  assert.deepEqual(surface(rows, "desktop"), { surface: "desktop", required: false, full: false, reasons: [], lane: DESKTOP_LANE, specs: [] });
});

test("without a graph result the changes job's own classifier decides: a helper forces the whole lane, a spec narrows", (t) => {
  const repo = repository(t, "e2e-req-fallback-");
  const head = repo.change(brokeMainChange());
  const web = surface(e2eLaneRequirement(repo.worktree, { base: repo.base, head, providers: PROVIDERS }), "web");
  assert.equal(web.full, true);
  assert.deepEqual(web.reasons, [NO_GRAPH, HELPER], "the reasons name the path the union cannot narrow, not the narrowable spec");

  const specOnly = repository(t, "e2e-req-spec-only-");
  const specHead = specOnly.change({ "e2e/existing.spec.ts": "test(\"existing\", () => { /* edited */ });\n" });
  const rows = e2eLaneRequirement(specOnly.worktree, { base: specOnly.base, head: specHead, providers: PROVIDERS });
  assert.deepEqual(surface(rows, "web"), { surface: "web", required: true, full: false, reasons: [NO_GRAPH], lane: WEB_LANE, specs: ["e2e/existing.spec.ts"] });
  assert.equal(surface(rows, "desktop").required, false);

  const desktop = repository(t, "e2e-req-desktop-");
  const desktopSpec = desktop.change({ "apps/desktop/test/e2e/home.spec.ts": "export const home = 2;\n" });
  assert.equal(surface(e2eLaneRequirement(desktop.worktree, { base: desktop.base, head: desktopSpec, providers: PROVIDERS }), "desktop").full, false);
  const desktopHelper = desktop.change({ "apps/desktop/test/e2e/helpers/app.ts": "export const app = 2;\n" });
  const helperRow = surface(e2eLaneRequirement(desktop.worktree, { base: desktopSpec, head: desktopHelper, providers: PROVIDERS }), "desktop");
  assert.deepEqual([helperRow.full, helperRow.reasons], [true, [NO_GRAPH, "apps/desktop/test/e2e/helpers/app.ts"]]);
});

test("a spec deleted or symlinked by the change cannot narrow the union, as in CI", (t) => {
  const repo = repository(t, "e2e-req-deleted-");
  const head = repo.change({ "e2e/existing.spec.ts": null });
  const web = surface(e2eLaneRequirement(repo.worktree, { base: repo.base, head, providers: PROVIDERS }), "web");
  assert.deepEqual([web.full, web.specs], [true, []]);
  symlinkSync("existing.spec.ts", path.join(repo.worktree, "e2e/alias.spec.ts"));
  write(repo.worktree, { "e2e/existing.spec.ts": "test(\"back\", () => {});\n" });
  const linked = repo.change({}, "alias");
  const aliased = surface(e2eLaneRequirement(repo.worktree, { base: head, head: linked, providers: PROVIDERS }), "web");
  assert.deepEqual([aliased.full, aliased.reasons], [true, [NO_GRAPH, "e2e/alias.spec.ts"]]);
});

test("a classifier step that cannot be read or exits non-zero owes the whole lane and never narrows", (t) => {
  const failing = repository(t, "e2e-req-exit-", { files: { "apps/desktop/test/e2e-changed-specs.sh": "exit 3\n" } });
  const failingHead = failing.change({ "apps/desktop/test/e2e/home.spec.ts": "export const home = 2;\n" });
  const desktop = surface(e2eLaneRequirement(failing.worktree, { base: failing.base, head: failingHead, providers: PROVIDERS }), "desktop");
  assert.equal(desktop.full, true);
  assert.match(desktop.reasons.join(" "), /could not run as CI runs it \(exit 3/);

  const expression = repository(t, "e2e-req-expression-", { files: { [DECLARED.workflow]: WORKFLOW.replace("EVENT_NAME: ${{ github.event_name }}", "EVENT_NAME: ${{ inputs.event }}") } });
  const expressionHead = expression.change({ "apps/desktop/test/e2e/home.spec.ts": "export const home = 2;\n" });
  assert.match(surface(e2eLaneRequirement(expression.worktree, { base: expression.base, head: expressionHead, providers: PROVIDERS }), "desktop").reasons.join(" "),
    /cannot evaluate/);

  const unreadable = repository(t, "e2e-req-unreadable-", { files: { [DECLARED.workflow]: WORKFLOW.replace("- 'e2e/**/*.ts'", "- 'e2e/{a,b}/*.ts'") } });
  const unreadableHead = unreadable.change({ "e2e/existing.spec.ts": "test(\"edited\", () => {});\n" });
  for (const row of e2eLaneRequirement(unreadable.worktree, { base: unreadable.base, head: unreadableHead, providers: PROVIDERS, graphSelection: { web: [], desktop: [] } })) {
    assert.deepEqual([row.required, row.full], [true, true], `${row.surface}: an unparseable workflow is never read as nothing to run`);
    assert.match(row.reasons[0], /cannot be read as CI reads it \(unsupported glob/);
  }
});

test("the workflow is read at head, never from the working tree", (t) => {
  const repo = repository(t, "e2e-req-at-head-");
  const head = repo.change({ [HELPER]: "export const pinnedNameStrip = 2;\n" });
  writeFileSync(path.join(repo.worktree, DECLARED.workflow), "not: [a workflow\n");
  assert.equal(surface(e2eLaneRequirement(repo.worktree, { base: repo.base, head, providers: PROVIDERS }), "web").reasons.at(-1), HELPER);
});

test("a story whose title is not a literal, or whose id only a helper no spec imports names, owes the whole lane", (t) => {
  const repo = repository(t, "e2e-req-incomplete-", { files: { "e2e/helpers/story-flow.ts": `export const url = "${STORY_FRAME}?id=surfaces-your-teams-projects-list--wide";\n` } });
  const computed = repo.change({ [`${STORY_DIR}/computed.stories.tsx`]: "const meta = {\n  title: `Surfaces/${area}`,\n};\nexport default meta;\n",
    "apps/desktop/test/e2e/home.spec.ts": "export const home = 2;\n" });
  const rows = e2eLaneRequirement(repo.worktree, { base: repo.base, head: computed, providers: PROVIDERS, graphSelection: { web: [], desktop: [] } });
  const web = surface(rows, "web");
  assert.equal(web.full, true);
  assert.match(web.reasons[0], /computed\.stories\.tsx: no literal Storybook title/);
  assert.deepEqual(surface(rows, "desktop"), { surface: "desktop", required: true, full: false, reasons: [], lane: DESKTOP_LANE,
    specs: ["apps/desktop/test/e2e/home.spec.ts"] }, "a surface none of whose suite files opens a story by URL owes nothing for a story");

  const helperOnly = repo.change({ [`${STORY_DIR}/computed.stories.tsx`]: null, [`${STORY_DIR}/surfaces-v2/v2-projects-list.stories.tsx`]: story("Surfaces/Your Teams/Projects List", "Wide") });
  const helperRow = surface(e2eLaneRequirement(repo.worktree, { base: computed, head: helperOnly, providers: PROVIDERS, graphSelection: { web: [] } }), "web");
  assert.equal(helperRow.full, true);
  assert.match(helperRow.reasons.join(" "), /story id surfaces-your-teams-projects-list appears in e2e\/helpers\/story-flow\.ts, which no spec imports/);

  const imported = repo.change({ "e2e/projects.spec.ts": "import { url } from \"./helpers/story-flow\";\ntest(\"wide\", () => url);\n" });
  write(repo.worktree, { [`${STORY_DIR}/surfaces-v2/v2-projects-list.stories.tsx`]: story("Surfaces/Your Teams/Projects List", "Wider") });
  const viaHelper = repo.change({}, "story again");
  const reached = surface(e2eLaneRequirement(repo.worktree, { base: imported, head: viaHelper, providers: PROVIDERS, graphSelection: { web: [] } }), "web");
  assert.deepEqual([reached.full, reached.specs], [false, ["e2e/projects.spec.ts"]]);
});

test("a spec importing a file the change adds is owed, since the trunk graph cannot have seen it", (t) => {
  const repo = repository(t, "e2e-req-added-");
  const head = repo.change({ "apps/web/new-flow.ts": "export const flow = 1;\n",
    "e2e/existing.spec.ts": "import { flow } from \"../apps/web/new-flow\";\ntest(\"existing\", () => flow);\n" });
  const web = surface(e2eLaneRequirement(repo.worktree, { base: repo.base, head, providers: PROVIDERS, graphSelection: { web: [] } }), "web");
  assert.deepEqual([web.full, web.specs], [false, ["e2e/existing.spec.ts"]]);
});

test("the provider is found by repository: none for another origin, the bound one in a session, and none declared is []", (t) => {
  const other = repository(t, "e2e-req-other-", { remote: "git@github.com:example/other.git" });
  const otherHead = other.change(brokeMainChange());
  assert.deepEqual(e2eLaneRequirement(other.worktree, { base: other.base, head: otherHead, providers: PROVIDERS }), []);
  assert.deepEqual(e2eLaneRequirement(other.worktree, { base: other.base, head: otherHead, binding: PROVIDER_BINDING }), []);
  assert.deepEqual(missingE2eSpecs(other.worktree, { base: other.base, head: otherHead, providers: PROVIDERS }), []);

  const served = repository(t, "e2e-req-served-");
  const head = served.change(brokeMainChange());
  assert.deepEqual(e2eLaneRequirement(served.worktree, { base: served.base, head, binding: PROVIDER_BINDING }),
    e2eLaneRequirement(served.worktree, { base: served.base, head, providers: PROVIDERS }));
  const undeclared = structuredClone(CONTRACT);
  delete undeclared.data.recipes.e2eRequirement;
  assert.deepEqual(e2eLaneRequirement(served.worktree, { base: served.base, head, providers: [{ contract: undeclared }] }), []);
  assert.deepEqual(e2eLaneRequirement(served.worktree, { base: served.base, head, providers: [] }), []);
});

test("uncommitted changes are read from the worktree when the caller passes its changed-file set", (t) => {
  const repo = repository(t, "e2e-req-uncommitted-");
  write(repo.worktree, { [HELPER]: "export const pinnedNameStrip = 3;\n" });
  const web = surface(e2eLaneRequirement(repo.worktree, { base: repo.base, head: repo.base, providers: PROVIDERS, files: [HELPER] }), "web");
  assert.deepEqual([web.full, web.reasons], [true, [NO_GRAPH, HELPER]]);
});

test("missingE2eSpecs names each owed spec or the whole lane, and a passing run covers it", (t) => {
  const repo = repository(t, "e2e-req-missing-");
  const head = repo.change(storyChange());
  const options = { base: repo.base, head, providers: PROVIDERS, graphSelection: { web: ["e2e/existing.spec.ts"], desktop: [] } };
  assert.deepEqual(missingE2eSpecs(repo.worktree, { ...options, receipts: [{ surface: "web", full: false, specs: [NEW_SPEC, "e2e/existing.spec.ts"] }] }),
    [{ surface: "web", spec: NARROW_LIST_SPEC, reason: "changed, reached by an added file, or naming a changed story (surfaces-artifacts-sessions-sessions-list)" }]);
  assert.deepEqual(missingE2eSpecs(repo.worktree, { ...options, receipts: [] }).map((item) => item.spec), ["e2e/existing.spec.ts", NARROW_LIST_SPEC, NEW_SPEC]);
  assert.deepEqual(missingE2eSpecs(repo.worktree, { ...options, receipts: [{ surface: "web", full: false, specs: ["e2e/existing.spec.ts", NARROW_LIST_SPEC, NEW_SPEC] }] }), []);
  assert.deepEqual(missingE2eSpecs(repo.worktree, { ...options, receipts: [{ surface: "web", full: true, specs: [] }] }), []);

  // A row outside a vibe session: a provider serves the repository and no graph result exists.
  const sharedHead = repo.change(brokeMainChange());
  const fallback = missingE2eSpecs(repo.worktree, { base: repo.base, head: sharedHead, providers: PROVIDERS });
  assert.deepEqual(fallback.map(({ surface: name, spec }) => [name, spec]), [["web", "full"], ["desktop", "full"]]);
  assert.match(fallback[0].reason, new RegExp(`${NO_GRAPH}; ${HELPER}$`));
  assert.deepEqual(missingE2eSpecs(repo.worktree, { base: repo.base, head: sharedHead, providers: PROVIDERS,
    receipts: [{ surface: "web", full: true }, { surface: "desktop", full: true }] }), []);
});

test("a lane recorded not-run satisfies nothing unless its record quotes the skip ruling that waived it", (t) => {
  const repo = repository(t, "e2e-req-not-run-");
  const head = repo.change({ ...brokeMainChange(), "apps/desktop/test/e2e/home.spec.ts": "export const home = 2;\n" });
  const options = { base: repo.base, head, providers: PROVIDERS, graphSelection: { web: [], desktop: [] } };
  const desktopLane = "DESKTOP_E2E_SMOKE_TAG='' DESKTOP_E2E_CHANGED_SPECS='' pnpm --dir apps/desktop test:e2e";
  const left = { surface: "desktop", lane: desktopLane, reason: "no displayless Linux Electron harness on this machine", ruling: null };
  const owed = missingE2eSpecs(repo.worktree, { ...options, notRun: [left] }).filter((item) => item.surface === "desktop");
  assert.deepEqual(owed.map((item) => item.spec), ["full"], "a not-run lane is still owed");
  assert.match(owed[0].reason, /recorded not-run here, which satisfies nothing: run it in cloud validation, which runs the whole Desktop suite, or on the heavy host/);
  assert.doesNotMatch(owed[0].reason, /harness/, "the reason names where the lane runs, not what this machine lacks");
  const full = missingE2eSpecs(repo.worktree, { base: repo.base, head, providers: PROVIDERS, notRun: [left] }).find((item) => item.surface === "desktop");
  assert.equal(full.spec, "full");
  assert.match(full.reason, /satisfies nothing: run it in cloud validation/);

  const ruled = { ...left, ruling: { id: "ruling-7", source: "operator, 2026-12-02, in chat" } };
  assert.deepEqual(missingE2eSpecs(repo.worktree, { ...options, notRun: [ruled] }).filter((item) => item.surface === "desktop"), []);
  assert.notDeepEqual(missingE2eSpecs(repo.worktree, { ...options, notRun: [ruled] }).filter((item) => item.surface === "web"), [],
    "a ruling waives only its own surface");

  // The ruling comes from the record itself: a not-run record with an id and a source quotes one, and one without a source does not.
  const file = path.join(git(repo.worktree, ["rev-parse", "--absolute-git-dir"], repo.home), "vibe-lane-results.json");
  const record = { command: desktopLane, head, result: "not-run", reason: left.reason, at: "2026-12-02T00:00:00.000Z" };
  writeFileSync(file, JSON.stringify([{ ...record, ruling: "ruling-7", rulingSource: "operator, 2026-12-02, in chat" }]));
  assert.deepEqual(recordedE2eEvidence(repo.worktree, { head }).notRun, [ruled]);
  writeFileSync(file, JSON.stringify([{ ...record, ruling: "ruling-7" }]));
  assert.deepEqual(recordedE2eEvidence(repo.worktree, { head }).notRun, [left]);
});

test("check recommends targeted E2E only for lanes that can satisfy PR create with it", (t) => {
  const report = (repo) => {
    const file = path.join(repo.root, "lanes.txt");
    writeFileSync(file, "    pnpm test:e2e\n");
    return file;
  };
  const check = (repo, file) => spawnSync(process.execPath, [PRE_PR_LANES, "check", "--worktree", repo.worktree, "--base", repo.base, "--report", file], {
    encoding: "utf8", env: { ...process.env, HOME: repo.home, ...bindProvider(repo.home), [CONTRACT.data.recipes.e2e.identityKey]: "fixture" } });

  const fullRepo = repository(t, "e2e-req-check-full-");
  fullRepo.change({ [`${STORY_DIR}/computed.stories.tsx`]: "const meta = {\n  title: `Surfaces/${area}`,\n};\nexport default meta;\n" });
  const refused = check(fullRepo, report(fullRepo));
  assert.match(refused.stdout, /^MISSING-LANE pnpm test:e2e/m);
  assert.match(refused.stdout, /^FULL-E2E-REQUIRED pnpm test:e2e: .*computed\.stories\.tsx: no literal Storybook title.*record it without --targeted-specs$/m);
  assert.doesNotMatch(refused.stdout, /TARGETED-E2E/, "no targeted hint for a lane PR create requires in full");

  const narrowRepo = repository(t, "e2e-req-check-narrow-");
  narrowRepo.change({ "e2e/existing.spec.ts": "import { test } from \"./test\";\ntest(\"edited\", () => {});\n" });
  const offered = check(narrowRepo, report(narrowRepo));
  assert.match(offered.stdout, /^TARGETED-E2E: this repository allows a targeted E2E lane in place of the full one for pnpm test:e2e; /m);
  assert.doesNotMatch(offered.stdout, /FULL-E2E-REQUIRED/);
});

test("recordedE2eEvidence reads the lane records pre-pr-lanes writes, and none is empty evidence", async (t) => {
  const repo = repository(t, "e2e-req-evidence-");
  const head = repo.change(storyChange());
  assert.deepEqual(recordedE2eEvidence(repo.worktree), { graphSelection: null, receipts: [], notRun: [] });

  // Witnessed passes recorded through the script itself, for the web lane and the Desktop lane.
  const web = "E2E_CHANGED_SPECS='' pnpm test:e2e";
  const desktop = "DESKTOP_E2E_SMOKE_TAG='' DESKTOP_E2E_CHANGED_SPECS='' pnpm --dir apps/desktop test:e2e";
  const report = path.join(repo.root, "lanes.txt");
  writeFileSync(report, `    ${web}\n    ${desktop}\n`);
  const env = { ...process.env, HOME: repo.home, PATH: passingPnpmPath(repo.root), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
  const harnessEnv = desktopHarnessFixture(repo.root, env);
  const run = (...args) => spawnSync(process.execPath, [PRE_PR_LANES, ...args], { encoding: "utf8", env: args[0] === "witness" ? harnessEnv : env });
  for (const lane of [web, desktop]) {
    const recorded = run("record", "--worktree", repo.worktree, "--head", head, "--command", lane, "--result", "pass", "--report", report,
      ...witnessArgs(run, repo.worktree, head, lane));
    assert.equal(recorded.status, 0, recorded.stderr);
  }
  // The web pass carries a targeted receipt as targetedRecord returns it; the containerized web lane was left to CI.
  const query = { repo: SYMPHONY_REMOTE.replace(/\.git$/, "").split("/").at(-1), files: git(repo.worktree, ["diff", "--name-only", repo.base, head], repo.home).split("\n").sort() };
  const graphItem = { type: "mcpToolCall", id: "graph-call-1", server: "graph", tool: "code_tests_for_changes", status: "completed", arguments: query,
    result: { structuredContent: { repo: query.repo, desktop_e2e: { verdict: "RUN_ALL", start_here: { specs: ["apps/desktop/test/e2e/home.spec.ts"], specs_total: 1 } },
      tier2: { rows: [{ test: "e2e/existing.spec.ts" }], candidates_total: 1 } } } };
  const targeted = await targetedRecord({ worktree: repo.worktree, base: repo.base, graphSelector: "code_tests_for_changes", "graph-session": "thread-1",
    "graph-turn": "turn-1", "graph-query": JSON.stringify(query), "targeted-specs": JSON.stringify(["e2e/existing.spec.ts", NEW_SPEC]) }, web, async () => ({ items: [graphItem] }));
  const file = path.join(git(repo.worktree, ["rev-parse", "--absolute-git-dir"], repo.home), "vibe-lane-results.json");
  const records = JSON.parse(readFileSync(file, "utf8"));
  const webRecord = records.find((record) => record.command === web);
  const containerized = "E2E_SMOKE_TAG='@smoke' E2E_CHANGED_SPECS='' e2e/run-containerized.sh";
  const witnessed = targetedWitnessFixture(run, repo.worktree, head, web, targeted.specs);
  writeFileSync(file, JSON.stringify([...records.filter((record) => record !== webRecord), { ...webRecord, ...witnessed, targeted },
    { command: containerized, head, source: webRecord.source, laneKey: webRecord.laneKey, result: "not-run", reason: "no staging e2e identities on this machine", at: webRecord.at },
    { ...webRecord, head: repo.base, command: desktop },
    { ...webRecord, command: "pnpm --filter @repo/e2e test" }]));

  const evidence = recordedE2eEvidence(repo.worktree);
  assert.deepEqual(evidence, {
    graphSelection: { web: ["e2e/existing.spec.ts"], desktop: ["apps/desktop/test/e2e/home.spec.ts", "e2e/existing.spec.ts"] },
    receipts: [{ surface: "web", lane: web, result: "pass", full: false, specs: ["e2e/existing.spec.ts", NEW_SPEC] }],
    notRun: [{ surface: "web", lane: containerized, reason: "no staging e2e identities on this machine", ruling: null }],
  });
  assert.deepEqual(missingE2eSpecs(repo.worktree, { base: repo.base, head, providers: PROVIDERS, ...evidence }).filter(item => item.surface === "web"),
    [{ surface: "web", spec: NARROW_LIST_SPEC, reason: "changed, reached by an added file, or naming a changed story (surfaces-artifacts-sessions-sessions-list)"
      + "; recorded not-run here, which satisfies nothing: run it in the containerized web lane, or on the heavy host with pre-pr-lanes.mjs run --fleet-where remote" }]);

  const tampered = JSON.parse(readFileSync(file, "utf8")).map((record) => record.command === desktop && record.head === head ? { ...record, environment: { CHANGED: "1" } } : record);
  writeFileSync(file, JSON.stringify(tampered));
  assert.deepEqual(recordedE2eEvidence(repo.worktree).receipts.map((receipt) => receipt.surface), ["web"], "a record that no longer matches its witness is no receipt");
  writeFileSync(file, "{not json");
  assert.throws(() => recordedE2eEvidence(repo.worktree), /JSON/);
});

test("pre-pr-lanes warns about the story-driven spec and keeps targeted evidence usable in flight", async (t) => {
  bindProviderInProcess((cleanup) => t.after(cleanup));
  const repo = repository(t, "e2e-req-guard-");
  const head = repo.change(storyChange());
  const changed = git(repo.worktree, ["diff", "--name-only", repo.base, head], repo.home).split("\n").sort();
  const repoName = SYMPHONY_REMOTE.replace(/\.git$/, "").split("/").at(-1);
  const graphItem = { type: "mcpToolCall", id: "graph-call-1", server: "graph", tool: "code_tests_for_changes", status: "completed",
    arguments: { repo: repoName, files: changed },
    result: { structuredContent: { repo: repoName, desktop_e2e: { verdict: "RUN_ALL", start_here: { specs: ["apps/desktop/test/e2e/home.spec.ts"], specs_total: 1 } },
      tier2: { rows: [{ test: "e2e/existing.spec.ts" }], candidates_total: 1 } } } };
  const readTurn = async () => ({ items: [graphItem] });
  const values = { worktree: repo.worktree, base: repo.base, graphSelector: "code_tests_for_changes", "graph-session": "thread-1", "graph-turn": "turn-1",
    "graph-query": JSON.stringify(graphItem.arguments) };
  const lane = "E2E_CHANGED_SPECS='' pnpm test:e2e";
  const warnings = [];
  const ranOnly = (specs) => targetedRecord({ ...values, "targeted-specs": JSON.stringify(specs) }, lane, readTurn,
    (line) => warnings.push(line));

  const legacy = ["e2e/existing.spec.ts", NEW_SPEC];
  const partial = await ranOnly(legacy);
  assert.deepEqual(partial.specs, legacy);
  assert.ok(warnings.some((line) => line.includes(NARROW_LIST_SPEC)), warnings.join("\n"));
  const owed = ["e2e/existing.spec.ts", NARROW_LIST_SPEC, NEW_SPEC];
  const recorded = await ranOnly(owed);
  assert.deepEqual(recorded.specs, owed);

  const run = (...args) => spawnSync(process.execPath, [PRE_PR_LANES, ...args], { encoding: "utf8",
    env: { ...process.env, HOME: repo.home, PATH: passingPnpmPath(repo.root), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
  const witnessed = targetedWitnessFixture(run, repo.worktree, head, lane, legacy);
  const selected = { laneKey: "scope-1", source: witnessed.source };
  assert.deepEqual(await targetedE2eCoverage(values, [lane], [{ ...witnessed, result: "pass", targeted: partial, ...selected }], selected, readTurn), [{ lane, specs: legacy }],
    "the existing lane check accepts its previous proof while PR create requires the additional spec");
  const fullTarget = targetedWitnessFixture(run, repo.worktree, head, lane, owed);
  assert.deepEqual(await targetedE2eCoverage(values, [lane], [{ ...fullTarget, result: "pass", targeted: recorded, ...selected }], selected, readTurn),
    [{ lane, specs: owed }]);
});

test("ids, titles and globs follow Storybook and the paths-filter action", () => {
  assert.equal(storybookId("Surfaces/Artifacts/Sessions/Sessions List"), "surfaces-artifacts-sessions-sessions-list");
  assert.equal(storybookId("Start Here/Version History"), "start-here-version-history");
  assert.equal(metaTitle(story("A/B")), "A/B");
  assert.equal(metaTitle("export default {\n  title: \"Inline/Meta\",\n};\n"), "Inline/Meta");
  assert.equal(metaTitle("const meta = {\n  component: X,\n};\nexport default meta;\n"), null);
  assert.equal(metaTitle("const meta = {\n  title:\n    \"Composites/Long Wrapped Title\",\n  component: X,\n} satisfies Meta<typeof X>;\nexport default meta;\n"),
    "Composites/Long Wrapped Title", "a title the formatter wrapped onto the next line");
  const suite = globMatcher("e2e/**/*.ts");
  assert.equal(suite.test("e2e/top.spec.ts"), true, "a globstar matches zero directories");
  assert.equal(suite.test("e2e/helpers/deep/x.ts"), true);
  assert.equal(suite.test("e2e/compose.yml"), false);
  assert.equal(globMatcher(".github/actions/setup/**").test(".github/actions/setup/action.yml"), true, "dotted paths match");
  assert.equal(globMatcher("apps/*").test("apps/web/x.ts"), false);
  assert.throws(() => globMatcher("e2e/{a,b}.ts"), /unsupported glob/);
});

test("the graph cannot replace the whole browser lane when an existing shared helper changes", (t) => {
  const repo = repository(t, "e2e-req-graph-helper-");
  const head = repo.change(brokeMainChange());
  const options = { base: repo.base, head, providers: PROVIDERS, graphSelection: { web: [NARROW_LIST_SPEC, NEW_SPEC] } };
  const receipt = { surface: "web", full: false, specs: [NARROW_LIST_SPEC, NEW_SPEC] };
  const web = missingE2eSpecs(repo.worktree, { ...options, receipts: [receipt] }).find((item) => item.surface === "web");
  assert.equal(web?.spec, "full");
  assert.match(web.reason, /pinned-name-strip\.ts/);
  assert.equal(missingE2eSpecs(repo.worktree, { ...options, receipts: [{ ...receipt, full: true }] })
    .some((item) => item.surface === "web"), false);
});

test("legacy E2E command spelling cannot prove full or selected coverage", (t) => {
  const repo = repository(t, "e2e-req-smoke-");
  const head = repo.change(brokeMainChange());
  const dir = git(repo.worktree, ["rev-parse", "--absolute-git-dir"], repo.home);
  writeFileSync(path.join(dir, "vibe-lane-results.json"), JSON.stringify([
    { command: "E2E_SMOKE_TAG='@smoke' E2E_CHANGED_SPECS='' e2e/run-containerized.sh", head, result: "pass" },
    { command: "pnpm test:e2e", head, result: "pass", environment: { E2E_CHANGED_SPECS: NEW_SPEC } },
    { command: "pnpm test:e2e --grep narrow", head, result: "pass" },
    { command: "E2E_SMOKE_TAG='' E2E_CHANGED_SPECS='' e2e/run-containerized.sh", head, result: "pass" },
  ]));
  assert.deepEqual(recordedE2eEvidence(repo.worktree, { head }).receipts, []);
});

test("an E2E receipt cannot relabel an older remote proof commit as the PR head", (t) => {
  const repo = repository(t, "e2e-req-old-proof-");
  const head = repo.change(storyChange());
  const dir = git(repo.worktree, ["rev-parse", "--absolute-git-dir"], repo.home);
  const command = "E2E_CHANGED_SPECS='' pnpm test:e2e";
  const run = (...args) => spawnSync(process.execPath, [PRE_PR_LANES, ...args], { encoding: "utf8",
    env: { ...process.env, HOME: repo.home, PATH: passingPnpmPath(repo.root), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
  const witnessed = targetedWitnessFixture(run, repo.worktree, head, command, [NEW_SPEC]);
  const receipt = { ...witnessed, result: "pass", targeted: { specs: [NEW_SPEC] } };
  const ranOn = { command, gitTree: witnessed.gitTree };
  writeFileSync(path.join(dir, "vibe-lane-results.json"), JSON.stringify([{ ...receipt, ranOn: { ...ranOn, proofCommit: repo.base } }]));
  assert.deepEqual(recordedE2eEvidence(repo.worktree, { head }).receipts, []);
  writeFileSync(path.join(dir, "vibe-lane-results.json"), JSON.stringify([{ ...receipt, ranOn: { ...ranOn, proofCommit: head } }]));
  assert.deepEqual(recordedE2eEvidence(repo.worktree, { head }).receipts[0]?.specs, [NEW_SPEC]);
});
