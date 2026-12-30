import { tmpdir } from "node:os";
import { bindChat } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { runDiffRules, storyId } from "./diff-rules.mjs";
import { frozenHeavySlots, frozenInputs, frozenRenders, frozenStoryFiles, rebuildStatics, selectFrozenStoryFiles } from "./frozen-render.mjs";
import { acceptRemoteResult, emitFrozenVerdict, frozenComparisonBase, frozenGate, GateExit } from "./frozen-render-gate.mjs";
import { sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { BASE, BLUE, fakeBrowser, GREY, HEAD, passes, sandbox, shot, throws } from "./frozen-render-test-fixture.mjs";
import { isFrozenStory, run } from "./diff-rules-test-fixture.mjs";
import { bindProviderInProcess, git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";

const fixture = bindProviderInProcess(after);
const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), "frozen-render-gate.mjs");

const FIRST = "apps/storybook/stories/first.stories.tsx";
const SECOND = "apps/storybook/stories/second.stories.tsx";
const COMPONENT = "packages/design-system/components/first.tsx";
const BASE_FILES = {
  [FIRST]: 'import { First } from "@repo/design-system/components/first";\nexport default { title: "Composites v1.0/First", tags: ["v1.0"] };\nexport const Default = {};\nexport const Open = {};\n',
  [SECOND]: 'export default { title: "Composites v1.0/Second", tags: ["v1.0"] };\nexport const Default = {};\n',
  [COMPONENT]: "export const First = 1;\n",
  "apps/storybook/stories/current.stories.tsx": 'import { First } from "@repo/design-system/components/first";\nexport default { title: "Composites/Current" };\nexport const Default = {};\n',
};

test("selection matches the diff rules' frozen-render finding: closure hits only, renames counted, nothing for an unrelated change", (t) => {
  const finding = (result) => result.blocking.find((entry) => entry.rule === "frozen-render");
  const component = run(t, { base: BASE_FILES, head: { [COMPONENT]: "export const First = 2;\n" } });
  assert.deepEqual(selectFrozenStoryFiles(component.checkout, component.baseSha), [FIRST]);
  assert.match(finding(component).problem, /1 frozen v1\.0 story files .*first\.stories\.tsx$/);
  const unrelated = run(t, { base: BASE_FILES, head: { "docs/readme.md": "changed\n" } });
  assert.deepEqual(selectFrozenStoryFiles(unrelated.checkout, unrelated.baseSha), []);
  assert.equal(finding(unrelated), undefined);
  const global = run(t, { base: BASE_FILES, head: { "apps/storybook/.storybook/preview-head.html": "<style></style>\n" } });
  assert.deepEqual(selectFrozenStoryFiles(global.checkout, global.baseSha).sort(), [FIRST, SECOND]);
  // A committed rename moves the imported file out from under the story: only its old path is in the story's closure.
  const renamed = run(t, { base: BASE_FILES, commit: true,
    head: { [COMPONENT]: null, "packages/design-system/components/first-renamed.tsx": "export const First = 1;\n" } });
  assert.match(git(renamed.checkout, ["diff", "--name-status", "-M", renamed.baseSha], fixture.home), /^R100/m, "git reports a rename");
  assert.deepEqual(selectFrozenStoryFiles(renamed.checkout, renamed.baseSha), [FIRST]);
  assert.ok(finding(renamed));
  assert.equal(isFrozenStory(BASE_FILES[FIRST]), true);
});

const summaryFor = async (t, plays) => frozenRenders({ ids: ["first--default"], fileCount: 1, baseUrl: BASE, headUrl: HEAD,
  browser: fakeBrowser(plays), out: sandbox(t).out, command: "frozen-render.mjs --base abc --story-file a.stories.tsx", inputs: "0123456789abcdef" });

