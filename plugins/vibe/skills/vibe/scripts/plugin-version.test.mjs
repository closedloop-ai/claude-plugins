import { localMarketplaceProblem } from "./plugin-version.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { blockingProblem, checkVersions, conversationRuntime, loadedSkillForCheck, loadedSkillProblem, updateCommands, updatePlugins, versionsText } from "./plugin-version.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { shippedFiles } from "../../../shared/ship-plugins.mjs";

const { readSessionRecord, writeSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { LoadBasis, loadedSkillEvidence } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");

import { BUNDLED_ROOT, CLAUDE_CONTEXT_UNSET, CONVERSATION, PLUGIN_ROOT, SCRIPT, SYSTEM_PATH, UNREACHABLE, both, copiedVibe, fakeCli, loaded, mainFiles, marketplace, run, sandbox, startup } from "./plugin-version-test-support.mjs";
test("a same-conversation check preserves the release the skill loaded and detects an installed update", () => {
  const previous = { conversation: CONVERSATION, checkedAt: "then", loadedSkill: { ...loaded(CONVERSATION, "codex"), version: "1.0.85" }, harnesses: [{ harness: "codex", plugins: [{ name: "vibe", version: "1.0.85" }] }] };
  const current = { conversation: CONVERSATION, runtime: "codex", harnesses: [{ harness: "codex", plugins: [{ name: "vibe", version: "1.1.21" }] }] };
  current.loadedSkill = loadedSkillForCheck(previous, current, CONVERSATION, "codex", new Date("2026-10-30T00:00:00Z"));
  assert.equal(current.loadedSkill.version, "1.0.85");
  assert.match(loadedSkillProblem(current), /reload the current vibe\/fleet skill/);
  assert.match(blockingProblem(current), /loaded vibe 1\.0\.85/);
  const fresh = loadedSkillForCheck(null, current, "new-conversation", "codex", new Date("2026-10-30T00:00:00Z"));
  assert.equal(fresh, null, "a new actor needs a machine-observed Skill/UserPrompt load; installed version alone is not evidence");
  assert.equal(conversationRuntime({ CLAUDE_CODE_SESSION_ID: "claude-1" }), "claude");
  assert.equal(conversationRuntime({ CODEX_THREAD_ID: "codex-1" }), "codex");
});


test("every closedloop-ai plugin in both harnesses is compared with main, and the result is recorded for the conversation", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53", "closedloop-core": "1.5.3" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }, { name: "closedloop-core", version: "1.5.3" }, { name: "context7", version: "1", market: "other" }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }] });
  const { code, result } = await run(home, ["check", ...both(claude, codex, main.url)]);
  assert.equal(code, 0);
  assert.equal(result.status, "outdated");
  assert.deepEqual(result.outdated, [
    { harness: "claude", plugin: "vibe", installed: "1.0.52", latest: "1.0.53" },
    { harness: "codex", plugin: "vibe", installed: "1.0.52", latest: "1.0.53" },
  ]);
  assert.equal(result.versions, "vibe: you have 1.0.52, the latest is 1.0.53");
  assert.deepEqual(result.missingChanges, []);
  assert.match(result.updateQuestion, /Proceeding on an outdated plugin could give worse results/);
  assert.deepEqual(result.harnesses.map((entry) => [entry.harness, entry.installed, entry.plugins.map((plugin) => `${plugin.name}=${plugin.status}`)]), [
    ["claude", true, ["vibe=outdated", "closedloop-core=current"]],
    ["codex", true, ["vibe=outdated"]],
  ]);
  assert.equal(startup(home).status, "outdated");
  assert.ok(main.requests.includes("/plugins/vibe/.claude-plugin/plugin.json"));
  assert.ok(main.requests.includes("/plugins/vibe/.codex-plugin/plugin.json"));
  assert.ok(!claude.state().calls.some((call) => call.includes("update")), "a check never updates");
});

test("the update decision shows missed changelog capabilities before fixes, including a one-release gap", async (t) => {
  const { home, bin } = sandbox(t);
  const files = { ...mainFiles({ vibe: "1.1.62" }), "/CHANGELOG.md": `# Changelog
### vibe v1.1.63
#### Added
- An unreleased capability.
### vibe v1.1.62
#### Fixed
- Fix a reload race.
### another-plugin v1.1.62
#### Added
- An unrelated capability.
### vibe v1.1.61
#### Added
- OPS-17: Fleet cloud dispatch starts Claude workers. Further details stay in the release notes.
### vibe v1.1.60
#### Added
- An installed capability.
` };
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.1.60" }] });
  const codex = fakeCli(bin, "codex", { installed: [] });
  const check = () => checkVersions({ clis: { claude: claude.file, codex: codex.file }, home, latestBase: "https://fixture.invalid",
    fetchImpl: async (url) => {
      const body = files[new URL(url).pathname];
      return new Response(body, { status: body === undefined ? 404 : 200 });
    },
  });
  const result = await check();
  assert.deepEqual(result.missingChanges.map(({ version, summary }) => [version, summary]), [
    ["1.1.61", "OPS-17: Fleet cloud dispatch starts Claude workers."],
    ["1.1.62", "Fix a reload race."],
  ]);
  assert.match(result.updateQuestion, /Fleet cloud dispatch starts Claude workers\.\n- vibe 1\.1\.62 — Fix a reload race\.\nI recommend updating.*\nUpdate now/);
  fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.1.61" }] });
  const gap = await check();
  assert.deepEqual(gap.missingChanges.map(({ version }) => version), ["1.1.62"]);
  assert.doesNotMatch(gap.updateQuestion, /recommend|fleet cloud dispatch/i);
  delete files["/CHANGELOG.md"];
  const missing = await check();
  assert.equal(missing.status, "outdated");
  assert.deepEqual(missing.missingChanges, []);
  assert.match(missing.updateQuestion, /Proceeding on an outdated plugin could give worse results/);
});

test("a harness whose CLI is missing, or lists no closedloop-ai plugin, is reported as not installed and never touched", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.53" }] });
  const codexOnly = await run(home, ["check", "--codex", codex.file, "--latest-base", main.url]);
  assert.equal(codexOnly.result.status, "current");
  assert.deepEqual(codexOnly.result.harnesses[0], { harness: "claude", installed: false });

  const claude = fakeCli(bin, "claude", { installed: [{ name: "context7", version: "1", market: "other" }] });
  const unrelated = await run(home, ["check", ...both(claude, codex, main.url)]);
  assert.deepEqual(unrelated.result.harnesses[0], { harness: "claude", cli: claude.file, installed: false });

  // Found on PATH with no flag at all.
  const onPath = await run(home, ["check", "--latest-base", main.url], { PATH: [bin, SYSTEM_PATH].join(path.delimiter) });
  assert.deepEqual(onPath.result.harnesses.map((entry) => [entry.harness, entry.cli]), [["claude", claude.file], ["codex", codex.file]]);

  const none = await run(home, ["check", "--latest-base", main.url]);
  assert.equal(none.result.status, "unknown");
  assert.match(none.result.reason, /no closedloop-ai plugin is installed in Claude Code or Codex/);
});

test("an unreachable, failing, slow or garbled main is unknown and never fails the session", async (t) => {
  const { home, bin } = sandbox(t);
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }] });
  const notFound = await marketplace(t, { status: 404 });
  const garbled = await marketplace(t, { files: { "/.claude-plugin/marketplace.json": "<html>" } });
  const missingPlugin = await marketplace(t, { files: mainFiles({ "closedloop-core": "1.5.3" }) });
  const unversioned = await marketplace(t, { files: { ...mainFiles({ vibe: "1.0.53" }), "/plugins/vibe/.claude-plugin/plugin.json": JSON.stringify({ name: "vibe" }) } });
  const slow = await marketplace(t, { hang: true });
  for (const [url, reason] of [
    [UNREACHABLE, /could not be reached/],
    [notFound.url, /answered 404/],
    [garbled.url, /not JSON/],
    [missingPlugin.url, /vibe is not in the marketplace on main/],
    [unversioned.url, /cannot compare 1\.0\.52 with undefined/],
  ]) {
    const { code, result } = await run(home, ["check", "--claude", claude.file, "--latest-base", url]);
    assert.equal(code, 0);
    assert.equal(result.status, "unknown", url);
    assert.match(result.reason, reason);
    assert.deepEqual(result.outdated, []);
  }
  const started = await run(home, ["check", "--claude", claude.file, "--latest-base", slow.url, "--timeout-ms", "200"]);
  assert.equal(started.code, 0);
  assert.equal(started.result.status, "unknown");
  assert.match(started.result.reason, /could not be reached/);
});

test("a CLI that cannot list its plugins makes that harness unknown while the other is still checked", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [], fail: "plugin list" });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }] });
  const { code, result } = await run(home, ["check", ...both(claude, codex, main.url)]);
  assert.equal(code, 0);
  assert.equal(result.status, "outdated");
  assert.match(result.reason, /claude: claude plugin list failed: boom/);
});

