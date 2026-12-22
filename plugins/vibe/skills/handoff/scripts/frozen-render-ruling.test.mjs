import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { frozenInputs, frozenStoryIds } from "./frozen-render.mjs";
import { bindProviderInProcess, git, runNode } from "../../vibe/scripts/test-fixtures.mjs";
import { HERE, INVENTORY, SESSIONS, setup } from "./handoff-inventory-test-support.mjs";
import { fixtureGateOverride } from "../../../lib/handoff/scripts/gate-override-test-fixture.mjs";

test("ISS-14387 frozen render can be left not run on a scoped, ruled follow-up to an open PR", (t) => {
  const component = "packages/design-system/components/cell.tsx";
  const story = "apps/storybook/stories/cell.stories.tsx";
  const { root, worktree, home } = setup(t, "ruled-frozen", {
    [component]: "export const Cell = () => 'old';\n",
    [story]: `import { Cell } from "../../../${component}";
export default { title: "Composites/Cell", tags: ["v1.0"], component: Cell };
export const Default = {};
`,
  });
  const command = (...args) => git(worktree, args, home).trim();
  const write = (file, value) => writeFileSync(path.join(worktree, file), value);
  write("README.md", "Original published change.\n");
  command("commit", "-qam", "initial PR");
  const published = command("rev-parse", "HEAD");
  const branch = command("branch", "--show-current");
  const sessionPath = path.join(command("rev-parse", "--absolute-git-dir"), "vibe-session.json");
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  writeFileSync(sessionPath, JSON.stringify({ ...session, pullRequest: { repo: "closedloop-ai/symphony-alpha", number: 17, head: published } }));
  write(component, "export const Cell = () => 'new';\n");
  command("commit", "-qam", "follow-up");
  const commit = command("rev-parse", "HEAD");
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const reply = (state) => {
    const fixture = JSON.stringify({ number: 17, state, headRefName: branch, headRefOid: commit, baseRefName: "main", isCrossRepository: false });
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2 $3" in
  "pr view 17") printf '%s\n' '${fixture}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  };
  reply("OPEN");
  const evidenceFile = (name, content) => {
    const file = path.join(root, name);
    writeFileSync(file, content);
    return file;
  };
  const reason = "Run targeted tests on the follow-up";
  const body = evidenceFile("body.md", "## Summary\nAdjust the cell.\n\n## Test plan\n- Component tests passed.\n");
  const ruling = evidenceFile("rulings.md", "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n\nFrozen render: not run.\n");
  const prs = evidenceFile("prs.json", "[]");
  const row = { status: "not-run", commit, ruling: "R-TARGETED-TESTS", reason, storyFiles: [story] };
  const inventory = (frozenRender) => {
    const runs = evidenceFile("runs.json", JSON.stringify({ frozenRender, targetedTestsRuling: { id: row.ruling, source: "rulings" } }));
    return runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--body", body,
      "--runs", runs, "--commit", commit, "--prs-json", prs, "--rulings", ruling], home,
    { PATH: `${bin}${path.delimiter}${process.env.PATH}` }).json.diffRules;
  };

  const scoped = inventory(row);
  assert.ok(!scoped.blocking.some(({ rule }) => rule === "frozen-render"), JSON.stringify(scoped));
  assert.deepEqual(scoped.frozenRenderDisposition, {
    status: "not-run", commit, ruling: row.ruling, storyFiles: [story],
    disclosure: `Frozen render: not run under ${row.ruling} (${reason}).`,
  });
  const stale = inventory({ ...row, commit: published });
  assert.ok(stale.blocking.some(({ rule }) => rule === "frozen-render"));
  assert.match(stale.frozenRenderDisposition.problem, /clean published commit/);
  const wrongScope = inventory({ ...row, storyFiles: [component] });
  assert.match(wrongScope.frozenRenderDisposition.problem, /exact affected story files/);
  writeFileSync(ruling, "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n");
  const silentRuling = inventory(row);
  assert.match(silentRuling.frozenRenderDisposition.problem, /does not explicitly state/);
  writeFileSync(ruling, "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n\nFrozen render: not run.\n");
  reply("CLOSED");
  const closed = inventory(row);
  assert.ok(closed.blocking.some(({ rule }) => rule === "frozen-render"));
  assert.match(closed.frozenRenderDisposition.problem, /open PR/);
});

bindProviderInProcess(after);