test("the gate prints one PASS line, appends the change-log line, and passes an empty selection without rendering (ISS-14395)", async (t) => {
  const { out } = sandbox(t);
  const changeLog = path.join(out, "changes.md");
  mkdirSync(out, { recursive: true });
  writeFileSync(changeLog, "earlier line");
  const summary = await summaryFor(t, { [BASE]: { "first--default": passes(shot(GREY)) }, [HEAD]: { "first--default": passes(shot(GREY)) } });
  const calls = [];
  const result = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog, workers: 3 }, {
    record: () => null, select: () => [FIRST], launch: () => "launcher",
    compare: async (args, dependencies) => { calls.push({ args, dependencies }); return summary; },
  });
  assert.deepEqual(result, { exitCode: GateExit.Pass, line: "FROZEN PASS 1 files 1 stories inputs 0123456789abcdef" });
  assert.equal(calls[0].args.staticBuild, true, "the gate always renders static builds");
  assert.equal(calls[0].args.workers, 3);
  assert.deepEqual(calls[0].args.storyFiles, [FIRST]);
  assert.equal(calls[0].dependencies.launch, "launcher");
  assert.equal(readFileSync(changeLog, "utf8"), `earlier line\n${summary.changeLogLine}\n`);

  const empty = await frozenGate({ repo: "/repo", base: "abc", out, changeLog }, {
    record: () => null, select: () => [], inputsOf: (_repo, _base, files) => `digest-of-${files.length}`,
    compare: async () => { throw new Error("nothing selected, nothing rendered"); }, launch: () => { throw new Error("no browser"); },
  });
  assert.deepEqual(empty, { exitCode: GateExit.Pass, line: "FROZEN PASS 0 files 0 stories inputs digest-of-0" });
});

test("the gate prints one BLOCK line naming results.json and writes no change-log line for the known-changed story (ISS-14395)", async (t) => {
  const { out } = sandbox(t);
  const changeLog = path.join(out, "changes.md");
  const summary = await summaryFor(t, { [BASE]: { "first--default": passes(shot(GREY)) }, [HEAD]: { "first--default": passes(shot(GREY, BLUE)) } });
  const result = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog }, {
    record: () => null, select: () => [FIRST], launch: () => "launcher", compare: async () => summary,
  });
  assert.deepEqual(result, { exitCode: GateExit.Block, line: `FROZEN BLOCK 1 stories: ${path.join(out, "results.json")}`,
    repetitionReport: ["# Blocking", "- first--default: the render changed"] });
  assert.throws(() => readFileSync(changeLog, "utf8"), /ENOENT/);
});

test("a blocked gate names only the blocking stories under its blocking heading, apart from retries and the unstable-on-base report", async (t) => {
  const { out } = sandbox(t);
  const failsUntilRetried = [...Array(4).fill(throws("dialog not visible yet", shot(GREY))), passes(shot(GREY))];
  const browser = fakeBrowser({
    [BASE]: { "a--changed": passes(shot(GREY)), "b--flaky": [passes(shot(GREY)), passes(shot(GREY)), throws("dialog hidden", shot(BLUE)), passes(shot(GREY))],
      "c--retried": failsUntilRetried },
    [HEAD]: { "a--changed": passes(shot(BLUE)), "b--flaky": throws("dialog hidden", shot(BLUE)), "c--retried": passes(shot(GREY)) },
  });
  const summary = await frozenRenders({ ids: ["a--changed", "b--flaky", "c--retried"], fileCount: 1, baseUrl: BASE, headUrl: HEAD, browser, out, command: "frozen-render.mjs" });
  const result = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog: path.join(out, "changes.md") }, {
    record: () => null, select: () => [FIRST], launch: () => "launcher", compare: async () => summary,
  });
  const written = { stdout: "", stderr: "" };
  const stream = (name) => ({ write: (text) => { written[name] += text; } });
  assert.equal(emitFrozenVerdict(result, { stdout: stream("stdout"), stderr: stream("stderr") }), GateExit.Block);
  assert.equal(written.stdout, `FROZEN BLOCK 1 stories: ${path.join(out, "results.json")}\n`);
  assert.equal(written.stderr, [
    "# Blocking",
    "- a--changed: the render changed",
    "# Base retries",
    "identical c--retried; base Storybook play PASS with 40000 ms",
    "# Unstable on base, not blocking",
    "## b--flaky (unstable-on-base)",
    "- Base: completed with no exception or error event",
    "- Base: storyThrewException fired: dialog hidden",
    "- Head: storyThrewException fired: dialog hidden",
    "",
  ].join("\n"));
});

