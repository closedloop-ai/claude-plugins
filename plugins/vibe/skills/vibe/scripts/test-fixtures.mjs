// Shared fixtures for the vibe and handoff script tests: a throwaway home
// folder and a symphony-alpha-like git checkout cloned from a local bare
// origin, so the scripts run end to end without the network.

import { execFileSync, spawnSync } from "node:child_process";
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localPlanPaths } from "./local-plans.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";

/** Supply a tracker sweep for fleet tests that exercise another admission rule. */
export function writeActiveTicketSnapshot(program, slugs) {
  writeFileSync(path.join(program, "status-audit.json"), JSON.stringify({ prds: [{ children: slugs.map(slug => ({ slug, status: "IN_PROGRESS" })) }] }));
}

export const SYMPHONY_REMOTE = "git@github.com:closedloop-ai/symphony-alpha.git";
export { SYMPHONY_REMOTE as PROVIDER_REPO_REMOTE };
// Fixture mirror of symphony-alpha/vibe-handoff-paths.json; production loads the target repository itself.
export const SYMPHONY_PATH_POLICY = readFileSync(new URL("./fixtures/symphony-vibe-handoff-paths.json", import.meta.url), "utf8");

/** Seed the private table required by handoff for a fixture whose table behavior is not under test. */
export function seedAlignedDecisionTable(worktree) {
  const file = localPlanPaths(worktree).decisionTable;
  mkdirSync(path.dirname(file), { recursive: true });
  const relativeDirectory = path.relative(realpathSync(worktree), path.dirname(file));
  if (relativeDirectory && !relativeDirectory.startsWith("..")) {
    const excludePath = execFileSync("git", ["-C", worktree, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }).trim();
    const exclude = path.resolve(worktree, excludePath);
    mkdirSync(path.dirname(exclude), { recursive: true });
    const current = readFileSync(exclude, "utf8");
    const rule = `/${relativeDirectory.replaceAll(path.sep, "/")}/`;
    if (!current.split("\n").includes(rule)) writeFileSync(exclude, `${current.trimEnd()}\n${rule}\n`);
  }
  writeFileSync(file, "# Fixture decision table\n\n## Verification Findings\n\n- Checked the fixture behavior.\n\n## Adversarial Review\n\n- Checked the fixture negative path.\n\n## Fixes Applied\n\n- None required by the fixture review.\n\n## Missing tests\n\n- None\n\n## Frozen Behavior\n\n- Fixture behavior is unchanged.\n\n## Final Alignment Status\n\nAligned\n");
  return file;
}

/** Mutate a fixture immediately after a named source read, without patching the consumer under test. */
export function mutateSourceRead({ file, caller, text, gitDiff = false, writeTo = file, excludeCaller }) {
  const read = fs.readFileSync;
  const exec = childProcess.execFileSync;
  let mutated = false;
  const mutate = () => { if (!mutated) { mutated = true; writeFileSync(writeTo, text); } };
  if (gitDiff) childProcess.execFileSync = function(command, args, ...options) {
    const result = exec(command, args, ...options);
    if (command === 'git' && args.includes('-U0')) mutate();
    return result;
  };
  else fs.readFileSync = function(input, ...args) {
    const result = read(input, ...args);
    const stack = new Error().stack ?? '';
    if (String(input) === file && stack.includes(caller) && (!excludeCaller || !stack.includes(excludeCaller))) mutate();
    return result;
  };
  syncBuiltinESMExports();
  return { mutated: () => mutated, restore: () => {
    fs.readFileSync = read;
    childProcess.execFileSync = exec;
    syncBuiltinESMExports();
  } };
}

/** Preload the same deterministic read mutation into a CLI child process. */
export function mutationPreload(root, options) {
  const preload = path.join(root, 'source-mutation.mjs');
  writeFileSync(preload, `import { mutateSourceRead } from ${JSON.stringify(import.meta.url)};\nmutateSourceRead(${JSON.stringify(options)});\n`);
  return preload;
}