test("update refuses until the person chose it, and proceed records that they accepted worse results", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }], main: { vibe: "1.0.53" } });
  const early = await run(home, ["choose", "--choice", "update"]);
  assert.equal(early.code, 1);
  assert.match(early.result.error, /nothing to choose: the recorded check is missing/);
  await run(home, ["check", "--claude", claude.file, "--latest-base", main.url]);
  const unchosen = await run(home, ["update", "--claude", claude.file]);
  assert.equal(unchosen.code, 1);
  assert.match(unchosen.result.error, /has not chosen to update/);
  const proceed = await run(home, ["choose", "--choice", "proceed"]);
  assert.equal(proceed.code, 0);
  assert.deepEqual({ ...startup(home).choice, at: undefined }, { choice: "proceed", by: "person", acceptedWorseResults: true, at: undefined });
  const afterProceed = await run(home, ["update", "--claude", claude.file]);
  assert.equal(afterProceed.code, 1);
  assert.deepEqual(claude.state().calls, ["plugin list --json"], "nothing but the check's listing ran");
  const bad = await run(home, ["choose", "--choice", "maybe"]);
  assert.equal(bad.code, 1);
});

test("checking again in the same conversation keeps the answer for the same versions; a new conversation or version asks again", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }] });
  await run(home, ["check", "--claude", claude.file, "--latest-base", main.url]);
  await run(home, ["choose", "--choice", "proceed"]);
  const again = await run(home, ["check", "--claude", claude.file, "--latest-base", main.url]);
  assert.equal(again.result.choice.choice, "proceed");
  assert.equal(startup(home).choice.choice, "proceed");
  const program = path.join(home, "program.json");
  await run(home, ["check", "--state", program, "--claude", claude.file, "--latest-base", main.url]);
  await run(home, ["choose", "--choice", "proceed", "--state", program]);
  const newChat = await run(home, ["check", "--state", program, "--claude", claude.file, "--latest-base", main.url], { CLAUDE_CODE_SESSION_ID: "conversation-2" });
  assert.equal(newChat.result.choice, undefined, "a new chat on the same program is asked again");
  const newer = await marketplace(t, { files: mainFiles({ vibe: "1.0.54" }) });
  const moved = await run(home, ["check", "--claude", claude.file, "--latest-base", newer.url]);
  assert.equal(moved.result.choice, undefined, "a newer release is asked about again");
});

test("a current check leaves nothing to choose or update", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.54" }] });
  assert.equal((await run(home, ["check", "--claude", claude.file, "--latest-base", main.url])).result.status, "current");
  assert.match((await run(home, ["choose", "--choice", "update"])).result.error, /the recorded check is current/);
});

test("a chosen update updates each outdated plugin in each installed harness, verifies it and names the restarts", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53", "closedloop-core": "1.5.3" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }, { name: "closedloop-core", version: "1.5.3" }], main: { vibe: "1.0.53", "closedloop-core": "1.5.3" } });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }, { name: "closedloop-core", version: "1.5.2" }], main: { vibe: "1.0.53", "closedloop-core": "1.5.3" } });
  await run(home, ["check", ...both(claude, codex, main.url)]);
  await run(home, ["choose", "--choice", "update"]);
  const { code, result } = await run(home, ["update", "--claude", claude.file, "--codex", codex.file]);
  assert.equal(code, 0);
  assert.equal(result.status, "updated");
  assert.deepEqual(result.restart, ["claude", "codex"]);
  assert.deepEqual(result.plugins.map((plugin) => `${plugin.harness} ${plugin.plugin} ${plugin.before}->${plugin.after} ${plugin.status}`), [
    "claude vibe 1.0.52->1.0.53 updated",
    "codex vibe 1.0.52->1.0.53 updated",
    "codex closedloop-core 1.5.2->1.5.3 updated",
  ]);
  assert.deepEqual(claude.state().calls.slice(1), [
    "plugin marketplace update closedloop-ai",
    "plugin update vibe@closedloop-ai --scope user",
    "plugin list --json",
  ]);
  assert.deepEqual(codex.state().calls.slice(1), [
    "exec --help",
    "plugin marketplace upgrade closedloop-ai",
    "plugin add vibe@closedloop-ai",
    "plugin add closedloop-core@closedloop-ai",
    "plugin list --json",
  ]);
  assert.equal(startup(home).update.status, "updated");
});

// vibe's hooks ship in vibe-core, and Codex installs no plugin dependency, so a vibe update there can leave
// vibe-core, and every hook, missing; the check names it and the chosen update installs it.
test("a harness with vibe but no vibe-core is outdated, and the chosen update installs vibe-core there", async (t) => {
  const { home, bin } = sandbox(t);
  const versions = { vibe: "1.1.71", "vibe-core": "1.0.0" };
  const main = await marketplace(t, { files: mainFiles(versions) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.1.71" }, { name: "vibe-core", version: "1.0.0" }], main: versions });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.1.71" }], main: versions });
  const check = await run(home, ["check", ...both(claude, codex, main.url)]);
  assert.equal(check.result.status, "outdated");
  assert.equal(check.result.versions, "vibe-core: not installed, the latest is 1.0.0");
  assert.deepEqual(check.result.outdated, [{ harness: "codex", plugin: "vibe-core", installed: null, latest: "1.0.0", missing: true }]);
  await run(home, ["choose", "--choice", "update"]);
  const { code, result } = await run(home, ["update", "--claude", claude.file, "--codex", codex.file]);
  assert.equal(code, 0);
  assert.equal(result.status, "updated");
  assert.deepEqual(result.plugins.map((plugin) => `${plugin.harness} ${plugin.plugin} ${plugin.before}->${plugin.after} ${plugin.status}`),
    ["codex vibe-core null->1.0.0 updated"]);
  assert.deepEqual(codex.state().calls.slice(1), ["exec --help", "plugin marketplace upgrade closedloop-ai", "plugin add vibe-core@closedloop-ai", "plugin list --json", "app-server --stdio"]);
  assert.equal(result.hookApproval, undefined, "every vibe-core hook is trusted, so nothing is said about approval");
  assert.deepEqual(claude.state().calls.slice(1), []);
});

// Operator ruling (2026-11-09): the setup check names a missing vibe-core in Codex, and asks the developer to
// approve its hooks only when Codex's hooks/list says one needs it.
const { APPROVE_HOOKS: APPROVE } = await import("./vibe-core-hooks.mjs");
const SPLIT = { vibe: "1.1.71", "vibe-core": "1.0.0", "closedloop-core": "1.6.2" };
const installedAt = (versions, names) => names.map((name) => ({ name, version: versions[name] }));