test("a clearing gate prints retry and unstable output under their own headings", async (t) => {
  const { out } = sandbox(t);
  mkdirSync(out, { recursive: true });
  const retry = "identical c--retried; base Storybook play PASS with 40000 ms";
  const unstable = ["## b--flaky (unstable-on-base)", "- Base: dialog hidden", "- Head: dialog hidden"];
  const result = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog: path.join(out, "changes.md") }, {
    record: () => null, select: () => [FIRST], launch: () => "launcher",
    compare: async () => ({ ok: true, storyFiles: 1, stories: 2, inputs: "fixture", changeLogLine: "covered",
      lines: [retry, "summary: 2 stories"], repetitionReport: unstable }),
  });
  let stderr = "";
  const exit = emitFrozenVerdict(result, { stdout: { write: () => {} }, stderr: { write: (text) => { stderr += text; } } });
  assert.equal(exit, GateExit.Pass);
  assert.equal(stderr, ["# Base retries", retry, "# Unstable on base, not blocking", ...unstable, ""].join("\n"));
});

for (const [name, headMessage, exit, reason] of [
  ["clears color-only play differences", "\x1b[2mExpected\x1b[0m \x1b[31ma dialog\x1b[39m", GateExit.Pass,
    "fails the same way on the base: storyThrewException fired: Expected a dialog"],
  ["blocks genuine play differences after removing color", "\x1b[2mExpected\x1b[0m \x1b[31ma menu\x1b[39m", GateExit.Block,
    "the failure changed: base storyThrewException fired: Expected a dialog, branch storyThrewException fired: Expected a menu"],
]) {
  test(`ISS-15797: the gate ${name}`, async (t) => {
    const { out } = sandbox(t);
    mkdirSync(out, { recursive: true });
    const screenshot = shot(GREY);
    const summary = await summaryFor(t, {
      [BASE]: { "first--default": throws("Expected a dialog", screenshot) },
      [HEAD]: { "first--default": throws(headMessage, screenshot) },
    });
    const result = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog: path.join(out, "changes.md") }, {
      record: () => null, select: () => [FIRST], launch: () => "launcher", compare: async () => summary,
    });
    assert.equal(result.exitCode, exit, summary.lines.join("\n"));
    assert.ok(summary.lines.some((line) => line.endsWith(reason)), summary.lines.join("\n"));
    if (exit === GateExit.Block) assert.equal(summary.blocking[0].evidence.head.play.error, "Expected a menu");
  });
}

