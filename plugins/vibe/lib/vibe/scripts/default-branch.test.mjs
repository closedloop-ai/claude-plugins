import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultBranch, defaultBranchCommit, defaultBranchRef } from "./default-branch.mjs";
import { git, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { GENERIC, OPERATOR_ARGS, rememberRepo, runNode, SCRIPT } from "../../../skills/vibe/scripts/vibe-sessions-test-fixture.mjs";

// ISS-14022: one default-branch resolver (vibe.baseRef, else origin/HEAD, else main) for vibe and fleet scripts.
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** A clone of an origin whose default branch is `branch`, so the clone's origin/HEAD names it. */
function cloneWithDefault(t, branch) {
  const fixture = makeHome("vibe-default-branch-");
  t.after(fixture.cleanup);
  const origin = path.join(fixture.root, "origin.git");
  const seed = path.join(fixture.root, "seed");
  const checkout = path.join(fixture.home, "work", "app");
  git(fixture.root, ["init", "-q", "--bare", `--initial-branch=${branch}`, origin], fixture.home);
  git(fixture.root, ["init", "-q", `--initial-branch=${branch}`, seed], fixture.home);
  writeFileSync(path.join(seed, "README.md"), "seed\n");
  git(seed, ["add", "-A"], fixture.home);
  git(seed, ["commit", "-q", "-m", "seed"], fixture.home);
  git(seed, ["push", "-q", origin, branch], fixture.home);
  mkdirSync(path.dirname(checkout), { recursive: true });
  git(fixture.root, ["clone", "-q", origin, checkout], fixture.home);
  return { ...fixture, checkout };
}

test("ISS-14022 the resolver reads vibe.baseRef, then origin/HEAD, then falls back to main", (t) => {
  const { home, checkout } = cloneWithDefault(t, "master");
  assert.equal(defaultBranch(checkout), "master");
  assert.equal(defaultBranchRef(checkout), "refs/remotes/origin/master");
  assert.equal(defaultBranchCommit(checkout), git(checkout, ["rev-parse", "origin/master"], home));
  git(checkout, ["config", "vibe.baseRef", "release"], home);
  assert.equal(defaultBranch(checkout), "release", "vibe.baseRef still overrides the resolved branch");
  assert.equal(defaultBranchCommit(checkout), null, "an unfetched override has no commit");
  git(checkout, ["config", "--unset", "vibe.baseRef"], home);
  git(checkout, ["remote", "set-head", "origin", "--delete"], home);
  assert.equal(defaultBranch(checkout), "main", "main is only the last fallback");
});

test("ISS-14022 a vibe session in a repository whose default branch is master starts from master", (t) => {
  const { home, checkout } = cloneWithDefault(t, "master");
  rememberRepo(home, checkout);
  const created = runNode(SCRIPT, ["new", "--slug", "on-master", "--summary", "x", ...OPERATOR_ARGS], home, GENERIC);
  assert.equal(created.status, 0, JSON.stringify(created.json));
  assert.equal(created.json.session.baseCommit, git(checkout, ["rev-parse", "origin/master"], home));
  const listed = runNode(SCRIPT, ["list"], home, GENERIC);
  assert.equal(listed.status, 0, JSON.stringify(listed.json));
  assert.equal(listed.json.sessions[0].commitsAheadOfMain, 0, "the session's distance is measured from origin/master");
});

// Hard-coded `main` bases that remain, each a known follow-up or a deliberate reference to a branch named main.
// ISS-15204 is editing the files marked as such; they move to the resolver in a follow-up once it merges.
const ALLOWED = {
  "skills/handoff/scripts/handoff-gate.mjs": [1, "ISS-15204 file: fetches refs/heads/main for the gate"],
  "lib/handoff/scripts/handoff-gate-check.mjs": [4, "ISS-15204 file: compares the PR base with main"],
  "skills/vibe/scripts/plugin-version.mjs": [1, "ISS-15204 file: release base"],
  "skills/vibe/scripts/pre-pr-lanes.mjs": [4, "ISS-15204 file: lane bases and the main-preexisting comparison"],
  "lib/vibe/scripts/fetched-default.mjs": [1, "a second resolver used by ISS-15204 files (board.mjs, full-ci-check.mjs, refusing-checks.mjs)"],
  "lib/vibe/scripts/default-branch.mjs": [1, "the resolver's last fallback"],
  "skills/fleet-orchestrator/scripts/finding-brief.mjs": [1, "follow-up: --base default"],
  "skills/fleet-orchestrator/scripts/green-watch.mjs": [1, "follow-up: --branch default"],
  "skills/handoff/scripts/ci-job-shape.mjs": [1, "names origin/main in a checkout explanation"],
  "skills/handoff/scripts/frozen-render-gate.mjs": [2, "accepts main spellings as the frozen baseline"],
  "skills/handoff/scripts/pr-facts.mjs": [2, "follow-up: the stacked-base statement compares the PR base with main"],
  "skills/vibe/scripts/capture-guard.mjs": [1, "follow-up: capture default ref"],
  "skills/vibe/scripts/env-ctl.mjs": [1, "follow-up: env-ctl's own origin/HEAD fallback"],
  "skills/vibe/scripts/freshness.mjs": [2, "follow-up: freshness default branch"],
  "skills/vibe/scripts/migration-order.mjs": [1, "follow-up: --main default"],
  "skills/vibe/scripts/vibe-session-data.mjs": [2, "ticket text naming the base"],
  "skills/vibe-seed-refresh/scripts/seed-walk-guard.mjs": [3, "the seed refresh captures the main branch itself"],
  "lib/vibe/scripts/cloud-import.mjs": [2, "follow-up: cloud import base"],
};
const HARD_CODED_MAIN = /\b(?:refs\/remotes\/)?origin\/main\b|\["fetch",\s*"origin",\s*"main"\]|"--ref",\s*"main"|\|\|\s*["']main["']|\?\?\s*["']main["']|return\s+["']main["']|=\s*["']main["']\s*[;,)]|,\s*["']main["']\s*\)|[!=]==\s*["']main["']/g;
const NOT_SOURCE = /\.test\.|\/dist\/|test-fixtures?|-test-support|-test-fixture|\/fixtures?\/|\/assets\//;

function scripts(dir, found = []) {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (name === "node_modules") continue;
    if (statSync(file).isDirectory()) scripts(file, found);
    else if (/\.(?:mjs|cjs|js|sh)$/.test(name) && !NOT_SOURCE.test(file)) found.push(file);
  }
  return found;
}