async function firstBlock(t, codexState, claudeState = { installed: installedAt(SPLIT, ["closedloop-core", "vibe", "vibe-core"]) }) {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles(SPLIT) });
  const claude = fakeCli(bin, "claude", claudeState);
  const codex = fakeCli(bin, "codex", codexState);
  const { result } = await run(home, ["check", ...both(claude, codex, main.url), "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.equal(result.print, true, JSON.stringify(result));
  return result.block.split("\n");
}

test("the first setup check in Codex names a missing vibe-core with its add command and the approval it will need", async (t) => {
  const block = await firstBlock(t, { installed: installedAt(SPLIT, ["closedloop-core", "vibe"]) });
  assert.deepEqual(block.slice(1, 4), [
    "- Claude Code: closedloop-core 1.6.2 (latest), vibe 1.1.71 (latest), vibe-core 1.0.0 (latest)",
    "- Codex: closedloop-core 1.6.2 (latest), vibe 1.1.71 (latest), vibe-core not installed",
    `- Codex: vibe-core is not installed in Codex, so vibe's guards cannot run there: run \`codex plugin add vibe-core@closedloop-ai\`, then ${APPROVE}`,
  ]);
});

test("the first setup check in Codex asks for approval only when a vibe-core hook is untrusted or modified", async (t) => {
  for (const hookTrust of ["untrusted", "modified"]) {
    const block = await firstBlock(t, { installed: installedAt(SPLIT, ["closedloop-core", "vibe", "vibe-core"]), hookTrust });
    assert.equal(block[3], `- Codex: vibe-core's hooks are not approved in Codex (vibe-core@closedloop-ai:hooks/hooks.json:pre_tool_use:0:0 is ${hookTrust}), so vibe's guards cannot run there: ${APPROVE}`);
  }
  for (const hookTrust of ["trusted", "managed"]) {
    const block = await firstBlock(t, { installed: installedAt(SPLIT, ["closedloop-core", "vibe", "vibe-core"]), hookTrust });
    assert.deepEqual(block.slice(1, 3), [
      "- Claude Code: closedloop-core 1.6.2 (latest), vibe 1.1.71 (latest), vibe-core 1.0.0 (latest)",
      "- Codex: closedloop-core 1.6.2 (latest), vibe 1.1.71 (latest), vibe-core 1.0.0 (latest)",
    ]);
    assert.ok(!block.some((line) => line.includes("/hooks")), hookTrust);
  }
  const unchecked = await firstBlock(t, { installed: installedAt(SPLIT, ["closedloop-core", "vibe", "vibe-core"]), noHooksList: true });
  assert.equal(unchecked[3], "- Codex: couldn't check whether vibe-core's hooks are approved in Codex (this Codex App Server has no hooks/list)");
});

test("Claude Code with vibe-core installed adds nothing to the setup check, and asks Codex nothing it lacks", async (t) => {
  const block = await firstBlock(t, { installed: [] });
  assert.deepEqual(block, ["Setup check", "- Claude Code: closedloop-core 1.6.2 (latest), vibe 1.1.71 (latest), vibe-core 1.0.0 (latest)",
    ...CLAUDE_CONTEXT_UNSET,
    "- ClosedLoop connection: connected", "- closedloop-graph connection: connected"]);
});

test("ISS-15823 after an update, report current hook trust even without an approval prompt", async (t) => {
  for (const [codexState, state, expected] of [
    [{}, "approved", undefined],
    [{ hookTrust: "modified" }, "needed", `vibe-core's hooks are not approved in Codex (vibe-core@closedloop-ai:hooks/hooks.json:pre_tool_use:0:0 is modified), so vibe's guards cannot run there: ${APPROVE}`],
    [{ noHooksListed: true }, "unchecked", "couldn't check whether vibe-core's hooks are approved in Codex (Codex listed no hooks for the installed vibe-core plugin)"],
    [{ noHooksList: true }, "unchecked", "couldn't check whether vibe-core's hooks are approved in Codex (this Codex App Server has no hooks/list)"],
  ]) {
    const { root, home, bin } = sandbox(t);
    const claude = fakeCli(bin, "claude", { installed: [] });
    const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.1.70" }, { name: "vibe-core", version: "1.0.0" }], main: SPLIT, ...codexState });
    const stateFile = path.join(root, "plugin-version.json");
    writeFileSync(stateFile, JSON.stringify({ choice: { choice: "update" }, harnesses: [{
      harness: "codex", cli: codex.file, plugins: [
        { id: "vibe@closedloop-ai", name: "vibe", version: "1.1.70", latest: SPLIT.vibe, status: "outdated" },
        { id: "vibe-core@closedloop-ai", name: "vibe-core", version: "1.0.0", status: "current" },
      ],
    }] }));
    const { code, result } = await run(home, ["update", "--state", stateFile, "--claude", claude.file, "--codex", codex.file]);
    assert.equal(code, 0);
    assert.equal(result.hookApproval, expected, JSON.stringify(codexState));
    assert.equal(result.hookApprovalState, state, JSON.stringify(codexState));
  }
});

test("update commands install a missing required plugin in its dependent's Claude scope and add it in Codex", () => {
  const missing = { name: "vibe-core", id: "vibe-core@closedloop-ai", missing: true, scope: "project" };
  assert.deepEqual(updateCommands("claude", "claude", [missing]),
    [["claude", "plugin", "marketplace", "update", "closedloop-ai"], ["claude", "plugin", "install", "vibe-core@closedloop-ai", "--scope", "project"]]);
  assert.deepEqual(updateCommands("codex", "codex", [{ ...missing, scope: undefined }]),
    [["codex", "plugin", "marketplace", "upgrade", "closedloop-ai"], ["codex", "plugin", "add", "vibe-core@closedloop-ai"]]);
});

test("an update only touches the harness that is outdated", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.53" }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], main: { vibe: "1.0.53" } });
  await run(home, ["check", ...both(claude, codex, main.url)]);
  await run(home, ["choose", "--choice", "update"]);
  const { result } = await run(home, ["update", "--claude", claude.file, "--codex", codex.file]);
  assert.deepEqual(result.restart, ["codex"]);
  assert.deepEqual(claude.state().calls, ["plugin list --json"]);
});

test("an update that fails or leaves a plugin behind is reported as failed with its reason", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53", "closedloop-core": "1.5.3" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }, { name: "closedloop-core", version: "1.5.2" }], main: { vibe: "1.0.53", "closedloop-core": "1.5.3" }, fail: "plugin update vibe" });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], main: { vibe: "1.0.53" }, stuck: true });
  await run(home, ["check", ...both(claude, codex, main.url)]);
  await run(home, ["choose", "--choice", "update"]);
  const { code, result } = await run(home, ["update", "--claude", claude.file, "--codex", codex.file]);
  assert.equal(code, 1);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.plugins.map((plugin) => [plugin.harness, plugin.plugin, plugin.status]), [
    ["claude", "vibe", "not-updated"],
    ["claude", "closedloop-core", "not-updated"],
    ["codex", "vibe", "not-updated"],
  ]);
  assert.match(result.plugins[0].reason, /plugin update vibe@closedloop-ai failed: boom/);
  assert.ok(!claude.state().calls.includes("plugin update closedloop-core@closedloop-ai --scope user"), "a harness stops at its first failed command");
  assert.match(result.plugins[2].reason, /still 1\.0\.52 after the update/);
  assert.deepEqual(result.restart, []);
});

test("a Codex local folder marketplace is pulled instead of upgraded", async (t) => {
  const { root, home, bin } = sandbox(t);
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const upstream = path.join(root, "upstream");
  const manifest = (dir) => path.join(dir, "plugins", "vibe", ".codex-plugin", "plugin.json");
  mkdirSync(path.dirname(manifest(upstream)), { recursive: true });
  writeFileSync(manifest(upstream), JSON.stringify({ version: "1.0.52" }));
  git(root, "init", "--quiet", "--initial-branch=main", upstream);
  git(upstream, "add", "-A");
  git(upstream, "commit", "--quiet", "-m", "old");
  const checkout = path.join(root, "My plugins", "claude-plugins");
  git(root, "clone", "--quiet", upstream, checkout);
  writeFileSync(manifest(upstream), JSON.stringify({ version: "1.0.53" }));
  git(upstream, "commit", "--quiet", "-am", "new");
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], root: checkout });
  await run(home, ["check", "--codex", codex.file, "--latest-base", main.url]);
  await run(home, ["choose", "--choice", "update"]);
  const { code, result } = await run(home, ["update", "--codex", codex.file]);
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(result.commands[0], `git -C '${checkout}' pull --ff-only`);
  assert.equal(JSON.parse(readFileSync(manifest(checkout), "utf8")).version, "1.0.53");
  assert.deepEqual(codex.state().calls.slice(1), ["exec --help", "plugin add vibe@closedloop-ai", "plugin list --json"]);
});

test("an explicit marketplace base works without a remote HEAD", (t) => {
  const { root } = sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "master");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base", "--allow-empty");
  git("config", "vibe.baseRef", "refs/heads/master");
  assert.equal(localMarketplaceProblem([{ marketplace: { type: "local", root } }]), null);
});

// PR #350 review: a local marketplace is often someone's own checkout on a feature branch.
test("a Codex local marketplace on another branch, or with uncommitted changes, is left alone and the update fails naming it", async (t) => {
  const { root, home, bin } = sandbox(t);
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const upstream = path.join(root, "upstream");
  const manifest = (dir) => path.join(dir, "plugins", "vibe", ".codex-plugin", "plugin.json");
  mkdirSync(path.dirname(manifest(upstream)), { recursive: true });
  writeFileSync(manifest(upstream), JSON.stringify({ version: "1.0.52" }));
  git(root, "init", "--quiet", "--initial-branch=main", upstream);
  git(upstream, "add", "-A");
  git(upstream, "commit", "--quiet", "-m", "old");
  const checkout = path.join(root, "claude-plugins");
  git(root, "clone", "--quiet", upstream, checkout);
  writeFileSync(manifest(upstream), JSON.stringify({ version: "1.0.53" }));
  git(upstream, "commit", "--quiet", "-am", "new");
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const update = async () => {
    const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], root: checkout });
    await run(home, ["check", "--codex", codex.file, "--latest-base", main.url]);
    await run(home, ["choose", "--choice", "update"]);
    return { codex, ...(await run(home, ["update", "--codex", codex.file])) };
  };
  git(checkout, "checkout", "--quiet", "-b", "feat/my-work");
  const onBranch = await update();
  assert.equal(onBranch.code, 1);
  assert.match(onBranch.result.plugins[0].reason, new RegExp(`${checkout.replaceAll("/", "\\/")} is on feat/my-work, not main; it was left alone`));
  assert.equal(git(checkout, "rev-parse", "--abbrev-ref", "HEAD"), "feat/my-work");
  assert.equal(JSON.parse(readFileSync(manifest(checkout), "utf8")).version, "1.0.52", "the feature branch was not moved");
  assert.deepEqual(onBranch.codex.state().calls.slice(1), ["exec --help", "plugin list --json"], "nothing was installed");
  git(checkout, "checkout", "--quiet", "main");
  writeFileSync(path.join(checkout, "notes.txt"), "mine\n");
  const dirty = await update();
  assert.equal(dirty.code, 1);
  assert.match(dirty.result.plugins[0].reason, /has uncommitted changes; it was left alone/);
  assert.equal(JSON.parse(readFileSync(manifest(checkout), "utf8")).version, "1.0.52");
});