test("without --base-dir the gate prepares both base worktrees in private state outside Git metadata (ISS-15825)", async (t) => {
  const { out: root } = sandbox(t);
  const repo = path.join(root, "repo");
  const out = path.join(repo, ".git", "vibe-frozen-render");
  mkdirSync(out, { recursive: true });
  const changeLog = path.join(out, "changes.md");
  const summary = await summaryFor(t, { [BASE]: { "first--default": passes(shot(GREY)) }, [HEAD]: { "first--default": passes(shot(GREY)) } });
  const events = [];
  const dependencies = {
    record: () => null, select: () => [FIRST, SECOND], launch: () => "launcher",
    prepare: (args) => events.push(["prepare", args]),
    bootstrap: (dir) => { events.push(["bootstrap", dir]); return { status: "OK" }; },
    removeWorktree: (repo, dir) => events.push(["remove", repo, dir]),
    compare: async (args) => {
      events.push(["compare", args.baseDir]);
      await args.withCleanBase(async (dir) => events.push(["clean-main", dir]));
      return summary;
    },
  };
  const result = await frozenGate({ repo, base: "abc", out, changeLog }, dependencies);
  assert.equal(result.exitCode, GateExit.Pass, result.line);
  const own = events[0][1].dir;
  const main = events[3][1].dir;
  assert.notEqual(own, main);
  const privateRoot = path.join(fixture.home, ".codex", "vibe", "frozen-base");
  for (const dir of [own, main]) {
    assert.equal(path.dirname(dir), privateRoot);
    assert.ok(!dir.split(path.sep).includes(".git"), dir);
  }
  assert.deepEqual(events, [
    ["prepare", { repo, base: "abc", storyFiles: [FIRST, SECOND], dir: own }],
    ["bootstrap", own], ["compare", own],
    ["prepare", { repo, base: "abc", storyFiles: [], dir: main }],
    ["bootstrap", main], ["clean-main", main], ["remove", repo, main], ["remove", repo, own],
  ]);

  events.length = 0;
  await assert.rejects(frozenGate({ repo, base: "abc", out, changeLog }, { ...dependencies, compare: async () => { throw new Error("render crashed"); } }), /render crashed/);
  assert.deepEqual(events.at(-1), ["remove", repo, events[0][1].dir], "a failed render still removes the base worktree");

  events.length = 0;
  const failedBootstrap = await frozenGate({ repo, base: "abc", out, changeLog }, { ...dependencies,
    bootstrap: () => ({ status: "NEEDS_AGENT", reason: "pnpm install failed" }) });
  assert.deepEqual(failedBootstrap, { exitCode: GateExit.Error, line: "FROZEN ERROR the base worktree's bootstrap did not finish (NEEDS_AGENT): pnpm install failed" });
  assert.deepEqual(events.map(([name]) => name), ["prepare", "remove"]);

  events.length = 0;
  await frozenGate({ repo, base: "abc", baseDir: "/prepared", out, changeLog }, {
    ...dependencies, compare: async (args) => { events.push(["compare", args.baseDir]); return summary; },
  });
  assert.deepEqual(events, [["compare", "/prepared"]], "--base-dir overrides: nothing is prepared or removed");
});

test("the gate errors with exit 2 when the run has no verdict", async () => {
  const moved = await frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out: "/out", changeLog: "/log" }, {
    record: () => null, select: () => [FIRST], launch: () => "launcher",
    compare: async () => ({ ok: false, blocking: [], lines: ["SOURCE-MOVED: HEAD\nchanged during the run"] }),
  });
  assert.deepEqual(moved, { exitCode: GateExit.Error, line: "FROZEN ERROR SOURCE-MOVED: HEAD changed during the run" });
});

test("the gate CLI prints exactly one line: PASS for a diff no frozen story renders, ERROR with exit 2 on bad usage", (t) => {
  const home = makeHome("vibe-frozen-gate-cli-");
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  git(home.root, ["init", "--quiet", "--initial-branch=main", checkout], home.home);
  for (const [file, text] of Object.entries(BASE_FILES)) {
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), text);
  }
  git(checkout, ["add", "-A"], home.home);
  git(checkout, ["commit", "--quiet", "-m", "base"], home.home);
  const base = git(checkout, ["rev-parse", "HEAD"], home.home);
  writeFileSync(path.join(checkout, "notes.md"), "unrelated\n");
  const env = { ...process.env, HOME: fixture.home };
  const pass = spawnSync(process.execPath, [GATE, "--repo", checkout, "--base", base], { encoding: "utf8", env });
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.equal(pass.stdout, `FROZEN PASS 0 files 0 stories inputs ${frozenInputs(checkout, base, [])}\n`);
  const unboundEnv = { ...process.env, HOME: home.home, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
  const unbound = spawnSync(process.execPath, [GATE, "--repo", checkout, "--base", base], { encoding: "utf8", env: unboundEnv });
  assert.equal(unbound.status, 2, unbound.stdout + unbound.stderr);
  assert.match(unbound.stdout, /^FROZEN ERROR [^\n]*no session record[^\n]*new --recover[^\n]*--lead-provider[^\n]*\n$/);
  const usage = spawnSync(process.execPath, [GATE, "--base", base], { encoding: "utf8", env });
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout.split("\n").length, 2);
  assert.match(usage.stdout, /^FROZEN ERROR Usage: frozen-render-gate\.mjs/);
  const workers = spawnSync(process.execPath, [GATE, "--repo", checkout, "--base", base, "--workers", "0"], { encoding: "utf8", env });
  assert.equal(workers.status, 2);
  assert.equal(workers.stdout, "FROZEN ERROR --workers must be a whole number of at least 1\n");
  assert.equal(runDiffRules({ worktree: checkout, base, isFrozenStory }).blocking.some((entry) => entry.rule === "frozen-render"), false);
});

