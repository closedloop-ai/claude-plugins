import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { contextLines, RECOMMENDED_WINDOW, sessionContext } from "./session-context.mjs";
import { statusBlock } from "./plugin-version.mjs";
import { makeHome } from "./test-fixtures.mjs";
import { both, fakeCli, mainFiles, marketplace, run, sandbox } from "./plugin-version-test-support.mjs";

function fixture(t) {
  const made = makeHome("vibe-session-context-");
  t.after(made.cleanup);
  const cwd = path.join(made.root, "project");
  mkdirSync(cwd, { recursive: true });
  return { ...made, cwd };
}

const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

test("ISS-15023 3c Claude Code: max context and autocompact come from its own settings, else print unknown", (t) => {
  const { home, cwd } = fixture(t);
  const unset = sessionContext("claude", { env: {}, home, cwd });
  assert.deepEqual([unset.maxContext.tokens, unset.autoCompact.tokens], [null, null]);
  const lines = contextLines(unset);
  assert.match(lines.join("\n"), /Claude Code context: max unknown, autocompact unknown/);

  const set = sessionContext("claude", { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400k", ANTHROPIC_MODEL: "claude-opus-4-6[1m]" }, home, cwd });
  assert.equal(set.autoCompact.tokens, 400_000);
  assert.equal(set.autoCompact.source, "CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  assert.equal(set.maxContext.tokens, 1_000_000);
  assert.match(contextLines(set).join("\n"), /Claude Code context: max 1000k \(model claude-opus-4-6\[1m\]\), autocompact 400k \(CLAUDE_CODE_AUTO_COMPACT_WINDOW\)/);

  writeJson(path.join(home, ".claude", "settings.json"), { autoCompactWindow: 350_000, model: "opus" });
  const user = sessionContext("claude", { env: {}, home, cwd });
  assert.equal(user.autoCompact.tokens, 350_000);
  assert.equal(user.maxContext.tokens, null, "a model name without a context size is unknown, never a guessed default");
  writeJson(path.join(cwd, ".claude", "settings.local.json"), { modelSettings: { opus: { autoCompactWindow: 500_000 }, sonnet: { autoCompactWindow: 200_000 } } });
  const both = sessionContext("claude", { env: {}, home, cwd });
  assert.equal(both.autoCompact.tokens, null, "two sources that differ name no single window");
  assert.match(contextLines(both)[0], /autocompact 500k \(modelSettings\.opus in \.claude\/settings\.local\.json\) or 350k \(autoCompactWindow in ~\/\.claude\/settings\.json\)$/,
    "each window prints with its source, and another model's entry is left out");
  writeFileSync(path.join(home, ".claude", "settings.json"), "{broken");
  const broken = sessionContext("claude", { env: {}, home, cwd });
  assert.equal(broken.autoCompact.tokens, null, "an unreadable settings file reads as unknown");
  assert.match(contextLines(broken).join("\n"), /autocompact unknown \(~\/\.claude\/settings\.json could not be read\)/);
});

test("ISS-15023 3c a window /autocompact saved for the session's model counts although the model is not named in settings", (t) => {
  const { home, cwd } = fixture(t);
  writeJson(path.join(home, ".claude", "settings.json"), { modelSettings: { "claude-opus-4-6": { autoCompactWindow: 400_000 } } });
  const saved = sessionContext("claude", { env: {}, home, cwd });
  assert.equal(saved.autoCompact.tokens, 400_000);
  assert.deepEqual(contextLines(saved), ["- Claude Code context: max unknown, autocompact 400k (modelSettings.claude-opus-4-6 in ~/.claude/settings.json)"]);
  const differs = sessionContext("claude", { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }, home, cwd });
  assert.match(contextLines(differs)[0], /autocompact 300k \(CLAUDE_CODE_AUTO_COMPACT_WINDOW\) or 400k \(modelSettings\.claude-opus-4-6 in ~\/\.claude\/settings\.json\)$/);
  const alias = sessionContext("claude", { env: { ANTHROPIC_MODEL: "opus" }, home, cwd });
  assert.equal(alias.autoCompact.tokens, 400_000, "a model alias that names no saved key still shows every saved window");
  assert.deepEqual(contextLines(alias).filter((line) => line.includes("400000")), [], "so no 400k recommendation is printed");
});

test("ISS-15023 3c Codex: max context and autocompact come from config.toml, the active profile first; ISS-16226 with no autocompact limit set, Codex uses its own default", (t) => {
  const { home, cwd } = fixture(t);
  const absent = sessionContext("codex", { env: {}, home, cwd });
  assert.match(contextLines(absent).join("\n"), /Codex context: max unknown, autocompact Codex's own default \(at most 90% of the model's window\)$/m);
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(home, ".codex", "config.toml"), [
    "# fixture", "model = \"gpt-5\"", "model_context_window = 272000", "model_auto_compact_token_limit = 220_000 # tokens",
    "[profiles.small]", "model_auto_compact_token_limit = 150000", "[plugins.\"x@y\"]", "enabled = true", "",
  ].join("\n"));
  const present = sessionContext("codex", { env: {}, home, cwd });
  assert.deepEqual([present.maxContext.tokens, present.autoCompact.tokens], [272_000, 220_000]);
  assert.match(contextLines(present).join("\n"), /Codex context: max 272k \(model_context_window\), autocompact 220k \(model_auto_compact_token_limit\)/);
  writeFileSync(path.join(home, ".codex", "config.toml"), "profile = \"small\"\n[profiles.small]\nmodel_auto_compact_token_limit = 150000\n");
  const profiled = sessionContext("codex", { env: {}, home, cwd });
  assert.deepEqual([profiled.maxContext.tokens, profiled.autoCompact.tokens], [null, 150_000]);
  for (const value of ["+400_000", "-1", "'200000'", "\"200000\""]) {
    writeFileSync(path.join(home, ".codex", "config.toml"), `model_auto_compact_token_limit = ${value}\n`);
    assert.match(contextLines(sessionContext("codex", { env: {}, home, cwd })).join("\n"), /Codex context: max unknown, autocompact unknown$/m, `${value} is set, so it is not Codex's default`);
  }
  const elsewhere = path.join(home, "codex-home");
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, "config.toml"), "model_context_window = 400000\n");
  assert.equal(sessionContext("codex", { env: { CODEX_HOME: elsewhere }, home, cwd }).maxContext.tokens, 400_000);
  assert.equal(sessionContext(undefined, { env: {}, home, cwd }), null, "an unknown runtime prints nothing");
});