test("a disabled plugin is not checked or updated", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53", code: "2.0.3" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.53" }, { name: "code", version: "2.0.1", enabled: false }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "code", version: "2.0.1", enabled: false }] });
  const { result } = await run(home, ["check", ...both(claude, codex, main.url)]);
  assert.equal(result.status, "current");
  assert.deepEqual(result.harnesses.map((entry) => [entry.harness, entry.installed, (entry.plugins ?? []).map((plugin) => plugin.name)]), [["claude", true, ["vibe"]], ["codex", false, []]]);
});

test("a fleet program's state file and a vibe session record hold the result, mirrored for the hooks", async (t) => {
  const { root, home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }] });
  const program = path.join(root, "program", "plugin-version.json");
  await run(home, ["check", "--state", program, "--claude", claude.file, "--latest-base", main.url]);
  await run(home, ["choose", "--choice", "proceed", "--state", program]);
  assert.equal(JSON.parse(readFileSync(program, "utf8")).choice.choice, "proceed");
  assert.equal(startup(home).choice.choice, "proceed");

  const worktree = path.join(root, "worktree");
  execFileSync("git", ["init", "--quiet", worktree]);
  writeSessionRecord(worktree, { slug: "s" });
  await run(home, ["check", "--worktree", worktree, "--claude", claude.file, "--latest-base", main.url]);
  await run(home, ["choose", "--choice", "proceed", "--by", "opening-message", "--worktree", worktree]);
  const record = readSessionRecord(worktree);
  assert.equal(record.slug, "s");
  assert.equal(record.pluginVersion.status, "outdated");
  assert.equal(record.pluginVersion.choice.by, "opening-message");
});

test("adopt moves the conversation's record onto a new session and refuses one nobody answered", async (t) => {
  const { root, home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }] });
  const worktree = path.join(root, "worktree");
  execFileSync("git", ["init", "--quiet", worktree]);
  writeSessionRecord(worktree, { slug: "s" });
  const nothing = await run(home, ["adopt", "--worktree", worktree]);
  assert.deepEqual(nothing.result, { ok: true, pluginVersion: null });
  mkdirSync(path.join(home, ".vibe-hook-scope"), { recursive: true });
  writeFileSync(path.join(home, ".vibe-hook-scope", `${CONVERSATION}.json`), JSON.stringify({ sessionId: CONVERSATION, loadedSkill: loaded() }));
  await run(home, ["check", "--runtime", "claude", "--claude", claude.file, "--latest-base", main.url, "--connection", "tracker=not-connected",
    "--connection", "graph=not-connected"]);
  const refused = await run(home, ["adopt", "--worktree", worktree]);
  assert.equal(refused.code, 1);
  assert.match(refused.result.error, /has not chosen to update or to proceed/);
  assert.equal(readSessionRecord(worktree).pluginVersion, undefined);
  await run(home, ["choose", "--choice", "proceed"]);
  const adopted = await run(home, ["adopt", "--worktree", worktree]);
  assert.equal(adopted.code, 0);
  assert.equal(readSessionRecord(worktree).pluginVersion.choice.choice, "proceed");
  // The check bound this checkout's provider with neither connection answered, so it is disconnected, and the binding
  // travels to the session, where workers and hooks read it instead of probing again.
  assert.deepEqual(readSessionRecord(worktree).provider, readSessionRecord(worktree).pluginVersion.provider);
  assert.equal(readSessionRecord(worktree).provider.state, "bound-disconnected");
});

test("the pending command marks a conversation pending", async (t) => {
  const { home } = sandbox(t);
  const cli = await run(home, ["pending", "--conversation", "other-conversation"]);
  assert.equal(cli.result.status, "pending");
  assert.ok(existsSync(path.join(home, ".codex", "vibe", "plugin-version", "other-conversation.json")));
});

test("versions are listed once per plugin and update commands keep paths with spaces whole", () => {
  assert.equal(versionsText([
    { plugin: "vibe", installed: "1.0.52", latest: "1.0.53" },
    { plugin: "vibe", installed: "1.0.52", latest: "1.0.53" },
    { plugin: "closedloop-core", installed: "1.5.2", latest: "1.5.3" },
  ]), "vibe: you have 1.0.52, the latest is 1.0.53; closedloop-core: you have 1.5.2, the latest is 1.5.3");
  assert.deepEqual(updateCommands("codex", "/Applications/My Apps/codex", [{ name: "vibe", marketplace: { type: "git" } }]), [
    ["/Applications/My Apps/codex", "plugin", "marketplace", "upgrade", "closedloop-ai"],
    ["/Applications/My Apps/codex", "plugin", "add", "vibe@closedloop-ai"],
  ]);
  assert.deepEqual(updateCommands("claude", "claude", []), []);
});

test("the setup check block lists closedloop-core and vibe per installed harness and both connections, once per conversation", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.1.2", "closedloop-core": "1.5.3", code: "2.0.2" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "closedloop-core", version: "1.5.3" }, { name: "vibe", version: "1.1.2" }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.1.1" }, { name: "code", version: "2.0.2" }] });
  const first = await run(home, ["check", ...both(claude, codex, main.url), "--connection", "tracker=connected", "--connection", "graph=not-connected"]);
  assert.equal(first.code, 0);
  assert.equal(first.result.print, true);
  assert.equal(first.result.block, [
    "Setup check",
    "- Claude Code: closedloop-core 1.5.3 (latest), vibe 1.1.2 (latest), vibe-core not installed",
    "- Codex: closedloop-core not installed, vibe 1.1.1 (1.1.2 available), vibe-core not installed",
    ...CLAUDE_CONTEXT_UNSET,
    "- ClosedLoop connection: connected",
    "- closedloop-graph connection: not connected",
  ].join("\n"));
  assert.equal(startup(home).statusShown.graph, "not-connected");

  // A compaction reruns the check and the status in the same conversation: nothing is shown again.
  await run(home, ["check", ...both(claude, codex, main.url)]);
  const again = await run(home, ["status", "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.equal(again.result.print, false);
  assert.equal(again.result.block, undefined);

  // A new conversation shows it again.
  const other = { CLAUDE_CODE_SESSION_ID: "conversation-2" };
  const fresh = await run(home, ["check", ...both(claude, codex, main.url), "--connection", "tracker=connected", "--connection", "graph=connected"], other);
  assert.equal(fresh.result.print, true);
  assert.match(fresh.result.block, /- closedloop-graph connection: connected$/);
});

test("the setup check block never claims versions it did not read, and refuses connections it was not told", async (t) => {
  const { home, bin } = sandbox(t);
  const fleet = path.join(home, "plugin-version.json");
  // No check has run in this conversation, and nothing is installed here.
  const unchecked = await run(home, ["status", "--state", fleet, "--connection", "tracker=not-connected", "--connection", "graph=connected"]);
  assert.equal(unchecked.result.print, true);
  assert.match(unchecked.result.block, /- Plugins: none installed in Claude Code or Codex\n/);
  assert.doesNotMatch(unchecked.result.block, /has not run/);
  assert.match(unchecked.result.block, /- ClosedLoop connection: not connected\n/);

  // A check from an earlier conversation in the same fleet state file is not this conversation's.
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.1.2" }) });
  const claude = fakeCli(bin, "claude", { installed: [], fail: "plugin list" });
  const later = { CLAUDE_CODE_SESSION_ID: "conversation-3" };
  const failing = await run(home, ["check", "--state", fleet, "--claude", claude.file, "--latest-base", main.url], later);
  assert.equal(failing.result.status, "unknown");
  assert.match(failing.result.block, /- Claude Code: couldn't read its plugins\n/);
  assert.doesNotMatch(failing.result.block, /Codex/);

  // A generic session has no provider and so no connections to report; only a state nobody observed is refused.
  for (const args of [["--connection", "tracker=yes", "--connection", "graph=connected"], ["--connection", "tracker"]]) {
    const refused = await run(home, ["status", "--state", fleet, ...args], { CLAUDE_CODE_SESSION_ID: "conversation-4" });
    assert.equal(refused.code, 1);
    assert.equal(refused.result.ok, false);
    assert.match(refused.result.error, /give <name>=connected or <name>=not-connected/);
  }
});


test("with no check of this conversation, the setup check still lists the versions installed here, read locally (ISS-13315)", async (t) => {
  const { home, bin } = sandbox(t);
  fakeCli(bin, "codex", { installed: [{ name: "closedloop-core", version: "1.5.3" }, { name: "vibe", version: "1.1.12" }] });
  const { code, result } = await run(home, ["status", "--connection", "tracker=connected", "--connection", "graph=connected"], { PATH: [bin, SYSTEM_PATH].join(path.delimiter) });
  assert.equal(code, 0);
  assert.equal(result.block, [
    "Setup check",
    "- Codex: closedloop-core 1.5.3 (couldn't check for a newer version), vibe 1.1.12 (couldn't check for a newer version), vibe-core not installed",
    ...CLAUDE_CONTEXT_UNSET,
    "- ClosedLoop connection: connected",
    "- closedloop-graph connection: connected",
  ].join("\n"));
});

test("a check the Codex sandbox stopped asks to run again escalated; the escalated run completes and shows the block (ISS-13315)", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.1.13", "closedloop-core": "1.5.3" }) });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "closedloop-core", version: "1.5.3" }, { name: "vibe", version: "1.1.12" }] });
  // Codex sets these for every command of an "Ask for approval" turn, escalated ones included.
  const turn = { CODEX_SANDBOX: "seatbelt", CODEX_SANDBOX_NETWORK_DISABLED: "1" };
  const args = ["check", "--codex", codex.file, "--connection", "tracker=connected", "--connection", "graph=not-connected"];
  const sandboxed = await run(home, [...args, "--latest-base", UNREACHABLE], turn);
  assert.equal(sandboxed.code, 0);
  assert.equal(sandboxed.result.status, "unknown");
  assert.equal(sandboxed.result.escalate, true);
  assert.equal(sandboxed.result.justification, "Check whether vibe is up to date");
  assert.match(sandboxed.result.block, /- Codex: closedloop-core 1\.5\.3 \(couldn't check for a newer version\), vibe 1\.1\.12 \(couldn't check for a newer version\)/);
  assert.equal(startup(home).statusShown, undefined, "the sandboxed run never marks the block shown");

  // The escalated rerun keeps the turn's variables but reaches main and saves: no escalation, a completed block.
  const escalated = await run(home, [...args, "--latest-base", main.url], turn);
  assert.equal(escalated.result.status, "outdated");
  assert.equal(escalated.result.escalate, undefined);
  assert.equal(escalated.result.recordError, undefined);
  assert.equal(escalated.result.print, true);
  assert.match(escalated.result.block, /- Codex: closedloop-core 1\.5\.3 \(latest\), vibe 1\.1\.12 \(1\.1\.13 available\)/);
  assert.equal(startup(home).statusShown.graph, "not-connected");
  const later = await run(home, [...args, "--latest-base", main.url], turn);
  assert.equal(later.result.print, false);

  // Outside Codex an unreachable main is plain unknown, never an escalation.
  const elsewhere = await run(home, [...args, "--latest-base", UNREACHABLE], { CLAUDE_CODE_SESSION_ID: "conversation-5" });
  assert.equal(elsewhere.result.status, "unknown");
  assert.equal(elsewhere.result.escalate, undefined);
});

