import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { capturedFindings } from "../skills/vibe/scripts/fixtures/visual-qa-capture.mjs";
import { visualQaSessionSection } from "../lib/vibe/scripts/required-visual-qa.mjs";
import { recordAcceptedCritic } from "../lib/vibe/scripts/visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../lib/handoff/scripts/handoff-evidence.mjs";
import { bitbucketMergeProblem, mergeCalls, mergeGuard, mergeProblem } from "./merge-guard.mjs";
import { PRE_TOOL_USE_ROUTES } from "./pre-tool-use.mjs";
import { activatedChat } from "./activation-test-support.mjs";
import { recordedBinding } from "../lib/vibe/scripts/provider.mjs";
import { PROVIDER_ROOT } from "../skills/vibe/scripts/test-fixtures.mjs";

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), "pre-tool-use.mjs");

/** A gh stand-in: the signed-in login, and each PR number's author and branch. */
const fakeGh = (me, prs) => (args) => {
  if (args[0] === "api") return `${me}\n`;
  const pr = prs[args[2]?.startsWith("-") ? "current" : args[2]];
  return JSON.stringify({ author: { login: pr.author }, headRefName: pr.branch });
};

/**
 * A gh stand-in that resolves the repository as gh does: `-R` when given, else
 * the checkout the lookup runs in. `prs` is keyed `owner/repo#number`; every
 * pr view call is recorded in `views`.
 */
const repoGh = (me, checkouts, prs) => {
  const views = [];
  const gh = (args, { cwd } = {}) => {
    if (args[0] === "api") return `${me}\n`;
    const flag = args.indexOf("-R");
    const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(args[2]);
    const repo = url?.[1] ?? (flag >= 0 ? args[flag + 1] : checkouts[cwd]);
    const key = `${repo}#${url?.[2] ?? args[2]}`;
    views.push(key);
    const pr = prs[key];
    if (!pr) throw new Error(`no pull request ${key}`);
    return JSON.stringify({ author: { login: pr.author }, headRefName: pr.branch });
  };
  return { gh, views };
};