test("the change-log line the gate appends clears handoff's frozen-render rule for the selected story file (ISS-14395)", async (t) => {
  const selected = run(t, { base: BASE_FILES, head: { [COMPONENT]: "export const First = 2;\n" } });
  const finding = () => runDiffRules({ worktree: selected.checkout, base: selected.baseSha, isFrozenStory }).blocking.find((entry) => entry.rule === "frozen-render");
  assert.ok(finding(), "the component change selects the first story file");
  const ids = ["Default", "Open"].map((name) => storyId("Composites v1.0/First", name));
  const plays = { [BASE]: {}, [HEAD]: {} };
  for (const id of ids) {
    plays[BASE][id] = passes(shot(GREY));
    plays[HEAD][id] = passes(shot(GREY));
  }
  const { out } = sandbox(t);
  const changeLog = path.join(git(selected.checkout, ["rev-parse", "--absolute-git-dir"], fixture.home), "vibe-changes.md");
  const result = await frozenGate({ repo: selected.checkout, base: selected.baseSha, baseDir: "/prepared-base", out, changeLog }, {
    launch: () => "launcher",
    compare: (args) => frozenStoryFiles({ ...args, baseUrl: BASE, headUrl: HEAD, browser: fakeBrowser(plays) }),
  });
  assert.equal(result.exitCode, GateExit.Pass, result.line);
  assert.equal(result.line, `FROZEN PASS 1 files 2 stories inputs ${frozenInputs(selected.checkout, selected.baseSha, [FIRST])}`);
  assert.equal(finding(), undefined, "the appended line is the one the rule accepts");
});

test("AC-9 AC-10: a heavy-host pass for the caller's exact tree reaches the caller's frozen-render rule; another tree or digest is refused", async (t) => {
  const selected = run(t, { base: BASE_FILES, head: { [COMPONENT]: "export const First = 2;\n" } });
  const finding = () => runDiffRules({ worktree: selected.checkout, base: selected.baseSha, isFrozenStory }).blocking.find((entry) => entry.rule === "frozen-render");
  const plays = { [BASE]: {}, [HEAD]: {} };
  for (const id of ["Default", "Open"].map((name) => storyId("Composites v1.0/First", name))) {
    plays[BASE][id] = passes(shot(GREY));
    plays[HEAD][id] = passes(shot(GREY));
  }
  // The heavy host renders the same tree into its own change log; the caller's change log is untouched by that run.
  const { out } = sandbox(t);
  const heavyLog = path.join(out, "heavy-changes.md");
  const heavy = await frozenGate({ repo: selected.checkout, base: selected.baseSha, baseDir: "/prepared-base", out, changeLog: heavyLog,
    emitRemoteResult: true, host: "heavy-1" }, {
    launch: () => "launcher", compare: (args) => frozenStoryFiles({ ...args, baseUrl: BASE, headUrl: HEAD, browser: fakeBrowser(plays) }),
  });
  assert.equal(heavy.exitCode, GateExit.Pass, heavy.line);
  const remote = heavy.remoteResult;
  const tree = git(selected.checkout, ["rev-parse", "HEAD^{tree}"], fixture.home);
  assert.equal(remote.treeSha, tree);
  assert.equal(remote.host, "heavy-1");
  const callerLog = path.join(git(selected.checkout, ["rev-parse", "--absolute-git-dir"], fixture.home), "vibe-changes.md");
  assert.ok(finding(), "the caller's rule still asks for the render");

  const refused = [
    ["another tree", { ...remote, treeSha: "0".repeat(40) }, /another tree/],
    ["a changed results file", { ...remote, results: `${remote.results} ` }, /digest/],
    ["no pass", { ...remote, line: "FROZEN BLOCK 1 stories: results.json" }, /no FROZEN PASS/],
  ];
  for (const [name, result, reason] of refused) {
    const verdict = acceptRemoteResult({ repo: selected.checkout, changeLog: callerLog, result });
    assert.equal(verdict.exitCode, GateExit.Error, name);
    assert.match(verdict.line, reason, name);
    assert.ok(finding(), `${name}: nothing reaches the caller's rule`);
  }
  const accepted = acceptRemoteResult({ repo: selected.checkout, changeLog: callerLog, result: remote });
  assert.deepEqual(accepted, { exitCode: GateExit.Pass, line: heavy.line });
  assert.equal(finding(), undefined, "the copied pass line clears the caller's rule");
  assert.match(readFileSync(callerLog, "utf8"),
    new RegExp(`Frozen render remote: host heavy-1 tree ${tree} results sha256 ${remote.resultsSha256}\\n$`));
});