test("a check whose record cannot be saved still answers, shows the block and says why, and status does the same (ISS-13315)", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.1.12", "closedloop-core": "1.5.3" }) });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "closedloop-core", version: "1.5.3" }, { name: "vibe", version: "1.1.12" }] });
  // What the sandbox does to ~/.codex/vibe: the folder cannot be created.
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(home, ".codex", "vibe"), "not a folder");
  const checked = await run(home, ["check", "--codex", codex.file, "--latest-base", main.url, "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.equal(checked.code, 0);
  assert.equal(checked.result.status, "current");
  assert.match(checked.result.recordError, /ENOTDIR|EEXIST/);
  assert.match(checked.result.block, /- Codex: closedloop-core 1\.5\.3 \(latest\), vibe 1\.1\.12 \(latest\)/);
  const status = await run(home, ["status", "--codex", codex.file, "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.equal(status.code, 0);
  assert.equal(status.result.print, true);
  assert.match(status.result.recordError, /ENOTDIR|EEXIST/);
  assert.match(status.result.block, /- Codex: closedloop-core 1\.5\.3 \(couldn't check for a newer version\)/);
});

test("check refuses connection states it was not told, like status", async (t) => {
  const { home } = sandbox(t);
  const refused = await run(home, ["choose", "--choice", "proceed", "--connection", "tracker=maybe"]);
  assert.equal(refused.code, 1);
  assert.match(refused.result.error, /give <name>=connected or <name>=not-connected/);
  const check = await run(home, ["check", "--latest-base", UNREACHABLE, "--connection", "graph=yes", "--connection", "tracker=connected"]);
  assert.equal(check.result.status, "unknown");
  assert.match(check.result.reason, /give <name>=connected or <name>=not-connected/);
});

// PR #371 review: Codex installs plugin hooks untrusted, so no hook record exists and every new
// Codex vibe session was refused for lacking evidence nothing could produce.
test("without a hook record the loaded gate is not enforced; with one it is", async (t) => {
  const { root, home } = sandbox(t);
  const codexEnv = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: CONVERSATION };
  // Connection states keep the provider probed, so only the loaded gate decides whether adopt refuses.
  const unanswered = ["--connection", "tracker=not-connected", "--connection", "graph=not-connected"];
  const worktree = path.join(root, "worktree");
  execFileSync("git", ["init", "--quiet", worktree]);
  writeSessionRecord(worktree, { slug: "s" });
  await run(home, ["check", "--runtime", "codex", "--latest-base", UNREACHABLE, ...unanswered], codexEnv);
  assert.equal(startup(home).loadedSkillRequired, undefined);
  const untrusted = await run(home, ["loaded", "--runtime", "codex"], codexEnv);
  assert.deepEqual([untrusted.code, untrusted.result.ok, untrusted.result.enforced], [0, true, false]);
  assert.equal((await run(home, ["adopt", "--worktree", worktree], codexEnv)).code, 0, "a Codex session starts with untrusted hooks");

  const hookFile = path.join(home, ".vibe-hook-scope", `${CONVERSATION}.json`);
  mkdirSync(path.dirname(hookFile), { recursive: true });
  writeFileSync(hookFile, JSON.stringify({ sessionId: CONVERSATION, skill: null }));
  const unobserved = await run(home, ["loaded", "--runtime", "codex"], codexEnv);
  assert.equal(unobserved.code, 1);
  assert.match(unobserved.result.error, /has not observed this actor loading vibe or fleet/);
  await run(home, ["check", "--runtime", "codex", "--latest-base", UNREACHABLE, ...unanswered], codexEnv);
  assert.equal(startup(home).loadedSkillRequired, true);
  const second = path.join(root, "second");
  execFileSync("git", ["init", "--quiet", second]);
  writeSessionRecord(second, { slug: "t" });
  const refused = await run(home, ["adopt", "--worktree", second], codexEnv);
  assert.equal(refused.code, 1);
  assert.match(refused.result.error, /recorded no load/);
  writeFileSync(hookFile, JSON.stringify({ sessionId: CONVERSATION, skill: "vibe", loadedSkill: loaded(CONVERSATION, "codex") }));
  const observed = await run(home, ["loaded", "--runtime", "codex"], codexEnv);
  assert.deepEqual([observed.code, observed.result.enforced, observed.result.loadedSkill.basis], [0, true, "hook-observed"]);
  assert.equal((await run(home, ["adopt", "--worktree", second], codexEnv)).code, 0);
});

/** Runs the script under a process named `codex`, as a Codex App Server thread's shell does. */
function runInCodex(root, home, args, env) {
  const launcher = path.join(root, "harness", "codex");
  if (!existsSync(launcher)) {
    mkdirSync(path.dirname(launcher), { recursive: true });
    symlinkSync("/bin/sh", launcher);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, ["-c", '"$0" "$@"; exit $?', process.execPath, SCRIPT, ...args], {
      env: { PATH: SYSTEM_PATH, HOME: home, ...env },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, result: JSON.parse(stdout) }));
  });
}

// ISS-13834: a Codex App Server started from a Claude Code chat passes that chat's
// CLAUDE_CODE_SESSION_ID and CLAUDECODE=1 to every Codex thread. The chat's own hook record
// then made the writer's load check enforced against the wrong actor and refused it.
test("a Codex writer that inherited a Claude session id is checked as its own thread", async (t) => {
  const { root, home } = sandbox(t);
  const claudeChat = "1bc84ae5-e27b-4e2c-b779-34be38c3a70b";
  const codexThread = "01a1b313-e78f-7951-afd9-b55267389d9b";
  const inherited = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: claudeChat, CODEX_THREAD_ID: codexThread };
  const chatHook = path.join(home, ".vibe-hook-scope", `${claudeChat}.json`);
  mkdirSync(path.dirname(chatHook), { recursive: true });
  writeFileSync(chatHook, JSON.stringify({ sessionId: claudeChat, skill: "fleet-orchestrator", loadedSkill: loaded(claudeChat, "claude") }));
  const unobserved = await runInCodex(root, home, ["loaded", "--runtime", "codex"], inherited);
  assert.deepEqual([unobserved.code, unobserved.result.ok, unobserved.result.enforced], [0, true, false], JSON.stringify(unobserved.result));
  assert.equal(unobserved.result.state, path.join(home, ".codex", "vibe", "plugin-version", `${codexThread}.json`));
  writeFileSync(path.join(home, ".vibe-hook-scope", `${codexThread}.json`),
    JSON.stringify({ sessionId: codexThread, skill: "vibe", loadedSkill: loaded(codexThread, "codex") }));
  const observed = await runInCodex(root, home, ["loaded", "--runtime", "codex"], inherited);
  assert.deepEqual([observed.code, observed.result.enforced, observed.result.loadedSkill.actorId], [0, true, codexThread]);
});