test("ISS-15023 3a a Claude session with no usable autocompact window gets one 400k line; a set window or Codex gets none", (t) => {
  const { home, cwd } = fixture(t);
  const advice = (context) => contextLines(context).filter((line) => line.includes(String(RECOMMENDED_WINDOW)));
  assert.equal(RECOMMENDED_WINDOW, 400_000);
  const unset = advice(sessionContext("claude", { env: {}, home, cwd }));
  assert.equal(unset.length, 1);
  assert.match(unset[0], /CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000/);
  assert.match(unset[0], /"autoCompactWindow": 400000/);
  assert.match(unset[0], /ignore/);
  assert.equal(advice(sessionContext("claude", { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "auto" }, home, cwd })).length, 1, "an unusable value counts as unset");
  assert.deepEqual(advice(sessionContext("claude", { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }, home, cwd })), []);
  writeJson(path.join(home, ".claude", "settings.json"), { autoCompactWindow: 400_000 });
  assert.deepEqual(advice(sessionContext("claude", { env: {}, home, cwd })), []);
  assert.deepEqual(advice(sessionContext("codex", { env: {}, home, cwd })), []);
  writeFileSync(path.join(home, ".claude", "settings.json"), "{broken");
  assert.deepEqual(advice(sessionContext("claude", { env: {}, home, cwd })), [], "a source that could not be read may hold a window, so nothing is recommended");
});

test("ISS-15023 3a 3c the startup setup check block carries the context lines that vibe and fleet-orchestrator print", async (t) => {
  assert.match(statusBlock({ harnesses: [], context: sessionContext("claude", { env: {}, home: "/nonexistent", cwd: "/nonexistent" }) }, {}),
    /^Setup check\n[\s\S]*- Claude Code context: max unknown, autocompact unknown\n- [^\n]*400000/);
  const { home, bin } = sandbox(t);
  const main = await marketplace(t, { files: mainFiles({ vibe: "1.0.53" }) });
  const claude = fakeCli(bin, "claude", { installed: [{ name: "vibe", version: "1.0.53" }] });
  const codex = fakeCli(bin, "codex", { installed: [{ name: "vibe", version: "1.0.53" }] });
  const claudeRun = await run(home, ["check", "--runtime", "claude", ...both(claude, codex, main.url)], { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" });
  assert.match(claudeRun.result.block, /- Claude Code context: max unknown, autocompact 400k \(CLAUDE_CODE_AUTO_COMPACT_WINDOW\)/);
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(home, ".codex", "config.toml"), "model_context_window = 272000\n");
  const codexRun = await run(home, ["status", "--runtime", "codex", "--conversation", "codex-thread"], { CODEX_THREAD_ID: "codex-thread", CLAUDE_CODE_SESSION_ID: "" });
  assert.match(codexRun.result.block, /- Codex context: max 272k \(model_context_window\), autocompact Codex's own default \(at most 90% of the model's window\)/);
});