test("ISS-13900 handoff records a first intended frozen pixel change against its ticket and evidence", (t) => {
  const component = "packages/design-system/components/cell.tsx";
  const story = "apps/storybook/stories/cell.stories.tsx";
  const { root, worktree, home } = setup(t, "intended-frozen", {
    [component]: "export const Cell = () => 'old';\n",
    [story]: 'import { Cell } from "../../../' + component + '";\n'
      + 'export default { title: "Composites/Cell", tags: ["v1.0"], component: Cell };\nexport const Default = {};\n',
  });
  const command = (...args) => git(worktree, args, home).trim();
  const base = command("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, component), "export const Cell = () => 'Status';\n");
  command("commit", "-qam", "required component change");
  const commit = command("rev-parse", "HEAD");
  const ticket = "ISS-123";
  assert.equal(runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket], home).status, 0);
  const ticketFiles = runNode(path.resolve(HERE, "../../vibe/scripts/session-plan.mjs"), ["paths", "--worktree", worktree], home).json;
  mkdirSync(ticketFiles.root, { recursive: true });
  const content = "## Acceptance criteria\n\n- [ ] Show the Status label.\n";
  writeFileSync(ticketFiles.liveTicket, content);
  writeFileSync(ticketFiles.liveTicketDocument, JSON.stringify({ slug: ticket, latestVersion: 2, version: { version: 2, content } }));
  const [id] = frozenStoryIds(worktree, base, [story]);
  const crop = path.join(root, "crop.png");
  writeFileSync(crop, "original diff bytes");
  const results = path.join(root, "results.json");
  const result = { ok: false, base, head: commit, storyFiles: 1, inputs: frozenInputs(worktree, base, [story]),
    blocking: [{ storyId: id, reason: "the render changed", crop }] };
  writeFileSync(results, JSON.stringify(result));
  const row = { status: "accepted-change", base, commit, ticket, ticketVersion: 2, criterion: "AC-1", reason: "The diff shows the required Status label.",
    results: evidenceFingerprint(results), stories: [{ id, diff: evidenceFingerprint(crop) }] };
  const prs = path.join(root, "prs.json");
  writeFileSync(prs, "[]");
  const runs = path.join(root, "runs.json");
  const inventory = (frozenRender) => {
    writeFileSync(runs, JSON.stringify({ frozenRender }));
    return runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--runs", runs, "--commit", commit, "--prs-json", prs], home);
  };

  const accepted = inventory(row).json.diffRules;
  assert.ok(!accepted.blocking.some(({ rule }) => rule === "frozen-render"), JSON.stringify(accepted));
  const { verdict, criterion, storyFiles, stories } = accepted.frozenRenderDisposition;
  assert.deepEqual({ verdict, criterion, storyFiles, stories }, { verdict: "FROZEN BLOCK", criterion: "AC-1", storyFiles: [story], stories: row.stories });
  for (const [candidate, reason] of [
    [{ ...row, criterion: "AC-2" }, /criterion and version/],
    [{ ...row, ticketVersion: 1 }, /criterion and version/],
    [{ ...row, commit: base }, /current comparison/],
    [{ ...row, stories: [] }, /every changed story/],
  ]) {
    const rejected = inventory(candidate);
    assert.match(rejected.stderr, /VIBE_POLICY_ADVISORY/);
    assert.match(rejected.json.diffRules.frozenRenderDisposition.problem, reason);
    assert.ok(rejected.json.diffRules.blocking.some(({ rule }) => rule === "frozen-render"));
  }
  writeFileSync(crop, "different diff bytes");
  assert.match(inventory(row).json.diffRules.frozenRenderDisposition.problem, /diff changed/);
  for (const file of [crop, results, ticketFiles.liveTicketDocument]) {
    rmSync(file);
    const { problem } = inventory(row).json.diffRules.frozenRenderDisposition;
    assert.ok(problem.includes(path.basename(file)), problem);
    assert.ok(!problem.includes(path.dirname(file)), "the problem names no local folder");
  }
});