test("adopting keeps a session's binding: generic stays generic, bound stays bound, a disconnected one rebinds", async () => {
  const { adoptedProvider } = await import("./plugin-version.mjs");
  const bound = { state: "bound", name: "vibe-closedloop-provider", capabilities: ["tickets"] };
  const none = { state: "none", reason: "no provider is installed" };
  assert.deepEqual(adoptedProvider({ provider: none }, bound), none, "a generic session stays generic");
  assert.deepEqual(adoptedProvider({ provider: bound }, none), bound, "a bound session stays bound");
  const disconnected = { ...bound, state: "bound-disconnected" };
  assert.deepEqual(adoptedProvider({ provider: disconnected }, bound), bound);
  assert.deepEqual(adoptedProvider({ provider: disconnected }, { ...bound, name: "other" }), disconnected);
  assert.deepEqual(adoptedProvider({}, bound), bound, "a session with none takes the chat's");
  assert.deepEqual(adoptedProvider({}, none), none);
  assert.equal(adoptedProvider({ liveTicket: "ISS-1" }, none), null, "a legacy tracker session waits for a chat that binds");
  assert.deepEqual(adoptedProvider({ liveTicket: "ISS-1" }, bound), bound);
  for (const legacy of [{ mode: "seeded" }, { livePlan: "PLN-1" }, { vercel: { previewUrl: "x" } }, { clerkOrgId: "org_1" }, { flagSnapshot: {} }]) {
    assert.equal(adoptedProvider(legacy, none), null, `a legacy record with ${Object.keys(legacy)[0]} is never written generic`);
    assert.deepEqual(adoptedProvider(legacy, bound), bound);
  }
  assert.deepEqual(adoptedProvider({ mode: null, vercel: null, livePlan: null }, none), none, "a generic record's empty fields are no marker");
});