/** Source text without comments, so prose that names main is not a call site. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\"'`])\/\/.*$/gm, "$1").replace(/^\s*#.*$/gm, "");
}

test("ISS-14022 no new hard-coded main base appears in vibe or fleet scripts", () => {
  const problems = [];
  for (const area of ["skills", "lib", "hooks", "shared"]) {
    for (const file of scripts(path.join(PLUGIN_ROOT, area))) {
      const relative = path.relative(PLUGIN_ROOT, file).split(path.sep).join("/");
      const count = code(readFileSync(file, "utf8")).match(HARD_CODED_MAIN)?.length ?? 0;
      const allowed = ALLOWED[relative]?.[0] ?? 0;
      if (count > allowed) problems.push(`${relative}: ${count} hard-coded main base(s), ${allowed} allowed; use default-branch.mjs`);
    }
  }
  assert.deepEqual(problems, []);
});

test("ISS-14022 the pull request guard takes the default branch from the shared resolver", () => {
  const guard = readFileSync(path.join(PLUGIN_ROOT, "hooks", "pr-create-guard.mjs"), "utf8");
  assert.match(guard, /import \{ defaultBranchCommit \} from "\.\.\/lib\/vibe\/scripts\/default-branch\.mjs";/);
  assert.doesNotMatch(guard, /function defaultBranchCommit/, "the resolver is never copied");
  assert.equal(execFileSync(process.execPath, ["--check", path.join(PLUGIN_ROOT, "hooks", "pr-create-guard.mjs")]).length, 0);
});