test("a base-flake ruling applies only to named stories at this head with no increased failure rate", (t) => {
  const component = "packages/design-system/components/controls.tsx";
  const storyFile = "apps/storybook/stories/controls.stories.tsx";
  const { root, home, worktree } = setup(t, "ruled-base-flakes", {
    [component]: "export const Controls = () => 'old';\n",
    [storyFile]: `import { Controls } from "../../../${component}";
export default { title: "Composites/Controls", tags: ["v1.0"], component: Controls };
export const Menu = {};
export const Dialog = {};
`,
  }, { repoName: "paper-kite", remoteUrl: "https://github.com/paper-kite/studio.git" });
  const command = (...args) => git(worktree, args, home).trim();
  const base = command("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, component), "export const Controls = () => 'new';\n");
  command("commit", "-qam", "Update the controls");
  const commit = command("rev-parse", "HEAD");
  const ticket = "ISS-81";
  const [dialog, menu] = frozenStoryIds(worktree, base, [storyFile]).sort();
  assert.equal(runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket], home).status, 0);
  const prefix = `Approve ${ticket} frozen base flake ${commit}:`;
  const { quote, transcript } = fixtureGateOverride(t, worktree, "frozen base flake", `${dialog} ${menu}`, { home, ticket, prefix });
  const dialogOnly = `${prefix} ${dialog}`;
  writeFileSync(transcript, readFileSync(transcript, "utf8") + JSON.stringify({
    type: "event_msg", timestamp: new Date(Date.now() + 1000).toISOString(), payload: { type: "user_message", message: dialogOnly },
  }) + "\n");
  const baseFailure = { verdict: "FAIL", reason: "storyThrewException fired", failure: { type: "Error", message: "Expected the control to be visible" }, pixels: "blue" };
  const headFailure = { ...baseFailure, pixels: "grey" };
  const pass = { verdict: "PASS", reason: "storyFinished fired", pixels: "white" };
  const story = (storyId, baseFailures, headFailures, cached = true) => ({
    storyId, outcome: "blocking", flakyPlayRenderLimit: 10,
    renders: Object.fromEntries([
      ["base", { ...pass, cached }], ["head", headFailure],
      ...Array.from({ length: 10 }, (_, n) => [`base-confirm-${n}`, n < baseFailures ? baseFailure : pass]),
      ...Array.from({ length: 9 }, (_, n) => [`head-confirm-${n}`, n < headFailures - 1 ? headFailure : pass]),
    ]),
  });
  const results = path.join(root, "results.json");
  const entries = [story(dialog, 10, 7), story(menu, 9, 9)];
  const runs = path.join(root, "runs.json");
  const compare = ({ stories = [{ id: dialog }, { id: menu }], ruling = quote, head = commit, details = entries,
    blocking = details.map(({ storyId }) => ({ storyId })) } = {}) => {
    writeFileSync(results, JSON.stringify({ ok: false, base, head, storyFiles: 1, inputs: frozenInputs(worktree, base, [storyFile]),
      blocking, details }));
    writeFileSync(runs, JSON.stringify({ frozenRender: { status: "accepted-base-flake", ticket, base, commit, stories, ruling,
      results: evidenceFingerprint(results) } }));
    return runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--runs", runs, "--commit", commit], home).json.diffRules;
  };
  const accepted = compare();
  assert.equal(accepted.blocking.some(({ rule }) => rule === "frozen-render"), false);
  assert.deepEqual(accepted.frozenRenderDisposition.stories.map(({ baseFailures, headFailures }) => [baseFailures, headFailures]), [[10, 7], [9, 9]]);
  const partial = compare({ stories: [{ id: dialog }], ruling: dialogOnly });
  assert.deepEqual(partial.blocking.find(({ rule }) => rule === "frozen-render")?.remainingStories, [menu]);
  const incomplete = compare({ stories: [{ id: dialog }], ruling: dialogOnly, blocking: [{ storyId: dialog }] });
  assert.match(incomplete.frozenRenderDisposition.problem, /blocking summary matches all selected story details/);
  const fresh = compare({ details: [entries[0], story(menu, 9, 9, false)] });
  assert.match(fresh.frozenRenderDisposition.problem, /fails more often/);
  const freshAccepted = compare({ details: [entries[0], story(menu, 10, 9, false)] });
  const freshMenu = freshAccepted.frozenRenderDisposition.stories.find(({ id }) => id === menu);
  assert.deepEqual([freshMenu.baseRepetitions, freshMenu.headRepetitions], [11, 10]);
  const withControls = (entry, pairs) => ({ ...entry, parallelConfirmation: {
    accepted: false, controls: pairs.map(([base, head]) => ({ comparison: { renders: { base, head } } })),
  } });
  const confirmed = compare({ details: [entries[0], withControls(entries[1], [[baseFailure, headFailure], [pass, pass]])] });
  const confirmedMenu = confirmed.frozenRenderDisposition.stories.find(({ id }) => id === menu);
  assert.deepEqual([confirmedMenu.baseFailures, confirmedMenu.headFailures, confirmedMenu.baseRepetitions, confirmedMenu.headRepetitions], [10, 10, 12, 12]);
  const novelFailure = { ...headFailure, failure: { ...headFailure.failure, message: "The window closed" } };
  for (const [candidate, message] of [
    [{ head: base }, /current comparison/],
    [{ ruling: dialogOnly }, /operator ruling naming these stories/],
    [{ details: [entries[0], story(menu, 9, 10)] }, /fails more often/],
    [{ details: [entries[0], withControls(story(menu, 5, 5), [[pass, headFailure], [pass, headFailure]])] }, /fails more often/],
    [{ details: [entries[0], withControls(entries[1], [[baseFailure, novelFailure]])] }, /matching base play failure/],
    [{ details: [entries[0], withControls(entries[1], [[pass, { ...pass, pixels: "blue" }]])] }, /pixel difference in a passing base\/head pair/],
  ]) {
    const refused = compare(candidate);
    assert.equal(refused.blocking.some(({ rule }) => rule === "frozen-render"), true);
    assert.match(refused.frozenRenderDisposition.problem, message);
  }
});