test("adopting rebinds a session whose recorded provider folder a plugin update removed to this chat's installed one", async (t) => {
  const { adoptedProvider } = await import("./plugin-version.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-stranded-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const installed = path.join(dir, "vibe", "1.1.100", "provider");
  mkdirSync(installed, { recursive: true });
  const removed = path.join(dir, "vibe", "1.1.97", "provider");
  const recorded = { state: "bound", name: "vibe-closedloop-provider", capabilities: ["tickets"], missing: [], root: removed };
  const chat = { ...recorded, root: installed };
  assert.deepEqual(adoptedProvider({ provider: recorded }, chat), chat, "a removed folder rebinds to the installed one");
  assert.deepEqual(adoptedProvider({ provider: recorded }, { ...chat, name: "other-provider" }), recorded, "never to another provider");
  assert.deepEqual(adoptedProvider({ provider: recorded }, { ...chat, root: path.join(dir, "absent") }), recorded,
    "never to a binding whose own folder is missing");
  assert.deepEqual(adoptedProvider({ provider: { ...recorded, root: installed } }, { ...chat, root: removed }),
    { ...recorded, root: installed }, "a session whose folder is still there keeps it");
  const old = { ...recorded, root: installed, version: "1.1.97" };
  const newer = { ...old, version: "1.1.103", capabilities: ["tickets", "graph"] };
  assert.deepEqual(adoptedProvider({ provider: old }, newer), newer, "ISS-14438 item 17: a newer release's operations reach the session");
  assert.deepEqual(adoptedProvider({ provider: newer }, old), newer, "never to an older release");
  assert.deepEqual(adoptedProvider({ provider: newer }, { ...newer, version: "1.1.104", capabilities: ["graph"] }), newer, "never to fewer capabilities");
});

const PROVIDER = "vibe-closedloop-provider";
const BOTH = ["--runtime", "codex", "--latest-base", UNREACHABLE];

test("the 1.1.86 check flags still set the provider's connections, merged with --connection", async (t) => {
  const { home } = sandbox(t);
  const neither = await run(home, ["check", "--runtime", "codex", "--latest-base", UNREACHABLE, "--closedloop", "not-connected", "--graph", "not-connected"]);
  assert.equal(neither.code, 0);
  assert.equal(neither.result.provider?.state, "bound-disconnected", JSON.stringify(neither.result));
  assert.deepEqual(neither.result.provider.missing, ["connection:tracker", "connection:graph"]);
  assert.equal(neither.result.print, true, "the flags show the setup check in the same run, as --connection does");
  assert.equal(startup(home).statusShown.tracker, "not-connected");
  assert.equal(startup(home).statusShown.graph, "not-connected");

  const other = { CLAUDE_CODE_SESSION_ID: "conversation-2" };
  const tracker = await run(home, ["check", "--runtime", "codex", "--latest-base", UNREACHABLE, "--closedloop", "connected", "--graph", "not-connected"], other);
  assert.deepEqual(tracker.result.provider.missing, ["connection:graph"], JSON.stringify(tracker.result.provider));
  const merged = await run(home, ["check", "--runtime", "codex", "--latest-base", UNREACHABLE, "--closedloop", "connected", "--connection", "graph=connected"],
    { CLAUDE_CODE_SESSION_ID: "conversation-3" });
  assert.equal(merged.result.provider.state, "bound", JSON.stringify(merged.result.provider));
  assert.ok(merged.result.provider.capabilities.includes("tickets") && merged.result.provider.capabilities.includes("graph"));
});

test("a check flag alias with a state it was not told is refused like --connection", async (t) => {
  const { home } = sandbox(t);
  const check = await run(home, ["check", "--latest-base", UNREACHABLE, "--closedloop", "maybe", "--graph", "connected"]);
  assert.equal(check.code, 0);
  assert.equal(check.result.status, "unknown");
  assert.match(check.result.reason, /give <name>=connected or <name>=not-connected/);
  const status = await run(home, ["status", "--graph", "yes"]);
  assert.equal(status.code, 1);
  assert.match(status.result.error, /give <name>=connected or <name>=not-connected/);
});

test("the check offers no install and writes nothing for a provider, and only the provider built into vibe binds", async (t) => {
  const { root, home } = sandbox(t);
  const generic = path.join(root, "generic");
  const script = copiedVibe(generic);
  cpSync(path.join(PLUGIN_ROOT, "..", PROVIDER), path.join(generic, "plugins", PROVIDER), { recursive: true });
  const none = await run(home, ["check", ...BOTH, "--connection", "tracker=connected", "--connection", "graph=connected"], {}, script);
  assert.equal(none.code, 0);
  assert.deepEqual([none.result.provider.state, none.result.provider.reason], ["none", "no provider is installed"], "a provider plugin beside vibe is no provider");
  assert.equal(none.result.offer, undefined);
  assert.equal(none.result.providerText, undefined);
  assert.match(none.result.block, /^Setup check\n/);
  assert.doesNotMatch(none.result.block, /connection/, "no provider, no connections to report");
  assert.ok(!existsSync(path.join(home, ".codex", "vibe", "provider-install.json")), "nothing records a provider install");
  assert.ok(!existsSync(path.join(home, ".codex", "vibe", "provider-text")), "nothing writes provider text");

  const bound = await run(home, ["check", ...BOTH, "--connection", "tracker=connected", "--connection", "graph=connected"], { CLAUDE_CODE_SESSION_ID: "conversation-2" });
  assert.deepEqual([bound.result.provider.state, bound.result.provider.root], ["bound", path.join(BUNDLED_ROOT, "plugins", "vibe", "provider")]);
  assert.equal(bound.result.offer, undefined);
  assert.equal(bound.result.providerText, undefined);
  assert.ok(!existsSync(path.join(home, ".codex", "vibe", "provider-text")), "a binding writes no provider text either");
});

test("the commands and flags an older vibe's text runs for a provider plugin are refused or ignored, never a crash", async (t) => {
  const { home } = sandbox(t);
  for (const args of [["provider"], ["provider-install", "--connection", "tracker=connected"], ["provider-match", "--expect", PROVIDER],
    ["provider-match", "--expect", "none", "--skill-listed", "x"]]) {
    const refused = await run(home, args);
    assert.deepEqual([refused.code, refused.result], [1, { ok: false, retired: args[0] }], args.join(" "));
  }
  assert.ok(!existsSync(path.join(home, ".codex", "vibe", "provider-install.json")), "the retired install records nothing");
  const check = await run(home, ["check", ...BOTH, "--connection", "tracker=connected", "--connection", "graph=connected",
    "--skill-listed", `${PROVIDER}:closedloop-provider`, "--expect", PROVIDER]);
  assert.equal(check.code, 0);
  assert.equal(check.result.provider.state, "bound", "the retired flags change nothing");
  assert.doesNotMatch(check.result.reason ?? "", /option/i, "neither flag is an unknown option");
});

test("a session bound with a connection missing rebinds when a later chat binds the same provider with more", async () => {
  const { adoptedProvider } = await import("./plugin-version.mjs");
  const partial = { state: "bound", name: PROVIDER, capabilities: ["tickets", "plans", "memory"], missing: ["connection:graph"] };
  const full = { state: "bound", name: PROVIDER, capabilities: ["tickets", "plans", "graph", "memory"], missing: [] };
  assert.deepEqual(adoptedProvider({ provider: partial }, full), full);
  assert.deepEqual(adoptedProvider({ provider: partial }, { ...partial }), partial, "the same binding keeps the session's");
  assert.deepEqual(adoptedProvider({ provider: partial }, { ...full, name: "other" }), partial);
  assert.deepEqual(adoptedProvider({ provider: full }, { ...full, capabilities: [...full.capabilities, "recipes"] }), full, "a complete binding stays as it is");
});

test("a check with no connection states while a provider is installed binds nothing, names the calls and asks for a rerun", async (t) => {
  const { home } = sandbox(t);
  const first = await run(home, ["check", ...BOTH]);
  assert.equal(first.code, 0);
  assert.equal(first.result.provider.state, "unprobed", JSON.stringify(first.result.provider));
  assert.deepEqual(first.result.provider.capabilities, []);
  assert.deepEqual(first.result.connectionsNeeded.map((entry) => [entry.name, entry.check]), [
    ["tracker", "Call ClosedLoop `get-me`; connected only when it answered in this conversation."],
    ["graph", "Call closedloop-graph `sync_status`; connected only when it answered in this conversation."]]);
  assert.match(first.result.block, /\n- ClosedLoop connection: not checked yet \(Call ClosedLoop `get-me`;/);
  assert.match(first.result.provider.reason, /run the check again with one --connection/);
  const rerun = await run(home, ["check", ...BOTH, "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.equal(rerun.result.provider.state, "bound");
  assert.equal(rerun.result.print, true, "the rerun shows the setup check the person keeps");
  const { adoptedProvider } = await import("./plugin-version.mjs");
  assert.deepEqual(adoptedProvider({ provider: first.result.provider }, rerun.result.provider), rerun.result.provider, "an unprobed session takes the bound chat's");
});

test("adopt refuses to carry an unprobed binding onto a session, and adopts once the check binds", async (t) => {
  const { root, home } = sandbox(t);
  const worktree = path.join(root, "worktree");
  execFileSync("git", ["init", "--quiet", worktree]);
  writeSessionRecord(worktree, { slug: "s" });
  await run(home, ["check", ...BOTH]);
  const refused = await run(home, ["adopt", "--worktree", worktree]);
  assert.equal(refused.code, 1);
  assert.equal(refused.result.error, "the plugin version check ran without connection states; make the calls it named and run it again first");
  assert.equal(readSessionRecord(worktree).provider, undefined);
  await run(home, ["check", ...BOTH, "--connection", "tracker=connected", "--connection", "graph=connected"]);
  const adopted = await run(home, ["adopt", "--worktree", worktree]);
  assert.equal(adopted.code, 0, JSON.stringify(adopted.result));
  assert.equal(readSessionRecord(worktree).provider.state, "bound");
});

test("the command line runs when node reaches the script through a symlinked directory", (t) => {
  const { root, home } = sandbox(t);
  // macOS /var and a linked plugin cache name the script by a path node does not report as the module's own.
  const linked = path.join(root, "linked-plugins");
  symlinkSync(path.resolve(PLUGIN_ROOT, ".."), linked);
  const stdout = execFileSync(process.execPath, [path.join(linked, "vibe", "skills", "vibe", "scripts", "plugin-version.mjs"), "show"],
    { encoding: "utf8", env: { PATH: SYSTEM_PATH, HOME: home, CLAUDE_CODE_SESSION_ID: CONVERSATION } });
  assert.notEqual(stdout, "", "the script printed nothing, so its main guard skipped the command");
  assert.equal(typeof JSON.parse(stdout).state, "string");
});

/** A main branch whose catalogs list vibe as the ClosedLoop build and vibe-generic as plugins/vibe, each with its own version. */
function namedMainFiles({ built, generic, core }) {
  const entries = [["vibe", "vibe-closedloop", built], ["vibe-generic", "vibe", generic], ["vibe-core", "vibe-core", core]];
  const files = {
    "/.claude-plugin/marketplace.json": JSON.stringify({ name: "closedloop-ai", plugins: entries.map(([name, dir]) => ({ name, source: `./plugins/${dir}` })) }),
    "/.agents/plugins/marketplace.json": JSON.stringify({ name: "closedloop-ai", plugins: entries.map(([name, dir]) => ({ name, source: { source: "local", path: `./plugins/${dir}` } })) }),
  };
  for (const [name, dir, version] of entries) {
    for (const manifest of [".claude-plugin", ".codex-plugin"]) files[`/plugins/${dir}/${manifest}/plugin.json`] = JSON.stringify({ name, version });
  }
  return files;
}

test("vibe-generic is checked against its own catalog entry and needs vibe-core, as vibe does", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: namedMainFiles({ built: "1.1.89", generic: "1.1.90", core: "1.0.10" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe-generic", version: "1.1.88" }, { name: "vibe-core", version: "1.0.10" }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe-generic", version: "1.1.88" }] });
  const { result } = await run(home, ["check", ...both(claude, codex, main.url), "--connection", "tracker=connected", "--connection", "graph=connected"]);
  assert.deepEqual(result.outdated, [
    { harness: "claude", plugin: "vibe-generic", installed: "1.1.88", latest: "1.1.90" },
    { harness: "codex", plugin: "vibe-generic", installed: "1.1.88", latest: "1.1.90" },
    { harness: "codex", plugin: "vibe-core", installed: null, latest: "1.0.10", missing: true },
  ]);
  assert.ok(main.requests.includes("/plugins/vibe/.codex-plugin/plugin.json") && !main.requests.some((url) => url.startsWith("/plugins/vibe-closedloop/")),
    "vibe-generic's latest version is plugins/vibe's, never the ClosedLoop build's");
  assert.equal(result.conflicts, undefined);
  assert.match(result.block, /^- Claude Code: closedloop-core not installed, vibe-generic 1\.1\.88 \(1\.1\.90 available\), vibe-core 1\.0\.10 \(latest\)$/m);
});

test("vibe and vibe-generic installed in one harness are reported by a code, each checked against its own entry", async (t) => {
  const main = await marketplace(t, { files: namedMainFiles({ built: "1.1.89", generic: "1.1.90", core: "1.0.10" }) });
  const vibes = [{ name: "vibe", version: "1.1.89" }, { name: "vibe-generic", version: "1.1.90" }];
  for (const listed of [vibes, [...vibes].reverse()]) {
    const { home, bin } = sandbox(t);
    const claude = fakeCli(bin, "claude", { installed: [...listed, { name: "vibe-core", version: "1.0.10" }] });
    const codex = fakeCli(bin, "codex", { installed: [...listed, { name: "vibe-core", version: "1.0.10" }] });
    const { result } = await run(home, ["check", ...both(claude, codex, main.url)]);
    const order = listed.map((plugin) => plugin.name).join(" then ");
    assert.equal(result.status, "current", order);
    assert.deepEqual(result.conflicts, [{ harness: "claude", code: "both-installed" }, { harness: "codex", code: "both-installed" }], order);
    assert.deepEqual(result.harnesses[0].plugins.map((plugin) => `${plugin.name} ${plugin.latest}`).sort(),
      ["vibe 1.1.89", "vibe-core 1.0.10", "vibe-generic 1.1.90"], order);
  }
});

test("a disconnected binding's setup block names the provider's connection keys, and an unknown connection name is refused with them", async (t) => {
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.53" }] });
  const base = ["check", "--runtime", "claude", "--claude", claude.file, "--latest-base", main.url];
  const unknown = await run(home, [...base, "--connection", "tracker=connected", "--connection", "bogus=connected"]);
  assert.equal(unknown.result.status, "unknown", "an unknown connection name is never taken as a check result");
  assert.match(unknown.result.reason, /unrecognized provider connection name\(s\): bogus\. Expected --connection tracker=<state> --connection graph=<state>/);
  assert.match(unknown.result.block, /^Setup check\n/, "the refusal is shown in the setup block");
  const disconnected = await run(home, [...base, "--connection", "tracker=not-connected", "--connection", "graph=not-connected"]);
  assert.match(JSON.stringify(disconnected.result), /Report the connection checks with --connection tracker=<state> --connection graph=<state>/);
});

test("Codex retries each transient update step independently", (t) => {
  const { bin } = sandbox(t);
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], main: { vibe: "1.0.53" } });
  const record = { harnesses: [{ harness: "codex", cli: codex.file, plugins: [
    { id: "vibe@closedloop-ai", name: "vibe", status: "outdated", version: "1.0.52", latest: "1.0.53" },
  ] }] };
  const commands = [];
  const pauses = [];
  const result = updatePlugins(record, { pause: (ms) => pauses.push(ms), run(command, args, options) {
    const step = args[1];
    if (!commands.includes(step)) {
      commands.push(step);
      throw Object.assign(new Error("update failed"), { stderr: step === "marketplace" ? "fatal: Connection reset by peer" : "API Error: 503" });
    }
    commands.push(step);
    return execFileSync(command, args, options);
  } });
  assert.equal(result.status, "updated");
  assert.deepEqual(commands, ["marketplace", "marketplace", "add", "add"]);
  assert.deepEqual(pauses, [1000, 1000]);
});

