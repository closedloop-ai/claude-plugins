// Setup shared by the vibe-sessions suites: a fixture home with a remembered checkout and the script run from it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, mainSyncRecipeFiles, makeCheckout, makeHome, runNode as runFixtureNode } from "./test-fixtures.mjs";

export const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "vibe-sessions.mjs");
export const OPERATOR_ARGS = ["--operator-id", "user-operator", "--operator-email", "operator@example.com", "--operator-name", "Sample Operator"];
// The fixture runs sessions with the ClosedLoop provider bound; the generic tests pass `GENERIC` to run with none.
export const GENERIC = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };

// They run from the home folder, outside every checkout, so the remembered checkout is the one found.
export function runNode(script, args, home, extraEnv = {}, input, options = {}) {
  return runFixtureNode(script, args, home, extraEnv, input, { cwd: home, ...options });
}

export function rememberRepo(home, repo) {
  const dir = path.join(home, ".codex", "vibe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "config.json"), `${JSON.stringify({ repo }, null, 2)}\n`);
}

/** A fixture home with a checkout at `segments` under it; `files` go into the seeded origin. */
export function setup(t, segments = ["work", "app"], { files = {}, remoteUrl } = {}) {
  const fixture = makeHome("vibe-sessions-");
  const cleanups = [];
  t.after(() => { try { for (const cleanup of cleanups) cleanup(); } finally { fixture.cleanup(); } });
  const checkout = path.join(fixture.home, ...segments);
  const made = makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: { ...mainSyncRecipeFiles(), ...files },
    ...(remoteUrl ? { remoteUrl } : {}) });
  return { ...fixture, checkout, origin: made.origin, beforeCleanup: (cleanup) => cleanups.push(cleanup) };
}

export function recordFile(worktree, home) {
  return path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], home), "vibe-session.json");
}

/** A started `blank` session named `slug`, with `fixture` (else a new one) as its home. */
export function newSession(t, slug, extra = [], fixture = setup(t)) {
  rememberRepo(fixture.home, fixture.checkout);
  const created = runNode(SCRIPT, ["new", "--slug", slug, "--summary", slug, "--mode", "blank", ...OPERATOR_ARGS, ...extra], fixture.home);
  assert.equal(created.status, 0, created.stderr + JSON.stringify(created.json));
  return { ...fixture, worktree: created.json.session.worktree };
}

/** A `gh` first on PATH that prints `json` for every call, so a pull request read needs no GitHub. */
export function ghPrinting(root, json) {
  const bin = path.join(root, `gh-${Math.random().toString(16).slice(2)}`);
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(json)}'\n`, { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}
