import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { E2E_LANE_OVERRIDE, e2eGateProblems, notRunE2eProblems, notRunE2eSurfaces } from "./e2e-gate-check.mjs";
import { LANE_RECORDS_FILE } from "../../../skills/vibe/scripts/lane-outcomes.mjs";
import { NOT_RUN_NO_DESKTOP_HARNESS } from "../../../skills/vibe/scripts/pre-pr-lanes.mjs";
import { bindProviderInProcess, PROVIDER_BINDING, SYMPHONY_REMOTE } from "../../../skills/vibe/scripts/test-fixtures.mjs";

// The not-run line of a pull request that opened with its required browser lane unrun and turned main red.
const NOT_RUN_LINE = "- Not run locally: the rest of the turbo packages the selector names, full web and Desktop e2e, api integration and compatibility, and test:ci (named by mention only).";
const REQUIRED = [
  { surface: "web", required: true, full: false, reasons: [], lane: "pnpm test:e2e" },
  { surface: "desktop", required: true, full: false, reasons: [], lane: "pnpm test:e2e:desktop" },
];

test("9(b) a body that lists the full web and Desktop e2e lanes as not run is refused only where the full lane is required", () => {
  assert.deepEqual([...notRunE2eSurfaces(NOT_RUN_LINE)].sort(), [["desktop", true], ["web", true]]);
  assert.deepEqual(notRunE2eProblems(`## Testing\n${NOT_RUN_LINE}\n`, REQUIRED), [], "the targeted specs are the requirement; the full lane is not owed");
  const full = REQUIRED.map((lane) => ({ ...lane, full: true, reasons: ["no graph result"] }));
  const problems = notRunE2eProblems(`## Testing\n${NOT_RUN_LINE}\n`, full);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /required web e2e lane \(pnpm test:e2e\) as not run; run it in full/);
  assert.match(problems[1], /required desktop e2e lane \(pnpm test:e2e:desktop\) as not run; run it in full/);
});

test("9(b) a not-run line that does not say full says the required specs were not run", () => {
  const problems = notRunE2eProblems("- Not run locally: web e2e (no stack here).", REQUIRED);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /required web e2e lane/);
});

test("9(b) only a lane the change requires is refused, and only when the body says it was not run", () => {
  const webOnly = REQUIRED.map((lane) => ({ ...lane, full: true, required: lane.surface === "web" }));
  assert.equal(notRunE2eProblems(NOT_RUN_LINE, webOnly).length, 1);
  assert.deepEqual(notRunE2eProblems(NOT_RUN_LINE, REQUIRED.map((lane) => ({ ...lane, full: true, required: false }))), []);
  assert.deepEqual(notRunE2eProblems("- Not run locally: api integration and test:ci.\n- Pass: full web e2e.", REQUIRED), []);
  assert.deepEqual([...notRunE2eSurfaces("- Not run: e2e")].sort(), [["desktop", false], ["web", false]], "e2e with no surface named covers every surface");
});

test("9(b) a ticketed gate override for the e2e lane covers the skip only when it quotes the ruling", () => {
  const FULL = REQUIRED.map((lane) => ({ ...lane, full: true }));
  const unquoted = `${NOT_RUN_LINE}\nVibe gate override: #12: ${E2E_LANE_OVERRIDE}: the operator said to skip it`;
  assert.equal(notRunE2eProblems(unquoted, FULL).length, 2);
  const quoted = `${NOT_RUN_LINE}\nVibe gate override: #12: ${E2E_LANE_OVERRIDE}: operator ruling 2026-12-02, "skip the Desktop e2e for this one"`;
  assert.deepEqual(notRunE2eProblems(quoted, FULL), []);
  const otherCheck = `${NOT_RUN_LINE}\nVibe gate override: #12: visual QA: "no UI change"`;
  assert.equal(notRunE2eProblems(otherCheck, FULL).length, 2);
});

/** A repository served by the bound provider whose change cannot be narrowed: its e2e workflow is absent at head. */
function unnarrowable(t, remote = SYMPHONY_REMOTE) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-e2e-gate-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  run("remote", "add", "origin", remote);
  writeFileSync(path.join(worktree, "README.md"), "base\n");
  run("add", ".");
  run("commit", "-qm", "base");
  const base = run("rev-parse", "HEAD");
  mkdirSync(path.join(worktree, "apps/web"), { recursive: true });
  writeFileSync(path.join(worktree, "apps/web/page.tsx"), "export const page = 1;\n");
  run("add", ".");
  run("commit", "-qm", "change");
  return { worktree, base, head: run("rev-parse", "HEAD"), gitDir: run("rev-parse", "--absolute-git-dir") };
}

test("9(b) through the real requirement: a change that owes both whole e2e lanes is refused until a quoted skip ruling covers it", (t) => {
  const repo = unnarrowable(t);
  const problems = e2eGateProblems(repo.worktree, { base: repo.base, head: repo.head, binding: PROVIDER_BINDING });
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems.join("\n"), /required web e2e lane, in full, has no local run receipt/);
  assert.match(problems.join("\n"), /required desktop e2e lane, in full, has no local run receipt/);
  const bodyText = `Vibe gate override: ISS-12: ${E2E_LANE_OVERRIDE}: operator ruling 2026-12-02, "skip the e2e lanes for this one"\n`;
  assert.deepEqual(e2eGateProblems(repo.worktree, { base: repo.base, head: repo.head, bodyText, binding: PROVIDER_BINDING }), []);
  const other = unnarrowable(t, "git@github.com:example/other.git");
  writeFileSync(path.join(other.gitDir, LANE_RECORDS_FILE), JSON.stringify({ schema: 1, lanes: [] }));
  assert.deepEqual(e2eGateProblems(other.worktree, { base: other.base, head: other.head, binding: PROVIDER_BINDING }), [],
    "a repository no provider declares owes nothing, and its lane records, here an older runs file, are never read");
});