test("Codex stops after the retry limit and reports the exact failed command", (t) => {
  const { bin } = sandbox(t);
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], main: { vibe: "1.0.53" } });
  const record = { harnesses: [{ harness: "codex", cli: codex.file, plugins: [
    { id: "vibe@closedloop-ai", name: "vibe", status: "outdated", version: "1.0.52", latest: "1.0.53" },
  ] }] };
  const attempts = [];
  const pauses = [];
  const result = updatePlugins(record, { pause: (ms) => pauses.push(ms), run(_command, args) {
    attempts.push(args);
    throw Object.assign(new Error("update failed"), { stderr: "fatal: The requested URL returned error: 502" });
  } });
  assert.equal(result.status, "failed");
  assert.deepEqual(attempts, Array.from({ length: 3 }, () => ["plugin", "marketplace", "upgrade", "closedloop-ai"]));
  assert.deepEqual(pauses, [1000, 2000]);
  assert.equal(result.plugins[0].reason, `${result.commands[0]} failed: fatal: The requested URL returned error: 502. To retry, run \`${result.commands[0]}\`.`);
});

test("remote target discovery retries transient Codex updates from the shipped updater", async (t) => {
  const { home, bin } = sandbox(t);
  const versions = { vibe: "1.0.53" };
  const main = await marketplace(t, { files: mainFiles(versions) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.50" }], main: versions });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], main: versions,
    networkFailures: { "plugin marketplace upgrade closedloop-ai": "Connection timed out", "plugin add vibe@closedloop-ai": "HTTP 502" } });
  const state = path.join(home, "lead-choice.json");
  const authorization = JSON.stringify({ choice: { choice: "update", targets: versions }, harnesses: [{ harness: "claude" }] });
  writeFileSync(state, authorization);
  const relative = "skills/vibe/scripts/plugin-version.mjs";
  const shipment = path.join(home, "target-shipment");
  const bundled = path.join(BUNDLED_ROOT, "plugins", "vibe");
  for (const file of shippedFiles([relative], bundled)) {
    const destination = path.join(shipment, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(path.join(bundled, path.relative("plugins/vibe", file)), destination);
  }
  const { code, result } = await run(home, ["update-target", "--state", state, ...both(claude, codex, main.url)], {}, path.join(shipment, "plugins", "vibe", relative));
  assert.equal(code, 0, JSON.stringify(result));
  assert.deepEqual(result.harnesses.map(({ harness, status, version }) => [harness, status, version]),
    [["claude", "updated", "1.0.53"], ["codex", "updated", "1.0.53"]]);
  assert.equal(readFileSync(state, "utf8"), authorization);
  assert.ok(claude.state().calls.includes("plugin marketplace update closedloop-ai"));
  assert.equal(codex.state().calls.filter((call) => call === "plugin marketplace upgrade closedloop-ai").length, 2);
  assert.equal(codex.state().calls.filter((call) => call === "plugin add vibe@closedloop-ai").length, 2);
});

test("ISS-15204 remote update reports one failed harness and still verifies the other", async (t) => {
  const { home, bin } = sandbox(t);
  const versions = { vibe: "1.0.53" };
  const main = await marketplace(t, { files: mainFiles(versions) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.52" }], main: versions });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.52" }], fail: "plugin marketplace upgrade", main: versions });
  const state = path.join(home, "lead-choice.json");
  const args = ["update-target", "--state", state, ...both(claude, codex, main.url)];
  writeFileSync(state, JSON.stringify({ choice: { choice: "proceed" } }));
  const refused = await run(home, args);
  assert.match(refused.result.error ?? refused.result.reason ?? "", /not chosen to update/);
  assert.deepEqual(codex.state().calls, []);
  writeFileSync(state, JSON.stringify({ choice: { choice: "update", targets: versions } }));
  const { code, result } = await run(home, args);
  assert.equal(code, 1, JSON.stringify(result));
  assert.equal(result.status, "failed");
  assert.deepEqual(result.harnesses.map(({ harness, status }) => [harness, status]),
    [["claude", "updated"], ["codex", "not-updated"]]);
  assert.match(result.harnesses[1].reason, /marketplace upgrade.*failed/);
  assert.equal(codex.state().calls.filter((call) => call === "plugin marketplace upgrade closedloop-ai").length, 1);
  assert.ok(result.harnesses[1].reason.includes(`To retry, run \`${result.commands.find((command) => command.includes("marketplace upgrade"))}\``));
});


test("a reloaded Skill tool uses Claude hook provenance even when the event contains a model field", async t => {
  const { root, home, bin } = sandbox(t);
  const actor = "claude-reload";
  const env = { CLAUDE_CODE_SESSION_ID: actor, CODEX_THREAD_ID: "" };
  const state = path.join(root, "plugin-version.json");
  const expected = loadedSkillEvidence(actor, "claude", PLUGIN_ROOT, "fleet-orchestrator", LoadBasis.HookObserved);
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: expected.version }] });
  const command = ["loaded", "--runtime", "claude", "--state", state, "--claude", claude.file];
  const scope = path.join(home, ".vibe-hook-scope", `${actor}.json`);
  mkdirSync(path.dirname(scope), { recursive: true });
  writeFileSync(scope, JSON.stringify({ sessionId: actor, skill: "fleet-orchestrator", activated: true,
    loadedSkill: { ...expected, runtime: "codex" } }));
  assert.match((await run(home, command, env)).result.error, /has not observed this actor loading/);

  const runtime = new URL("../../../hooks/runtime.mjs", import.meta.url).href;
  const entry = `import {readFileSync} from "node:fs"; import {runHook} from ${JSON.stringify(runtime)};
    const input = JSON.parse(readFileSync(0, "utf8"));
    await runHook({ event:"PreToolUse", input, core:{runtime:"claude"} });`;
  const event = (tool, tool_input) => spawnSync(process.execPath, ["--input-type=module", "-e", entry], {
    encoding: "utf8", env: { ...env, HOME: home, PATH: SYSTEM_PATH },
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: actor, cwd: root, model: "fixture-model", tool_name: tool, tool_input }),
  });
  const read = event("Read", { file_path: path.join(PLUGIN_ROOT, expected.definition) });
  assert.equal(read.status, 0, read.stderr);
  assert.match((await run(home, command, env)).result.error, /has not observed this actor loading/);

  const skill = event("Skill", { skill: "vibe:fleet-orchestrator" });
  assert.equal(skill.status, 0, skill.stderr);
  const observed = await run(home, command, env);
  assert.equal(observed.code, 0, observed.result.error);
  assert.deepEqual(observed.result.loadedSkill, expected);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).loadedSkill, expected);
});

test("ISS-16043: a primary-first update keeps the original targets through a current check", async (t) => {
  const { home, bin } = sandbox(t);
  const versions = { vibe: "1.0.53", "closedloop-core": "1.5.3" };
  const main = await marketplace(t, { files: mainFiles(versions) });
  const installed = [{ name: "vibe", version: "1.0.52" }, { name: "closedloop-core", version: "1.5.2" }];
  const claude = fakeCli(bin, "claude", { installed, main: versions });
  const codex = fakeCli(bin, "codex", { installed, main: versions });
  const state = path.join(home, "lead.json");
  const local = ["--state", state, "--claude", claude.file, "--latest-base", main.url];
  await run(home, ["check", ...local]);
  const { result: { choice } } = await run(home, ["choose", "--state", state, "--choice", "update"]);
  assert.deepEqual(choice.targets, versions);
  assert.equal((await run(home, ["update", ...local])).code, 0);
  // A harness or plugin can disappear from the primary inventory before the target is updated.
  fakeCli(bin, "claude", { installed: [{ name: "vibe", version: claude.state().installed[0].version }], main: versions });
  const resumed = { CLAUDE_CODE_SESSION_ID: "next-conversation" };
  const checked = (await run(home, ["check", ...local])).result;
  assert.equal(checked.status, "current");
  assert.deepEqual(checked.choice, choice);
  assert.deepEqual((await run(home, ["check", ...local], resumed)).result.choice, choice);
  const remote = ["update-target", "--state", state, ...both(claude, codex, main.url)];
  const moved = await marketplace(t, { files: mainFiles({ ...versions, vibe: "1.0.54" }) });
  const refused = await run(home, ["update-target", "--state", state, ...both(claude, codex, moved.url)]);
  assert.equal(refused.code, 1);
  assert.match(refused.result.reason, /Approval does not match vibe 1\.0\.54.*On the target, run plugin-version\.mjs check/);
  assert.equal(codex.state().calls.filter(call => call.startsWith("plugin marketplace upgrade")).length, 0);
  assert.equal((await run(home, remote)).result.status, "updated");
  assert.deepEqual(Object.fromEntries(codex.state().installed.map(({ name, version }) => [name, version])), versions);
  assert.equal((await run(home, remote)).result.status, "current");
  assert.equal(codex.state().calls.filter(call => call.startsWith("plugin marketplace upgrade")).length, 1);
  assert.match((await run(home, ["update-target", "--state", state, ...both(claude, codex, moved.url)])).result.reason, /Approval does not match/);
  const refreshed = ["check", ...local.slice(0, -1), moved.url];
  for (let check = 0; check < 2; check += 1) {
    const { result } = await run(home, refreshed, resumed);
    assert.equal(result.choice, undefined);
    assert.equal(result.updateChoiceCleared, true);
  }
});