export function makeHome(prefix) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Point account-home lookups at a fixture without making production trust environment overrides. */
export function nativeHomeFixture(home) {
  const preload = path.join(home, "native-home.cjs");
  writeFileSync(preload, `const os = require('node:os'); const original = os.userInfo; os.userInfo = (...args) => ({ ...original(...args), homedir: ${JSON.stringify(home)} });\n`);
  return { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
}

/** A PATH whose `pnpm` exits 0, so a fixture's lane commands run and pass under `pre-pr-lanes.mjs witness`. */
export function passingPnpmPath(root) {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

/** Give a fake package runner a Linux displayless harness without starting a display server. */
export function desktopHarnessFixture(root, env) {
  const bin = path.join(root, "fixture-desktop-harness");
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries({
    "dbus-run-session": 'shift; exec "$@"',
    "gnome-keyring-daemon": "cat >/dev/null",
    "xvfb-run": 'shift 2; DISPLAY=:99 exec "$@"',
  })) writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const platform = path.join(bin, "platform.cjs");
  writeFileSync(platform, 'Object.defineProperty(process, "platform", { value: "linux" });\n');
  const options = [env.NODE_OPTIONS, `--require ${JSON.stringify(platform)}`].filter(Boolean).join(" ");
  return { ...env, PATH: `${bin}${path.delimiter}${env.PATH}`, NODE_OPTIONS: options };
}

/** The `--witness` arguments for `lane` run under `pre-pr-lanes.mjs witness`, through `run` (a recorded pass needs its run's witness). */
export function witnessArgs(run, worktree, head, lane, ...options) {
  const witnessed = run("witness", "--worktree", worktree, "--head", head, "--command", lane, ...options);
  const file = /^witness (\S+)$/m.exec(witnessed.stdout)?.[1];
  if (witnessed.status !== 0 || !file) throw new Error(`witness failed: ${witnessed.stdout}${witnessed.stderr}`);
  return ["--witness", file];
}

/** A targeted receipt always includes the witness emitted by the real CLI using the fixture's stub runner. */
export function targetedWitnessFixture(run, worktree, head, command, specs) {
  const [, file] = witnessArgs(run, worktree, head, command, "--targeted-specs", JSON.stringify(specs));
  const { environment, log, source, gitTree } = JSON.parse(readFileSync(file, "utf8"));
  return { head, source, gitTree, command, environment, runLog: log, witness: evidenceFingerprint(file) };
}

/** Give a test and its children a fixture home and no inherited harness conversation. */
export function isolatedVibeEnvironment(home, env = process.env) {
  return { ...env, HOME: home, CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    FLEET_HOME: path.join(home, "fleet-orchestrator"), CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
}

/** Supply a deterministic process witness for the CLI subprocess that owns a fixture ledger lock. */
export function writeLedgerProcessStub(bin) {
  writeFileSync(path.join(bin, "ps"), '#!/bin/sh\n[ "$1 $2 $3 $4" = "-o lstart=,command= -p $PPID" ] || exit 99\nprintf "%s\\n" "Thu Jan  1 00:00:00 2026 fixture"\n', { mode: 0o755 });
}

export function gitEnv(home) {
  return {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Vibe Test",
    GIT_AUTHOR_EMAIL: "vibe-test@example.com",
    GIT_COMMITTER_NAME: "Vibe Test",
    GIT_COMMITTER_EMAIL: "vibe-test@example.com",
  };
}

export function git(cwd, args, home) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv(home),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * The argv that runs `command args`. As root, it runs them with a private, empty /etc/sudoers.d, so the workflow lane
 * runner's real sudo grant works for the actor without touching the host's directory, and it writes the directory's
 * entries to `leftover` after the command ends. Otherwise it runs them unchanged. A root run needs sudo and a private
 * mount namespace (a container started with --cap-add SYS_ADMIN).
 */
export function privateSudoers(command, args, leftover = "/dev/null") {
  if (process.getuid?.() !== 0) return [command, args];
  const script = 'out=$1; shift; mount -t tmpfs -o mode=0755 vibe-test-sudoers /etc/sudoers.d || exit 70; "$@"; status=$?; ls -A /etc/sudoers.d > "$out"; exit $status';
  return ["unshare", ["--mount", "--propagation", "private", "sh", "-c", script, "private-sudoers", leftover, command, ...args]];
}

/**
 * Stand-ins for dpkg and dpkg-query in `directory`: each records its arguments in `calls` and exits 0, so a test that
 * runs the host's package repair as root never configures a real package. Put `bin` first on the PATH.
 */
export function fakeDpkg(directory) {
  const bin = path.join(directory, "fake-dpkg-bin"), calls = path.join(directory, "fake-dpkg-calls");
  mkdirSync(bin, { recursive: true });
  for (const name of ["dpkg", "dpkg-query"]) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\n`, { mode: 0o755 });
  }
  return { bin, calls };
}

/**
 * Creates a bare origin with one commit on main (the given files) and clones
 * it to `checkout`. The clone's origin URL is then pointed at `remoteUrl` for
 * fetch display while pushes and fetches still use the local bare repo.
 */
export function makeCheckout({ root, home, checkout, files = {}, remoteUrl = SYMPHONY_REMOTE }) {
  const origin = path.join(root, `origin-${Math.random().toString(16).slice(2)}.git`);
  const seed = path.join(root, `seed-${Math.random().toString(16).slice(2)}`);
  git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin], home);
  git(root, ["init", "--quiet", "--initial-branch=main", seed], home);
  // The modeled symphony-alpha commits the provider's recipes opt-in, as that repository does.
  const optIn = remoteUrl === SYMPHONY_REMOTE ? { ".closedloop-ai/vibe-recipes.json": `${JSON.stringify({ schema: 1, provider: "vibe-closedloop-provider" })}\n` } : {};
  const allFiles = { "README.md": "seed\n", ...optIn, ...files };
  for (const [file, content] of Object.entries(allFiles)) {
    const absolute = path.join(seed, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  git(seed, ["add", "-A"], home);
  git(seed, ["commit", "--quiet", "-m", "seed"], home);
  git(seed, ["push", "--quiet", origin, "main"], home);
  mkdirSync(path.dirname(checkout), { recursive: true });
  git(root, ["clone", "--quiet", origin, checkout], home);
  // The scripts identify symphony-alpha by this URL; insteadOf keeps the
  // network out of fetch and ls-remote.
  git(checkout, ["remote", "set-url", "origin", remoteUrl], home);
  git(checkout, ["config", `url.${origin}.insteadOf`, remoteUrl], home);
  return { origin, checkout };
}

/** Canonical check-owner inputs belong in the synthetic committed base, never forged validation state. */
export function mainSyncRecipeFiles() {
  const scripts = path.dirname(fileURLToPath(import.meta.url));
  const data = JSON.parse(readFileSync(path.resolve(scripts, "../../../../../tools/vibe-workers/src/fixtures/symphony-affected-typecheck.json"), "utf8"));
  if (createHash("sha256").update(data.content).digest("hex") !== data.sha256) throw new Error("Opaque affected-wrapper fixture changed");
  return {
    "package.json": JSON.stringify({ scripts: { "typecheck:affected": "sh scripts/typecheck-affected.sh", "test:affected": "fixture" } }),
    "scripts/typecheck-affected.sh": data.content,
    "scripts/affected-filter.sh": "#!/bin/sh\nset -eu\nbase=$(git merge-base origin/main HEAD)\nprintf '...[%s]\\n' \"$base\"\n",
    ".github/workflows/pr-test.yml": JSON.stringify({ jobs: {
      "test-shard": { "timeout-minutes": 22, strategy: { matrix: { shard: [1, 2, 3] } } },
      "desktop-node": { "timeout-minutes": 30, strategy: { matrix: { shard: [1, 2, 3] } } },
      "desktop-renderer": { "timeout-minutes": 30 },
    } }),
  };
}

/**
 * Runs `script` as a session in the repository the ClosedLoop provider serves: the provider is bound for the
 * fixture chat unless `extraEnv` names another chat (or none, with empty CLAUDE_CODE_SESSION_ID and
 * CODEX_THREAD_ID, for a session with no provider). The script runs in `cwd`, else in the fixture home: the
 * session repository resolves from the working directory's checkout first, so it must never be this one.
 */
export function runNode(script, args, home, extraEnv = {}, input, { cwd = home } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    env: { ...gitEnv(home), ...bindProvider(home), ...extraEnv },
    cwd,
    encoding: "utf8",
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  if (result.error) {
    throw result.error;
  }
  if (!result.stdout.trim()) throw new Error(`${path.basename(script)} exited ${result.status} without JSON: ${result.stderr}`);
  return { status: result.status, json: JSON.parse(result.stdout), stderr: result.stderr };
}

/** Existing dispatch contract cases obtain genuine prepared/check/push state, never forged PASS metadata. */
export function mainSyncAdmission(worktree, home, root) {
  const scripts = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(scripts, "../../..");
  const state = path.join(scripts, "dist/writer-state.mjs");
  const sessions = path.join(scripts, "vibe-sessions.mjs");
  const metadata = git(worktree, ["rev-parse", "--absolute-git-dir"], home);
  const bin = path.join(root, "main-sync-bin"); mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "pnpm"), String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'exec' && args[1] === 'node') {
  fs.readFileSync('README.md', 'utf8');
  process.stdout.write(JSON.stringify({commands:[]}));
} else if (args.includes('--dry=json')) {
  process.stdout.write(JSON.stringify({tasks:[{taskId:'fixture#' + args[1],package:'fixture'}]}));
} else {
  fs.readFileSync('README.md', 'utf8');
  process.stdout.write('synthetic committed fixture check completed\n');
}
`, { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const invoke = (script, args, input) => {
    const result = runNode(script, args, home, env, input);
    if (result.status !== 0) throw new Error(JSON.stringify(result.json));
    return result.json;
  };
  let sequence = 0;
  const turn = (action, primaryOwner, requestId, continuations) => {
    const grant = { worktree, agentRoot: pluginRoot, agentName: primaryOwner ? "vibe-change-worker" : "vibe-environment-worker",
      workerId: primaryOwner?.workerId ?? `node-dispatch-helper-${++sequence}`,
      requestId: primaryOwner?.requestId ?? requestId ?? `node-dispatch-${sequence}`, mode: "record", recordAction: action,
      exclusiveRecordTurn: true, ...(action === "create" ? { publicationPurpose: "build", publicationStep: "prepare" } : {}),
      ...(primaryOwner ? { primaryOwner: { workerId: primaryOwner.workerId, lease: primaryOwner.lease } } : {}),
      ...(primaryOwner?.transactionId ? { mainSyncTransactionId: primaryOwner.transactionId } : {}),
      ...(continuations ? { mainSyncRequestContinuations: continuations } : {}) };
    if (!grant.mainSyncTransactionId && action !== "create") {
      grant.mainSyncTransactionId = JSON.parse(readFileSync(path.join(metadata, "vibe-main-sync.json"), "utf8")).transactionId;
    }
    const acquired = invoke(state, ["acquire-record"], grant);
    const context = { runtime: "codex", worktree, agentName: grant.agentName, workerId: grant.workerId,
      requestId: grant.requestId, mode: "record", recordAction: action, lease: acquired.lease,
      ...(grant.publicationPurpose ? { publicationPurpose: grant.publicationPurpose } : {}),
      ...(grant.mainSyncTransactionId ? { mainSyncTransactionId: grant.mainSyncTransactionId } : {}),
      ...(continuations ? { mainSyncRequestContinuations: continuations } : {}) };
    return { context, finish: (result) => invoke(state, ["release-record"], { ...grant, lease: acquired.lease,
      stoppedTurn: { runtime: "codex", workerId: grant.workerId, requestId: grant.requestId, lease: acquired.lease, state: "completed", result } }) };
  };
  const prepare = turn("create");
  let prepared;
  try { prepared = invoke(path.join(scripts, "commit-worktree.mjs"), ["--prepare-main-sync", "--worktree", worktree],
    { context: prepare.context }); }
  finally { prepare.finish(prepared ? { status: "DONE", data: { mainSyncResult: prepared } } : { status: "BLOCKED" }); }
  const { transactionId } = prepared.mainSync;
  const primary = { worktree, workerId: "node-dispatch-primary", requestId: "node-dispatch-validation" };
  invoke(state, ["register"], { worktree, workerId: primary.workerId, runtime: "codex", agentRoot: pluginRoot,
    agentName: "vibe-change-worker", capabilities: [] });
  invoke(state, ["enqueue"], { ...primary, input: "Validate committed dispatch fixture" });
  const claimed = invoke(state, ["claim"], primary);
  const validation = turn("progress", { ...primary, lease: claimed.turn.lease, transactionId });
  try { invoke(sessions, ["main-sync-validate", "--worktree", worktree], { context: validation.context }); }
  finally { validation.finish(); }
  invoke(state, ["finish"], { ...primary, lease: claimed.turn.lease, status: "DONE", stoppedTurn: {
    runtime: "codex", workerId: primary.workerId, requestId: primary.requestId, lease: claimed.turn.lease, state: "completed" } });
  const continuationId = "node-dispatch-current-operation";
  const publish = turn("redeploy", undefined, undefined, [{ runtime: "codex", requestId: continuationId, recordAction: "flags" }]);
  try { invoke(sessions, ["main-sync-push", "--worktree", worktree], { context: publish.context }); }
  finally { publish.finish(); }
  const consumer = turn("flags", undefined, continuationId);
  return { run: (args) => runNode(sessions, args, home, env, { context: consumer.context }), finish: consumer.finish };
}

/** A synthetic checker with the same narrow initializer extension point. */
export function portableSurfaceChecker(entries = []) {
  return [
    'const infrastructurePattern = /^@repo\\/design-system$/;',
    "const portableSurfaceAllowlist = new Set([",
    ...entries.map((entry) => `  ${JSON.stringify(entry)},`),
    "]);",
    "export const accepts = (specifier) => portableSurfaceAllowlist.has(specifier);",
    "",
  ].join("\n");
}

// The ClosedLoop provider plugin beside vibe in this repository, bound as a start would bind it.
export const PROVIDER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../vibe-closedloop-provider");
/** The real session entry point in the generated provider edition. */
export const BUILT_PROVIDER_SESSION_SCRIPT = path.resolve(PROVIDER_ROOT, "../vibe-closedloop/skills/vibe/scripts/vibe-sessions.mjs");
export const ALL_CAPABILITIES = ["tickets", "plans", "graph", "memory", "recipes"];
/**
 * Puts that provider into the vibe plugin at `vibeRoot` where vibe-core's discovery finds a built one
 * (`provider/provider.json`), with its whole references folder beside it: unlike a release, which carries assembled
 * text, the source text under test still holds stubs that read the block files.
 */
export function bundleProvider(vibeRoot) {
  const contract = JSON.parse(readFileSync(path.join(PROVIDER_ROOT, "provider.json"), "utf8"));
  const bundled = path.join(vibeRoot, "provider");
  fs.cpSync(path.join(PROVIDER_ROOT, contract.references), path.join(bundled, "references"), { recursive: true });
  writeFileSync(path.join(bundled, "provider.json"), `${JSON.stringify({ ...contract, references: "references" }, null, 2)}\n`);
  // The build that carries the provider is published as vibe (tools/vibe-closedloop-build BUILT_NAME).
  for (const manifest of [".claude-plugin", ".codex-plugin"]) {
    const file = path.join(vibeRoot, manifest, "plugin.json");
    if (fs.existsSync(file)) writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), name: "vibe" }, null, 2)}\n`);
  }
  return bundled;
}

const COPY_SKIPPED = new Set(["evals", "tools", "node_modules", "dist"]);
const TEST_FILE = /\.test\.mjs$/;

/**
 * This checkout's vibe (its scripts, manifests and Markdown, no tests or bundles) and vibe-core copied into
 * `root/plugins`, with the ClosedLoop provider built into that vibe only when `provider`; returns the copied vibe root.
 */
export function copyVibe(root, { provider = false } = {}) {
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const plugins = path.join(root, "plugins");
  const keep = (file) => {
    if (COPY_SKIPPED.has(path.basename(file))) return false;
    if (fs.statSync(file).isDirectory()) return true;
    return file.endsWith(".md") || file.endsWith(".json") || (file.endsWith(".mjs") && !TEST_FILE.test(file));
  };
  fs.cpSync(source, path.join(plugins, "vibe"), { recursive: true, filter: keep });
  fs.cpSync(path.join(source, "..", "vibe-core"), path.join(plugins, "vibe-core"), { recursive: true });
  if (provider) bundleProvider(path.join(plugins, "vibe"));
  return path.join(plugins, "vibe");
}

/** That provider's binding, for in-process calls that take one. */
export const PROVIDER_BINDING = Object.freeze({ state: "bound", name: "vibe-closedloop-provider", root: PROVIDER_ROOT, capabilities: ALL_CAPABILITIES });

/**
 * Records the provider as bound with `capabilities` for chat `conversation` under `home`, as the startup
 * check does, and returns the environment that names that chat to the scripts.
 */
export function bindProvider(home, { capabilities = ALL_CAPABILITIES, conversation = "fixture-chat" } = {}) {
  const dir = path.join(home, ".codex", "vibe", "plugin-version");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${conversation}.json`), JSON.stringify({ conversation, status: "current",
    provider: { state: "bound", name: "vibe-closedloop-provider", root: PROVIDER_ROOT, capabilities } }));
  return { CLAUDE_CODE_SESSION_ID: conversation, CODEX_THREAD_ID: "" };
}

/**
 * Binds the provider for in-process calls of this test file that resolve a session's binding through this
 * conversation (sessionBinding): points HOME and the chat ids at a throwaway home holding the fixture
 * chat's binding, and restores them, removing any that were unset, when `after` runs.
 */
export function bindProviderInProcess(after) {
  const fixture = makeHome("vibe-bound-chat-");
  const keys = ["HOME", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"];
  const saved = Object.fromEntries(keys.map((key) => [key, Object.hasOwn(process.env, key) ? process.env[key] : undefined]));
  Object.assign(process.env, { HOME: fixture.home, ...bindProvider(fixture.home) });
  after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = saved[key];
    }
    fixture.cleanup();
  });
  return fixture;
}

/** Write a relative fixture path, creating its parent directories. */
export function writeCheckoutFile(worktree, file, content) {
  const absolute = path.join(worktree, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