test("push-check lets a post-cutoff PR head through with a warning when e2e receipts are absent", async (t) => {
  bindProviderInProcess((clean) => t.after(clean));
  const { pushProofLines } = await import("../../../skills/fleet-orchestrator/scripts/push-proof.mjs");
  const { pushCheckAsksPrePrChecks } = await import("./full-ci-check.mjs");
  const { worktree, base, head, gitDir } = unnarrowable(t);
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ status: "active", flagKeys: { surfaces: [] } }));
  const outcome = pushProofLines("writer", { worktree, branch: "feature", pr: 7 }, {
    head, trustedBase: () => base, published: () => head, prePrChecks: pushCheckAsksPrePrChecks("2026-12-03T03:11:00Z"),
  });
  assert.deepEqual(outcome.refuse, []);
  assert.match(outcome.notes.join("\n"), /^E2E-NOT-RUN writer .*required web e2e lane/m);
});

test("9(b) a Desktop lane this machine recorded not-run satisfies nothing, and the refusal says where it runs", (t) => {
  const repo = unnarrowable(t);
  writeFileSync(path.join(repo.gitDir, LANE_RECORDS_FILE), JSON.stringify([
    { head: repo.head, command: "pnpm --filter desktop test:e2e", result: "not-run", reason: NOT_RUN_NO_DESKTOP_HARNESS }]));
  const desktop = e2eGateProblems(repo.worktree, { base: repo.base, head: repo.head, binding: PROVIDER_BINDING }).filter((line) => /desktop e2e/.test(line));
  assert.equal(desktop.length, 1);
  assert.match(desktop[0], /recorded not-run here, which satisfies nothing: run it in cloud validation/);
});

test("9(b) the change is read from the merge base, so main moving on after a docs-only branch forked owes no e2e spec", (t) => {
  const { worktree, run, commit } = workflowRepo(t, WORKFLOW);
  commit("e2e/shared.spec.ts", "test(\"shared\", () => {});\n");
  run("checkout", "-q", "-b", "docs");
  const head = commit("README.md", "docs\n");
  run("checkout", "-q", "main");
  commit("apps/web/page.tsx", "export const page = 2;\n");
  const main = commit("e2e/shared.spec.ts", "test(\"shared, edited on main\", () => {});\n");
  assert.deepEqual(e2eGateProblems(worktree, { base: main, head, binding: PROVIDER_BINDING }), [], "a web change and a spec edit main made after the fork are not the branch's");
  run("checkout", "-q", "docs");
  assert.equal(e2eGateProblems(worktree, { base: main, binding: PROVIDER_BINDING }).length, 0, "the worktree form reads the same merge base");
});

test("9(b) a whole lane owed only for want of a graph selection says to record one through pre-pr-lanes to narrow it", (t) => {
  const { commit } = workflowRepo(t, WORKFLOW.replace('echo "e2e_changed_specs=${E2E_SPEC_FILES:-}"', 'echo "e2e_changed_specs="'));
  const base = commit("README.md", "base\n");
  commit("apps/web/page.tsx", "export const page = 1;\n");
  const head = commit("e2e/helpers/menu.ts", "export const menu = 1;\n");
  const [web, ...rest] = e2eGateProblems(commit.worktree, { base, head, binding: PROVIDER_BINDING });
  assert.deepEqual(rest, []);
  assert.match(web, /^the required web e2e lane is owed in full only because no graph test selection is recorded for this change \(no graph test selection/);
  assert.match(web, /e2e\/helpers\/menu\.ts/);
  assert.match(web, /to narrow it, run the specs the graph test lookup selects .+ pre-pr-lanes\.mjs record --targeted-specs '<the specs>' --graph-query '/);
});

/** A repository served by the bound provider, its e2e workflow committed on main. */
function workflowRepo(t, workflow) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-e2e-gate-flow-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  const commit = (file, text) => { mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true }); writeFileSync(path.join(worktree, file), text); run("add", "."); run("commit", "-qm", file); return run("rev-parse", "HEAD"); };
  commit.worktree = worktree;
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  run("remote", "add", "origin", SYMPHONY_REMOTE);
  commit(".github/workflows/e2e-test.yml", workflow);
  return { worktree, run, commit };
}

// The declared e2e workflow reduced to the change-detection job: a branch touching neither filter owes nothing.
const WORKFLOW = `name: E2E Tests
on:
  pull_request:
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - id: filter
        uses: dorny/paths-filter@v3
        with:
          list-files: shell
          filters: |
            e2e:
              - 'apps/web/**'
            e2e_specs:
              - 'e2e/**/*.ts'
            desktop_e2e_specs:
              - 'apps/desktop/test/e2e/**'
            desktop_e2e:
              - 'apps/desktop/**'
      - id: changed-specs
        shell: bash
        env:
          E2E_SPEC_FILES: \${{ steps.filter.outputs.e2e_specs_files }}
        run: echo "e2e_changed_specs=\${E2E_SPEC_FILES:-}" >> "$GITHUB_OUTPUT"
      - id: desktop-changed-specs
        shell: bash
        env:
          DESKTOP_SPEC_FILES: \${{ steps.filter.outputs.desktop_e2e_specs_files }}
        run: echo "desktop_changed_specs=\${DESKTOP_SPEC_FILES:-}" >> "$GITHUB_OUTPUT"
  e2e:
    needs: [changes]
    runs-on: ubuntu-latest
    steps:
      - run: echo suite
  desktop-e2e:
    needs: [changes]
    runs-on: ubuntu-latest
    steps:
      - run: echo suite
`;