test("AC-11 AC-12: with no session record and no conversation the gate selects with the carried --lead-provider binding; without it the refusal names the route", (t) => {
  const home = makeHome("vibe-frozen-gate-lead-");
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  git(home.root, ["init", "--quiet", "--initial-branch=main", checkout], home.home);
  for (const [file, text] of Object.entries(BASE_FILES)) {
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), text);
  }
  git(checkout, ["add", "-A"], home.home);
  git(checkout, ["commit", "--quiet", "-m", "base"], home.home);
  const base = git(checkout, ["rev-parse", "HEAD"], home.home);
  const lead = JSON.stringify(sessionBinding());
  // A heavy host: another HOME, no conversation, and no session record in the checkout.
  const heavyEnv = { ...process.env, HOME: home.home, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
  const identity = { sessionId: "iss-1", head: base, tree: git(checkout, ["rev-parse", "HEAD^{tree}"], home.home) };
  const remote = { identity, base, storyFiles: [] };
  const carried = spawnSync(process.execPath, [GATE, "--repo", checkout, "--lead-provider", lead,
    "--remote-selection", JSON.stringify(remote), "--emit-remote-result"], { encoding: "utf8", env: heavyEnv });
  assert.equal(carried.status, 0, carried.stdout + carried.stderr);
  const [line, report] = carried.stdout.trim().split("\n");
  assert.equal(line, `FROZEN PASS 0 files 0 stories inputs ${frozenInputs(checkout, base, [])}`);
  assert.equal(JSON.parse(report.slice("FROZEN-REMOTE-RESULT ".length)).treeSha, identity.tree);
  const bare = spawnSync(process.execPath, [GATE, "--repo", checkout, "--base", base], { encoding: "utf8", env: heavyEnv });
  assert.equal(bare.status, 2, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /^FROZEN ERROR no vibe provider layout is bound; .*--lead-provider/);
  const bad = spawnSync(process.execPath, [GATE, "--repo", checkout, "--base", base, "--lead-provider", "not json"], { encoding: "utf8", env: heavyEnv });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /^FROZEN ERROR --lead-provider takes the JSON/);
});

test("AC-9: the detached render uses the lead selection without reading its story-move record", async (t) => {
  const selected = run(t, { base: BASE_FILES, head: { [COMPONENT]: "export const First = 2;\n" } });
  const { out } = sandbox(t);
  const selection = [];
  const result = await frozenGate({ repo: selected.checkout, base: selected.baseSha, out, remoteSelection: selection }, {
    select: () => [FIRST], record: () => assert.fail("proof host must not read the session record"),
    launch: () => assert.fail("the authorized move left no stories to render"),
  });
  assert.match(result.line, /^FROZEN PASS 0 files 0 stories/);
  const refused = await frozenGate({ repo: selected.checkout, base: selected.baseSha, out, remoteSelection: [SECOND] }, {
    select: () => [FIRST], record: () => assert.fail("proof host must not read the session record"),
  });
  assert.match(refused.line, /^FROZEN ERROR the lead's selection does not match/);
});

test("a story selected only through a session local fix is left out, as the inventory leaves it out of the frozen-render rule (ISS-14395)", async (t) => {
  const selected = run(t, { base: BASE_FILES, head: { [COMPONENT]: "export const First = 2;\n" } });
  assert.deepEqual(selectFrozenStoryFiles(selected.checkout, selected.baseSha), [FIRST]);
  const gitDir = git(selected.checkout, ["rev-parse", "--absolute-git-dir"], fixture.home);
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ localFixes: [{ ticket: "ISS-9", paths: [COMPONENT] }] }));
  const { out } = sandbox(t);
  const result = await frozenGate({ repo: selected.checkout, base: selected.baseSha, out, changeLog: path.join(out, "changes.md") }, {
    compare: async () => { throw new Error("a local fix selects nothing to render"); }, launch: () => "launcher",
  });
  assert.deepEqual(result, { exitCode: GateExit.Pass, line: `FROZEN PASS 0 files 0 stories inputs ${frozenInputs(selected.checkout, selected.baseSha, [])}` });
  assert.equal(runDiffRules({ worktree: selected.checkout, base: selected.baseSha, isFrozenStory, exclude: new Set([COMPONENT]) })
    .blocking.some((entry) => entry.rule === "frozen-render"), false, "the diff rules with the same exclusion agree");
});