/** Two sibling checkouts whose PR 413 has different authors, as on 2026-11-09. */
function twoCheckouts(t) {
  const root = mkdtempSync(path.join(tmpdir(), "merge-guard-repos-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "symphony-alpha");
  const plugins = path.join(root, "claude-plugins");
  mkdirSync(app);
  mkdirSync(plugins);
  const { gh, views } = repoGh("operator", { [app]: "acme/app", [plugins]: "acme/plugins" }, {
    "acme/app#413": { author: "teammate", branch: "fetch-link-tree" },
    "acme/plugins#413": { author: "operator", branch: "fix/iss-13834" },
  });
  return { app, plugins, gh, views };
}

test("merging, enqueueing or arming auto-merge on another author's pull request is refused (#9169 was enqueued for its author)", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "merge-guard-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "wt"));
  const gh = fakeGh("operator", { 9169: { author: "teammate", branch: "fix/their-work" }, 9160: { author: "operator", branch: "vibe/bulk" }, current: { author: "operator", branch: "vibe/x" } });
  const problem = (command) => mergeProblem(command, gh, { cwd, environment: {} });
  assert.match(problem("gh pr merge 9169 --squash --auto -R acme/app"), /^pull request 9169 is teammate's \(branch fix\/their-work\), not operator's/);
  assert.match(problem("cd wt && gh pr merge --auto 9169"), /teammate's/);
  assert.equal(problem("gh pr merge 9160 --squash --auto"), null, "our own pull request");
  assert.equal(problem("gh pr merge --squash --auto"), null, "the current branch's own pull request");
  assert.equal(problem("MERGE_AUTHOR_OK=teammate gh pr merge 9169 --squash --auto"), null, "the operator approved it");
  assert.match(problem("MERGE_AUTHOR_OK=someone-else gh pr merge 9169 --auto"), /teammate's/);
  assert.equal(problem("gh pr view 9169 && git merge main"), null);
});

test("the repo and the target are read past value flags", () => {
  const pick = (calls) => calls.map(({ target, repo, allowed }) => ({ target, repo, allowed }));
  const options = { cwd: "/session", environment: {} };
  assert.deepEqual(pick(mergeCalls("gh pr merge -t 'title' --repo=acme/app 12 --auto", options)), [{ target: "12", repo: "acme/app", allowed: null }]);
  assert.deepEqual(pick(mergeCalls("gh pr merge --body-file b.md -R acme/app https://github.com/acme/app/pull/12", options)), [{ target: "https://github.com/acme/app/pull/12", repo: "acme/app", allowed: null }]);
  assert.deepEqual(pick(mergeCalls("gh pr merge -Racme/app 12", options)), [{ target: "12", repo: "acme/app", allowed: null }]);
  assert.deepEqual(pick(mergeCalls("gh -R acme/app pr merge 12", options)), [{ target: "12", repo: "acme/app", allowed: null }]);
  assert.deepEqual(mergeCalls("ssh host 'bash -lc \"gh pr merge 12 --auto\"'", options), [], "remote merges are not judged with local GitHub identity");
});

test("a leading cd decides the repository gh merges in, so the incident's own PR passes and another author's is refused (ISS-13886)", (t) => {
  const { app, plugins, gh, views } = twoCheckouts(t);
  const problem = (command, cwd = app) => mergeProblem(command, gh, { cwd, environment: {} });
  assert.equal(problem(`cd ${plugins} && gh pr merge 413 --squash --delete-branch`), null, "claude-plugins #413 is the operator's");
  assert.equal(problem(`cd ${plugins}; gh pr merge 413 --squash`), null);
  assert.equal(problem(`(cd ${plugins} && gh pr merge 413 --squash)`), null);
  assert.equal(problem(`env -C ${plugins} gh pr merge 413 --squash`), null, "a chdir prefix runs gh in that directory");
  assert.equal(problem(`env --chdir=${plugins} gh pr merge 413`), null);
  assert.equal(problem(`sudo -D ${plugins} gh pr merge 413`), null);
  assert.equal(problem(`pushd ${plugins} && gh pr merge 413`), null);
  assert.match(problem(`pushd ${plugins} && popd && gh pr merge 413`), /teammate's/);
  assert.match(problem(`cd ${app} && gh pr merge 413 --squash --auto`, plugins), /^pull request 413 is teammate's \(branch fetch-link-tree\)/, "the false pass: the session repo's #413 is the operator's");
  assert.match(problem(`cd ${app}; gh pr merge 413 --squash`, plugins), /teammate's/);
  assert.match(problem(`cd .. && cd ${path.basename(app)} && gh pr merge 413`, plugins), /teammate's/);
  assert.match(problem(`(cd ${plugins}); gh pr merge 413`), /teammate's/, "a subshell's cd does not move the parent shell");
  assert.deepEqual(views.slice(0, 2), ["acme/plugins#413", "acme/plugins#413"]);
});

test("an explicit -R wins over the directory and GH_REPO", (t) => {
  const { app, plugins, gh } = twoCheckouts(t);
  const problem = (command, environment = {}) => mergeProblem(command, gh, { cwd: app, environment });
  assert.equal(problem("gh pr merge 413 --squash -R acme/plugins"), null);
  assert.equal(problem("gh -R acme/plugins pr merge 413 --squash"), null);
  assert.match(problem(`cd ${plugins} && gh pr merge 413 --repo acme/app`), /teammate's/);
  assert.match(problem("gh pr merge 413 -R acme/app", { GH_REPO: "acme/plugins" }), /teammate's/);
  assert.match(problem("GH_REPO=acme/plugins gh pr merge 413 -R acme/app"), /teammate's/);
});

test("GH_REPO wins over the directory, from the session, an inline assignment or an export", (t) => {
  const { app, plugins, gh } = twoCheckouts(t);
  const problem = (command, environment = {}, cwd = app) => mergeProblem(command, gh, { cwd, environment });
  assert.equal(problem("gh pr merge 413 --squash", { GH_REPO: "acme/plugins" }), null);
  assert.match(problem("gh pr merge 413 --squash", { GH_REPO: "acme/app" }, plugins), /teammate's/);
  assert.match(problem("GH_REPO=acme/app gh pr merge 413", {}, plugins), /teammate's/);
  assert.equal(problem(`export GH_REPO=acme/plugins; cd ${app} && gh pr merge 413`), null);
  assert.match(problem(`export GH_REPO=acme/app && cd ${plugins} && gh pr merge 413`, {}, plugins), /teammate's/);
  assert.match(problem("GH_REPO=acme/plugins; gh pr merge 413"), /teammate's/, "an unexported shell variable never reaches gh");
  assert.equal(problem("GH_REPO=acme/plugins; export GH_REPO; gh pr merge 413"), null, "a bare export publishes the shell variable");
  assert.equal(problem("GH_REPO=acme/plugins; gh pr merge 413", { GH_REPO: "acme/other" }), null, "assigning an exported variable changes what gh sees");
  assert.match(problem("unset GH_REPO; gh pr merge 413", { GH_REPO: "acme/plugins" }), /teammate's/);
  assert.match(problem("GH_REPO= gh pr merge 413", { GH_REPO: "acme/plugins" }), /teammate's/, "an empty GH_REPO is unset");
});

test("a directory the guard cannot prove is refused with a request for -R, and gh is never asked", (t) => {
  const { app, plugins, gh, views } = twoCheckouts(t);
  const problem = (command, environment = {}) => mergeProblem(command, gh, { cwd: app, environment });
  for (const command of [
    'cd "$WT" && gh pr merge 413 --squash',
    'cd "$(git rev-parse --show-toplevel)" && gh pr merge 413',
    "cd `git rev-parse --show-toplevel`; gh pr merge 413",
    `cd ${plugins}/missing; gh pr merge 413`,
    `if [ -d ${plugins} ]; then cd ${plugins}; fi; gh pr merge 413`,
    'env -C "$WT" gh pr merge 413',
    `env -C ${plugins} bash -c 'gh pr merge 413'`,
    "cd ~/Source/claude-plugins && gh pr merge 413",
    "gh pr merge 413 -R $(echo acme/plugins)",
    "GH_REPO=$(echo acme/plugins) gh pr merge 413",
  ]) {
    assert.match(problem(command, { WT: plugins }) ?? "", /^gh pr merge 413 refused: cannot tell which repository .*; rerun with -R <owner\/repo>/, command);
  }
  assert.deepEqual(views, [], "no lookup ran against a guessed repository");
  assert.equal(problem(`WT=${plugins}; cd "$WT" && gh pr merge 413`), null, "a variable the command itself sets is known");
  assert.equal(problem('cd "$WT" && gh pr merge 413 -R acme/plugins'), null, "an explicit repository needs no directory");
  assert.equal(problem('cd "$WT" && gh pr merge 413', { GH_REPO: "acme/plugins" }), null);
  assert.equal(problem('cd "$WT" && gh pr merge https://github.com/acme/plugins/pull/413'), null, "a URL names its repository");
});

test("ISS-16244 a leading ~ or $HOME in cd resolves to the home folder the shell uses", (t) => {
  const { app, plugins, gh, views } = twoCheckouts(t);
  const home = path.dirname(plugins);
  const problem = (command, environment = { HOME: home }) => mergeProblem(command, gh, { cwd: app, environment });
  for (const command of ["cd ~/claude-plugins && gh pr merge 413", "cd $HOME/claude-plugins && gh pr merge 413",
    'cd "${HOME}/claude-plugins" && gh pr merge 413', `HOME=${home}; cd ~/claude-plugins && gh pr merge 413`]) {
    assert.equal(problem(command), null, command);
  }
  assert.deepEqual([...new Set(views)], ["acme/plugins#413"], "only the named checkout's repository was asked");
  assert.match(problem("cd ~other/claude-plugins && gh pr merge 413") ?? "", /cannot tell which repository/, "another account's home is not known");
  for (const operand of ['"~/claude-plugins"', "'~/claude-plugins'", "\\~/claude-plugins", "'$HOME/claude-plugins'"]) {
    assert.match(problem(`cd ${operand}; gh pr merge 413`) ?? "", /cannot tell which repository/, `${operand} is not the home folder`);
  }
});

test("parsed merge uses the actual PR target and inline author option", (t) => {
  const { app, gh, views } = twoCheckouts(t);
  const problem = (command) => mergeProblem(command, gh, { cwd: app, environment: {} });
  assert.match(problem('PR=413; gh pr merge "$PR" --body=--disable-auto'), /^pull request 413 is teammate's/);
  const actual = mergeCalls('PR=413; REPO=acme/app; APPROVED=teammate; MERGE_AUTHOR_OK="$APPROVED" gh -R="$REPO" pr merge "$PR" --body "--disable-auto"', { cwd: app });
  assert.deepEqual(actual.map(({ target, repo, allowed, disableAuto }) => ({ target, repo, allowed, disableAuto })),
    [{ target: "413", repo: "acme/app", allowed: "teammate", disableAuto: false }]);
  assert.match(problem('gh pr merge "$PR"'), /cannot tell which repository.*\$PR/);
  assert.equal(views.length, 1, "only the resolved target went to gh");
});

test("the hook denies through the PreToolUse contract and stays silent when gh cannot answer", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "merge-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gh = path.join(dir, "gh");
  writeFileSync(gh, '#!/usr/bin/env bash\nif [ "$1" = api ]; then echo operator; else echo \'{"author":{"login":"teammate"},"headRefName":"fix/x"}\'; fi\n', { mode: 0o755 });
  const chat = activatedChat(t);
  const run = (command, bin = gh) => spawnSync(process.execPath, [GUARD], { input: JSON.stringify(chat.payload({ tool_name: "Bash", cwd: dir, tool_input: { command } })), encoding: "utf8", env: { ...chat.env, MERGE_GUARD_GH: bin } });
  assert.equal(JSON.parse(run("gh pr merge 9169 --auto").stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(run("git status").stdout, "");
  const broken = run("gh pr merge 9169 --auto", path.join(dir, "missing-gh"));
  assert.equal(broken.stdout, "");
  assert.match(broken.stderr, /^merge-guard: /);
  assert.ok(PRE_TOOL_USE_ROUTES.Bash.some((guard) => guard.run === mergeGuard), "the Bash guard is routed");
});

test("the merge hook warns about an uncited expectation without refusing, and still refuses what it refused before (ISS-16226 AC-98)", (t) => {
  const chat = activatedChat(t);
  const checkout = path.join(chat.home, "checkout");
  mkdirSync(checkout);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, env: chat.env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", "https://github.com/paper-kite/seedbox.git");
  const spec = path.join(checkout, "sample.test.js");
  writeFileSync(spec, 'expect(answer).toBe("oak");\n');
  git("add", "sample.test.js");
  git("commit", "--quiet", "-m", "Set the initial expectation");
  const baseRefOid = git("rev-parse", "HEAD");
  git("switch", "-qc", "feature");
  writeFileSync(spec, 'expect(answer).toBe("elm");\n');
  // The citation exercises the provider's source lookup but does not cover the assertion on line one.
  git("commit", "--quiet", "-am", "Change the expected answer", "-m", "Test expectation source: sample.test.js:2 — product requirements #7");
  const headRefOid = git("rev-parse", "HEAD");
  const gh = path.join(chat.home, "gh");
  const pr = { author: { login: "owner" }, headRefName: "feature", baseRefOid, headRefOid, number: 7, body: "" };
  const run = (provider, { files = [], login = "owner", command = "gh pr merge 7 -R paper-kite/seedbox" } = {}) => {
    writeFileSync(path.join(checkout, ".git", "vibe-session.json"), JSON.stringify({ provider }));
    const shown = { ...pr, author: { login }, files: files.map((file) => ({ path: file })), changedFiles: files.length };
    writeFileSync(gh, `#!${process.execPath}
const [command, action] = process.argv.slice(2);
if (command === "api" && action === "user") console.log("owner");
else if (command === "pr" && action === "view") console.log(${JSON.stringify(JSON.stringify(shown))});
else process.exitCode = 1;
`, { mode: 0o755 });
    const payload = chat.payload({
      hook_event_name: "PreToolUse", turn_id: "fixture-turn", tool_name: "Bash", cwd: checkout,
      tool_input: { command },
    });
    const result = spawnSync(process.execPath, [GUARD], {
      input: JSON.stringify(payload), encoding: "utf8", env: { ...chat.env, MERGE_GUARD_GH: gh },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout, result.stderr || "the hook did not emit a result");
    return JSON.parse(result.stdout);
  };
  const refusal = (...args) => {
    const output = run(...args);
    assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
    assert.doesNotMatch(JSON.stringify(output), /Merge warning/, "a refusal carries no citation warning beside it");
    return output.hookSpecificOutput.permissionDecisionReason;
  };

  const repair = refusal({ state: "unprobed", name: "paper-provider" });
  assert.match(repair, /visual QA cannot be checked because a provider cannot be read \(.*without connection states/);

  const ordinary = run({ state: "none" });
  const warning = "Merge warning: test expectations changed with no current source at sample.test.js:1. The merge goes on.";
  assert.equal(ordinary.systemMessage, warning, "both harnesses show systemMessage to the person");
  assert.equal(ordinary.hookSpecificOutput.additionalContext, warning);
  assert.equal(ordinary.hookSpecificOutput.permissionDecision, undefined);
  assert.doesNotMatch(JSON.stringify(ordinary), /override|MERGE_|re-cite|\?/i);

  pr.baseRefOid = "0".repeat(40);
  assert.match(run({ state: "none" }).systemMessage, /^Merge warning: test expectations could not be checked \(.*\)\. The merge goes on\.$/);
  pr.baseRefOid = baseRefOid;

  assert.match(refusal({ state: "none" }, { login: "teammate" }), /never merge, enqueue or arm auto-merge on another author's pull request/);
  assert.match(refusal({ state: "none" }, { command: 'cd "$SOMEWHERE" && gh pr merge 7' }), /cannot tell which repository it targets/);
  const ui = { state: "bound", name: "vibe-closedloop-provider", root: PROVIDER_ROOT, capabilities: ["recipes"] };
  assert.match(refusal(ui, { files: ["apps/app/page.tsx"] }), /visual QA is required/);
});

test("the hook looks the pull request up in the directory the command runs in, without the session's GH_REPO", (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "merge-guard-hook-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = path.join(root, "session");
  const other = path.join(root, "other");
  mkdirSync(session);
  mkdirSync(other);
  const gh = path.join(root, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash
if [ "$1" = api ]; then echo operator; exit 0; fi
if [ -n "$GH_REPO" ]; then echo "GH_REPO leaked" >&2; exit 1; fi
case " $* " in *" -R acme/other "*) echo '{"author":{"login":"teammate"},"headRefName":"fix/other"}'; exit 0;; esac
if [ "$(pwd -P)" = "${other}" ]; then echo '{"author":{"login":"teammate"},"headRefName":"fix/other"}'; else echo '{"author":{"login":"operator"},"headRefName":"vibe/mine"}'; fi
`, { mode: 0o755 });
  const chat = activatedChat(t);
  const run = (command, extra = {}) => {
    const env = { ...chat.env, MERGE_GUARD_GH: gh, ...extra };
    if (!("GH_REPO" in extra)) delete env.GH_REPO;
    const result = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(chat.payload({ tool_name: "Bash", cwd: session, tool_input: { command } })), encoding: "utf8", env });
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : result.stderr;
  };
  assert.equal(run("gh pr merge 7 --squash"), "", "the session checkout's own pull request");
  assert.equal(run(`cd ${other} && gh pr merge 7 --squash`).permissionDecision, "deny");
  assert.equal(run("gh pr merge 7 --squash", { GH_REPO: "acme/other" }).permissionDecision, "deny");
  assert.match(run('cd "$WT" && gh pr merge 7', { WT: other }).permissionDecisionReason, /rerun with -R <owner\/repo>/);
});

/** The ClosedLoop provider's binding as a session records it, which declares the repository's UI paths. */
function uiBinding(t) {
  const worktree = mkdtempSync(path.join(tmpdir(), "merge-guard-visual-qa-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q", "-b", "vibe/ui", worktree]);
  const gitDir = spawnSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ branch: "vibe/ui", provider: { state: "bound", name: "vibe-closedloop-provider",
    capabilities: ["tickets", "plans", "graph", "memory", "recipes"], root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../vibe-closedloop-provider") } }));
  return { worktree, binding: recordedBinding({ worktree }) };
}

test("ISS-15838 merge exempts a play-only change at the verified PR refs", t => {
  const { worktree, binding } = uiBinding(t);
  const file = "apps/storybook/stories/row.stories.tsx";
  const story = 'export default { title: "Row" };\nexport const Row = { play: () => { verify("old"); } };\n';
  mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
  const git = (...args) => {
    const result = spawnSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = source => {
    writeFileSync(path.join(worktree, file), source);
    git("add", file);
    git("commit", "-qm", "story");
    return git("rev-parse", "HEAD");
  };
  const base = commit(story);
  const play = commit(story.replace('"old"', '"new"'));
  const render = commit(story.replace("play:", "args: { label: 'changed' }, play:"));
  const verdict = (head, comparedHead = head, baseRef = base) => mergeProblem("gh pr merge 7 --squash", args => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) {
      return JSON.stringify({ files: [{ path: file }], changedFiles: 1, headRefOid: head });
    }
    if (args.includes("baseRefOid,headRefOid")) {
      if (baseRef instanceof Error) throw baseRef;
      return JSON.stringify({ baseRefOid: baseRef, headRefOid: comparedHead });
    }
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  }, { cwd: worktree, environment: {}, binding });
  assert.equal(verdict(play), null);
  assert.match(verdict(render), /visual QA is required/);
  assert.match(verdict(play, render), /visual QA is required/);
  assert.match(verdict(play, play, null), /visual QA is required/, "an old GitHub response without a base keeps the path-based verdict");
  assert.match(verdict(play, play, new Error("HTTP 502")), /visual QA is required/, "a failed extra GitHub lookup keeps the path-based verdict");
  git("remote", "add", "origin", "https://bitbucket.org/example/product.git");
  const host = {
    repository: "example/product",
    identity: () => "operator",
    pullRequest: () => ({ state: "OPEN", headRefOid: play, headRefName: "vibe/ui", author: { login: "operator" } }),
    changedFiles: () => [file],
  };
  assert.match(bitbucketMergeProblem(host, { worktree, number: 7, expectedHead: play, environment: {} }),
    /Bitbucket PR #7 merge refused: visual QA is required/, "a path-only Bitbucket response keeps the path-based verdict");
});

test("a pull request that changes UI paths is merged only with visual QA findings for its current head (a UI PR was reported ready with none)", (t) => {
  const { worktree, binding } = uiBinding(t);
  const head = "c".repeat(40);
  const prs = { 7: { files: [{ path: "apps/app/header.tsx" }, { path: "README.md" }], changedFiles: 2 }, 8: { files: [{ path: "apps/api/route.ts" }], changedFiles: 1 },
    9: { files: [{ path: "README.md" }], changedFiles: 150 } };
  let body = "";
  const gh = (args) => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) return JSON.stringify({ ...prs[args[2]], headRefOid: head, body });
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  };
  const findings = (value) => {
    const record = capturedFindings(worktree, value, ["apps/app/header.tsx"]);
    body = visualQaSessionSection(record);
    const file = path.join(worktree, "findings.json");
    writeFileSync(file, JSON.stringify(record));
    // AC-10: the merge reads findings only as the merge worktree's accepted visual-qa-critic left them for the PR head.
    const report = path.join(worktree, "critic-report.json");
    writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(file) }));
    recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
    return "findings.json";
  };
  const problem = (command) => mergeProblem(command, gh, { cwd: worktree, environment: {}, binding });
  assert.match(problem("gh pr merge 7 --squash --auto") ?? "", /gh pr merge 7 refused: visual QA is required \(1 changed file\(s\)[^)]*apps\/app\/header\.tsx\)[\s\S]*VISUAL_QA_FINDINGS=<findings\.json> gh pr merge \.\.\. with findings for head c{40}/);
  assert.equal(problem(`VISUAL_QA_FINDINGS=${findings({ head, findings: [] })} gh pr merge 7 --squash --auto`), null, "findings for the current head let it merge");
  assert.match(problem(`VISUAL_QA_FINDINGS=${findings({ head: "d".repeat(40), findings: [] })} gh pr merge 7 --squash --auto`) ?? "", /ran on d{40}, not the current source c{40}/,
    "findings for an older head are refused");
  const open = [{ id: "F1", summary: "clipped", route: "/", viewport: "1280", selector: "h1", touchedSurface: true }];
  assert.match(problem(`VISUAL_QA_FINDINGS=${findings({ head, findings: open })} gh pr merge 7 --squash --auto`) ?? "", /F1: a finding on a touched surface needs disposition/);
  assert.equal(problem("gh pr merge 7 --disable-auto"), null, "turning auto-merge off needs no findings");
  const foreign = (args) => (args[0] === "api" ? "operator\n" : JSON.stringify({ author: { login: "someone-else" }, headRefName: "vibe/ui" }));
  assert.match(mergeProblem("gh pr merge 7 --disable-auto", foreign, { cwd: worktree, environment: {}, binding }) ?? "", /is someone-else's/,
    "the author check still applies to --disable-auto");
  assert.equal(problem("gh pr merge 8 --squash --auto"), null, "a pull request outside the UI paths needs no findings");
  assert.match(problem("gh pr merge 9 --squash --auto") ?? "", /listed only part of its changed files/, "a cut-short file list is treated as UI");
  const unbound = path.join(worktree, "unbound");
  mkdirSync(unbound);
  assert.equal(spawnSync("git", ["init", "-q", "-b", "vibe/ui", unbound]).status, 0);
  assert.equal(mergeProblem("gh pr merge 7 --squash --auto", gh, { cwd: unbound, environment: {}, binding: null }), null,
    "a checkout with no declared UI paths needs no findings");
  const silent = (args) => {
    if (args.includes("files,changedFiles,headRefOid,body")) throw new Error("HTTP 502");
    return gh(args);
  };
  assert.match(mergeProblem("gh pr merge 7 --squash --auto", silent, { cwd: worktree, environment: {}, binding }) ?? "",
    /visual QA cannot be checked because gh could not list the pull request's files \(HTTP 502\)/, "a failed file lookup refuses rather than merging unseen");
});

test("AC-7 V-09: the merge guard counts a reason only when the merge's worktree holds the accepted critic receipt for the PR head", (t) => {
  const { worktree, binding } = uiBinding(t);
  const head = "c".repeat(40);
  const types = "apps/app/header.types.ts";
  const record = capturedFindings(worktree, { head, findings: [], uncaptured: [{ path: types, reason: "type-only module; no screen renders it", verdict: "accepted" }] },
    ["apps/app/header.tsx"]);
  const findings = path.join(worktree, "findings.json");
  writeFileSync(findings, JSON.stringify(record));
  const gh = (args) => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) {
      return JSON.stringify({ files: [{ path: "apps/app/header.tsx" }, { path: types }, { path: "apps/app/header.test.tsx" }], changedFiles: 3, headRefOid: head, body: visualQaSessionSection(record) });
    }
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  };
  const problem = () => mergeProblem("VISUAL_QA_FINDINGS=findings.json gh pr merge 7 --squash --auto", gh, { cwd: worktree, environment: {}, binding });
  assert.match(problem() ?? "", /no accepted visual-qa-critic report names these findings for head c{40}: have the visual-qa-critic review these findings at this head/,
    "a reason with no accepted critic receipt is refused, with the findings themselves (AC-10)");
  const report = path.join(worktree, "critic-report.json");
  writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(findings) }));
  recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
  assert.equal(problem(), null, "the receipt in the merge's worktree lets the accepted reason stand, and the test file needs nothing");
});

test("AC-10 W-15: the merge guard reads findings only with the merge worktree's accepted visual-qa-critic record of the same bytes for the PR head", (t) => {
  const { worktree, binding } = uiBinding(t);
  const head = "c".repeat(40);
  const record = capturedFindings(worktree, { head, findings: [] }, ["apps/app/header.tsx"]);
  const findings = path.join(worktree, "findings.json");
  writeFileSync(findings, JSON.stringify(record));
  const gh = (args) => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) return JSON.stringify({ files: [{ path: "apps/app/header.tsx" }], changedFiles: 1, headRefOid: head, body: visualQaSessionSection(record) });
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  };
  const problem = () => mergeProblem("VISUAL_QA_FINDINGS=findings.json gh pr merge 7 --squash --auto", gh, { cwd: worktree, environment: {}, binding });
  assert.match(problem() ?? "", /gh pr merge 7 refused: visual QA is required [\s\S]*: visual QA findings \S+findings\.json: no accepted visual-qa-critic report names these findings for head c{40}: have the visual-qa-critic review these findings at this head/,
    "findings with no accepted critic record are refused, naming the critic step");
  const report = path.join(worktree, "critic-report.json");
  writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(findings) }));
  recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
  assert.equal(problem(), null, "the same findings pass once the merge worktree records the accepted critic for the PR head");
  writeFileSync(findings, JSON.stringify({ ...record, findings: [{ id: "F9", summary: "edited", touchedSurface: false }] }));
  assert.match(problem() ?? "", /visual QA findings \S+findings\.json changed after the visual-qa-critic accepted them: have the visual-qa-critic review these findings at this head/,
    "findings changed after acceptance are refused");
});

test("ISS-16244 the merge guard honors a quoted operator visual QA exception for the exact head and ticket", (t) => {
  const { worktree, binding } = uiBinding(t);
  const head = "c".repeat(40);
  const home = path.join(worktree, "fleet");
  const program = path.join(home, "programs", "ui");
  mkdirSync(program, { recursive: true });
  const board = (writer) => writeFileSync(path.join(program, "board.json"),
    JSON.stringify({ writers: { ui: { tickets: ["ISS-7"], branch: "vibe/ui", repo: "acme/app", ...writer } } }));
  const gh = (args) => {
    if (args[0] === "api") return "operator\n";
    if (args.includes("files,changedFiles,headRefOid,body")) return JSON.stringify({ files: [{ path: "apps/app/header.tsx" }], changedFiles: 1, headRefOid: head, body: "" });
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  };
  const problem = (ruling, prefix = "") => {
    writeFileSync(path.join(program, "rulings.md"), `${ruling}\n`);
    return mergeProblem(`${prefix}gh pr merge 7 -R acme/app --squash`, gh, { cwd: worktree, environment: { HOME: worktree, FLEET_HOME: home }, binding });
  };
  const ruling = `- Ruling 2026-12-10 (operator message): "Merge it, disclose the missing capture." ISS-7 visual QA override: ${head}`;
  board({});
  assert.equal(problem(ruling), null, "the recorded exception lets the merge through without findings");
  assert.equal(problem(ruling, "VISUAL_QA_FINDINGS=missing.json "), null, "and with findings the guard would refuse");
  for (const [reason, line] of [["another head", ruling.replace(head, "d".repeat(40))], ["another ticket", ruling.replace("ISS-7", "ISS-70")],
    ["an unquoted line", ruling.replaceAll('"', "")], ["an orchestrator's line", ruling.replace("operator message", "orchestrator message")]]) {
    assert.match(problem(line) ?? "", /visual QA is required/, reason);
  }
  board({ repo: "acme/other" });
  assert.match(problem(ruling) ?? "", /visual QA is required/, "a writer of another repository");
});

test("the hook reads the session's binding and refuses a UI pull request without findings through the PreToolUse contract", (t) => {
  const { worktree } = uiBinding(t);
  const gh = path.join(worktree, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash
if [ "$1" = api ]; then echo operator; exit 0; fi
case " $* " in *" files,changedFiles,headRefOid,body "*) echo '{"files":[{"path":"apps/app/header.tsx"}],"changedFiles":1,"headRefOid":"${"c".repeat(40)}"}'; exit 0;; esac
echo '{"author":{"login":"operator"},"headRefName":"vibe/ui"}'
`, { mode: 0o755 });
  const chat = activatedChat(t);
  const result = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(chat.payload({ tool_name: "Bash", cwd: worktree, tool_input: { command: "gh pr merge 7 --squash --auto" } })),
    encoding: "utf8", env: { ...chat.env, MERGE_GUARD_GH: gh } });
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, "deny");
  assert.match(output.permissionDecisionReason, /visual QA is required/);
});

test("ISS-15030 AC-7 a pull request over GitHub's 100-file view is judged on its full paginated file list", (t) => {
  const { worktree, binding } = uiBinding(t);
  const head = "c".repeat(40);
  const docs = Array.from({ length: 101 }, (_, index) => `docs/page-${index}.md`);
  const prs = { 454: docs, 455: [...docs.slice(0, 100), "apps/app/header.tsx"] };
  const calls = [];
  const gh = (args, { paginationFails = false } = {}) => {
    calls.push(args.join(" "));
    if (args[0] === "api" && args[1] === "user") return "operator\n";
    if (args[0] === "api") {
      const number = /^repos\/acme\/app\/pulls\/(\d+)\/files$/.exec(args[2])?.[1];
      assert.ok(args.includes("--paginate"), "every page is read");
      if (paginationFails || !number) throw new Error("HTTP 502");
      return prs[number].join("\n") + "\n";
    }
    if (args.includes("files,changedFiles,headRefOid,body")) {
      // gh pr view lists at most 100 files.
      return JSON.stringify({ files: prs[args[2]].slice(0, 100).map((file) => ({ path: file })), changedFiles: prs[args[2]].length, headRefOid: head, body: "" });
    }
    if (args.includes("url")) return JSON.stringify({ url: `https://github.com/acme/app/pull/${args[2]}` });
    return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/ui" });
  };
  const problem = (command, options) => mergeProblem(command, (args) => gh(args, options), { cwd: worktree, environment: {}, binding });
  assert.equal(problem("gh pr merge 454 --squash --auto"), null, "101 non-UI files merge without visual QA");
  assert.ok(calls.includes("api --paginate repos/acme/app/pulls/454/files --jq .[].filename"));
  const ui = problem("gh pr merge 455 --squash --auto") ?? "";
  assert.match(ui, /visual QA is required \(1 changed file\(s\)[^)]*apps\/app\/header\.tsx\)/, "the 101st file is UI");
  assert.doesNotMatch(ui, /listed only part/);
  assert.match(problem("gh pr merge 454 --squash --auto", { paginationFails: true }) ?? "", /listed only part of its changed files/,
    "a failed pagination is still treated as partial");
});