test("with no provider layout bound the gate refuses with exit 2 instead of passing an empty selection", async () => {
  const result = await frozenGate({ repo: "/repo", base: "abc", out: "/out", changeLog: "/log" }, {
    layout: () => ({ problem: "no session record", fix: "Register the worktree." }),
    record: () => null, select: () => { throw new Error("selection must not run"); },
  });
  assert.equal(result.exitCode, GateExit.Error);
  assert.match(result.line, /^FROZEN ERROR no vibe provider layout is bound; selection cannot be computed; no session record/);
});

test("standalone frozen rendering reads the slots of the current chat's bound program", t => {
  const root = mkdtempSync(path.join(tmpdir(), "frozen-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "fleet"), program = path.join(home, "programs", "p");
  mkdirSync(program, { recursive: true });
  const env = { HOME: root, CODEX_THREAD_ID: "frozen-chat" };
  bindChat("frozen-chat", home, "p", env);
  writeFileSync(path.join(home, "config.env"), "HEAVY_SLOTS=2\n");
  assert.equal(frozenHeavySlots(env), "2");
});

test("AC-9 AC-12: a host whose fleet config bars heavy work refuses frozen rendering and names the remote frozen route", t => {
  const home = mkdtempSync(path.join(tmpdir(), "frozen-barred-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=1\n");
  assert.throws(() => frozenHeavySlots({ HOME: home, FLEET_HOME: home, LOCAL_HEAVY_BARRED: "0" }),
    /bars heavy work on this host.*remote slot frozen .*--shipped-plugin-script handoff\/scripts\/frozen-render-gate\.mjs.*--emit-remote-result.*--remote-result <file>/);
});

test("AC-1: frozen rendering in a writer's chat is barred by the program whose board registers the rendered worktree", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "frozen-writer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "fleet"), program = path.join(home, "programs", "p"), repo = path.join(root, "repo"), base = path.join(root, "base");
  mkdirSync(program, { recursive: true });
  for (const dir of [repo, base]) spawnSync("git", ["init", "-q", dir]);
  bindChat("orchestrator-chat", home, "p", { HOME: root });
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=1\n");
  const board = path.join(program, "board.json");
  const env = { HOME: root, CODEX_THREAD_ID: "writer-chat" };
  writeFileSync(board, JSON.stringify({ writers: { w: { worktree: repo } } }));
  await assert.rejects(rebuildStatics([base, repo], { env, run: () => assert.fail("started a build") }), /bars heavy work on this host/);
  await assert.rejects(rebuildStatics([base], { env, worktree: repo, run: () => assert.fail("started a build") }), /bars heavy work on this host/);
  writeFileSync(board, JSON.stringify({ writers: {} }));
  await assert.rejects(rebuildStatics([base, repo], { env, run: () => ({ status: 1, stdout: "", stderr: "ran" }) }), /Storybook static build failed/);
});

test("ISS-14682 AC1: the gate records an authorized frozen story move with its ticket and criterion and does not select it", async (t) => {
  const { out } = sandbox(t);
  const changeLog = path.join(out, "changes.md");
  mkdirSync(out, { recursive: true });
  const ids = [storyId("Composites v1.0/First", "Default"), storyId("Composites v1.0/First", "Open")];
  const move = { path: FIRST, to: "apps/storybook/stories/current-first.stories.tsx", kind: "moved", ticket: "ISS-123", criterion: "AC-1",
    version: 2, storyIds: ids, disclosures: [] };
  const line = `Frozen story move: ${FIRST} -> apps/storybook/stories/current-first.stories.tsx: ISS-123 AC-1: 2 stories (${ids.join(", ")})`;
  const summary = await summaryFor(t, { [BASE]: { "first--default": passes(shot(GREY)) }, [HEAD]: { "first--default": passes(shot(GREY)) } });
  const compared = [];
  const gate = (selected) => frozenGate({ repo: "/repo", base: "abc", baseDir: "/base", out, changeLog }, {
    record: () => ({ frozenStoryMoves: [{ path: FIRST, ticket: "ISS-123", cites: "AC-1" }] }),
    moves: (repo, base, record) => { assert.deepEqual([repo, base, record.frozenStoryMoves[0].path], ["/repo", "abc", FIRST]); return { moves: [move], problems: [] }; },
    select: () => selected, launch: () => "launcher", inputsOf: () => "digest",
    compare: async (args) => { compared.push(args.storyFiles); return summary; },
  });
  assert.deepEqual(await gate([FIRST]), { exitCode: GateExit.Pass, line: "FROZEN PASS 0 files 0 stories inputs digest" });
  assert.deepEqual(compared, []);
  assert.equal(readFileSync(changeLog, "utf8"), `${line}\n`);
  await gate([FIRST, SECOND]);
  assert.deepEqual(compared, [[SECOND]]);
  // The move is recorded once however often the gate runs.
  assert.equal(readFileSync(changeLog, "utf8").split("\n").filter((entry) => entry === line).length, 1);
});

test("frozen comparisons pin the merge base by default even when verified main has moved", (t) => {
  const { checkout, baseSha } = run(t, { base: BASE_FILES, commit: true, head: { [COMPONENT]: "export const First = 2;\n" } });
  const command = (...args) => git(checkout, args, fixture.home).trim();
  const candidate = command("rev-parse", "HEAD");
  command("checkout", "--detach", baseSha);
  command("commit", "--allow-empty", "-m", "main moved");
  const main = command("rev-parse", "HEAD");
  command("checkout", "--detach", candidate);
  const read = () => ({ ok: true, fetched: true, originMain: main });
  assert.equal(frozenComparisonBase(checkout, undefined, read), baseSha);
  assert.equal(frozenComparisonBase(checkout, main, read), main);
});

test("only retirement on the comparison base skips the frozen check", async t => {
  const { checkout, baseSha } = run(t, { base: BASE_FILES, commit: true, head: {
    [COMPONENT]: "export const First = 2;\n",
    ".vibe/frozen-render.json": '{"retired":true}\n',
  } });
  const options = { repo: checkout, base: baseSha };
  const branch = await frozenGate(options, { layout: () => ({ problem: "fixture layout required" }) });
  assert.equal(branch.exitCode, GateExit.Error);
  const frozen = result => result.blocking.some(({ rule }) => rule === "frozen-render");
  assert.ok(frozen(runDiffRules({ worktree: checkout, base: baseSha, isFrozenStory })));

  const retiredBase = git(checkout, ["rev-parse", "HEAD"], fixture.home);
  writeFileSync(path.join(checkout, COMPONENT), "export const First = 3;\n");
  const result = await frozenGate({ ...options, base: retiredBase }, {
    layout: () => assert.fail("does not need a rendering layout"),
    prepare: () => assert.fail("does not need a base checkout"),
  });
  assert.equal(result.exitCode, GateExit.Pass);
  assert.match(result.line, /FROZEN RETIRED/);
  assert.equal(frozen(runDiffRules({ worktree: checkout, base: retiredBase, isFrozenStory })), false);
});
