import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { desktopHarnessFixture } from "../../vibe/scripts/test-fixtures.mjs";
import { OWN_PLUGIN } from "../../vibe/scripts/plugin-cli.mjs";

const { LoadBasis, loadedSkillEvidence } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
export const PLUGIN_ROOT = realpathSync(join(SCRIPTS, '..', '..', '..'));
const FLEET = join(SCRIPTS, 'fleet.sh');
export const loadEvidence = (actor = 'test', runtime = 'codex', root = PLUGIN_ROOT) => loadedSkillEvidence(actor, runtime, root,
  'fleet-orchestrator', LoadBasis.InstalledAtSpawn);
export const TIMEOUT = { timeout: 20_000 };

/** Let the launcher find the fake Codex install before a test takes over the actual session turn. */
export const remotePluginLookup = `if [[ "$1" == *codex-session.mjs && "$2" == verified-plugin-root ]] ||
  [[ "$1" == --input-type=module && "$2" == - && ( "$3" == snapshot || "$3" == apply ) ]] || [[ "$1" == */program-knowledge.mjs ]]; then
  exec ${JSON.stringify(process.execPath)} "$@"
fi\n`;

/** Shared fleet CLI fixture for the base and remote transaction suites. */
export function fixture(config) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-')));
  const orch = join(root, 'orch');
  const bin = join(root, 'bin');
  mkdirSync(orch);
  mkdirSync(bin);
  if (config !== undefined) writeFileSync(join(orch, 'config.env'), config);
  writeFileSync(join(orch, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'codex', checkedAt: 'now', loadedSkill: loadEvidence(), harnesses: [] }));
  // Resolution, freshness and owned admission use real Node; other operational calls remain recorded.
  writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *cloud-slot-routing.mjs|*ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*heavy-payload.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*run-bounded.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *e2e-lock.mjs) [[ "$2" == intent || "$2" == stack-intent ]] && exec ${JSON.stringify(process.execPath)} "$@";; esac\nprintf "arg:%s\\n" "$@"\n`);
  writeLoopbackSsh(bin, join(root, 'ssh-args'));
  writeFileSync(join(bin, 'cut'), '#!/bin/sh\nprintf "%s\\n" "${FLEET_TEST_LOAD:-0}"\n');
  writeFileSync(join(bin, 'sysctl'), '#!/bin/sh\nprintf "{ %s 0 0 }\\n" "${FLEET_TEST_LOAD:-0}"\n');
  writeFileSync(join(bin, 'getconf'), '#!/bin/sh\nprintf "%s\\n" "${FLEET_TEST_CORES:-8}"\n');
  writeRemoteCodexStub(bin, PLUGIN_ROOT);
  for (const command of ['node', 'ssh', 'cut', 'sysctl', 'getconf']) chmodSync(join(bin, command), 0o755);
  const prompt = join(root, 'prompts', 'w1-01-start.md');
  mkdirSync(join(root, 'prompts'));
  writeFileSync(prompt, '$vibe ISS-1\n');
  const bound = desktopHarnessFixture(root, { PATH: `${bin}:${process.env.PATH}` });
  const run = (args, env = {}) => spawnSync('bash', [FLEET, orch, ...args], {
    encoding: 'utf8',
    // No chat of the test runner's binds the lead: a case that needs one names it in `env`.
    env: { ...process.env, ...bound, SLOT_LOCK_DIR: join(root, 'locks'), CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', ...env },
  });
  const argv = (result) => result.stdout.split('\n').filter((l) => l.startsWith('arg:')).map((l) => l.slice(4));
  return { root, orch, prompt, run, argv, bound };
}

export const remoteConfig = (root, extra = '') => `REMOTE_HOST=box\nREMOTE_STATE_DIR=${root}/remote/sessions\nREMOTE_SHELL="bash -c"\n${extra}`;

/** Let the real fleet shell complete a remote turn while the test launcher writes only remote state. */
export function successfulRemoteWriter(f, exitStatus = 0) {
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *cloud-slot-routing.mjs|*ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*heavy-payload.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *codex-session.mjs) mkdir -p "$3"; printf '%s\\n' '{"threadId":"remote-thread","cwd":"/fixture"}' > "$3/$4.json"; exit ${exitStatus};; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  return join(f.root, 'future-worktree');
}

/** Install fake remote Codex and Claude CLIs for fleet shell tests without using the developer's. Claude lists no plugin unless FAKE_REMOTE_CLAUDE_ROOT names one. */
export function writeRemoteCodexStub(bin, pluginRoot) {
  const target = join(bin, 'codex');
  writeFileSync(target, `#!${process.execPath}\nconst root=process.env.FAKE_REMOTE_PLUGIN_ROOT||${JSON.stringify(pluginRoot)}; console.log(JSON.stringify({installed:[{name:${JSON.stringify(OWN_PLUGIN)},installed:true,enabled:true,source:{path:root}}]}));\n`);
  chmodSync(target, 0o755);
  const claude = join(bin, 'claude');
  writeFileSync(claude, `#!${process.execPath}\nconst root=process.env.FAKE_REMOTE_CLAUDE_ROOT; console.log(JSON.stringify(root?[{id:${JSON.stringify(`${OWN_PLUGIN}@fixture`)},enabled:true,installPath:root}]:[]));\n`);
  chmodSync(claude, 0o755);
}

/**
 * Run the SSH adapter's final shell argument locally and retain its argv for transport assertions. Like ssh, the
 * command starts in its own home (the receipt's directory), never the caller's, so a relative write stays there.
 */
export function writeLoopbackSsh(bin, receipt, { archive } = {}) {
  const target = join(bin, 'ssh');
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const capture = archive ? `cat > ${quote(archive)}\nexec < ${quote(archive)}\n` : '';
  writeFileSync(target, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${quote(receipt)}\n${capture}cd ${quote(dirname(receipt))} || exit 255\nexec bash -c "\${@: -1}"\n`);
  chmodSync(target, 0o755);
}

/** Starts `fleet.sh <args>` like fixture's run, but asynchronously: `stopped` settles when fleet.sh exits, `exited` once its output is complete. */
export function startFleet(f, args, env = {}) {
  const child = spawn('bash', [FLEET, f.orch, ...args], {
    env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SLOT_LOCK_DIR: join(f.root, 'locks'), ...f.bound, ...env },
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  // A command's own child can outlive a stopped slot and hold these pipes: macOS /bin/bash 3.2 forks the last command of
  // `bash -c 'a; b'` where bash 5 execs it, so `close` can trail the exit by the life of that child.
  const stopped = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stderr, stdout })));
  return { child, stopped, exited };
}

/** The macOS system bash (3.2), when this machine has it; the fleet scripts must keep working under it. */
const MAC_BASH = '/bin/bash';
const MAC_BASH_VERSION = process.platform === 'darwin' && existsSync(MAC_BASH)
  ? spawnSync(MAC_BASH, ['-c', 'printf %s "$BASH_VERSION"'], { encoding: 'utf8' }) : null;
export const HAS_MAC_BASH32 = MAC_BASH_VERSION?.status === 0 && MAC_BASH_VERSION.stdout.startsWith('3.');

/** Puts macOS /bin/bash first on the fixture's PATH, so every `bash` and `env bash` in the fleet chain runs 3.2. */
export function pinMacBash(f) {
  symlinkSync(MAC_BASH, join(f.root, 'bin', 'bash'));
}

export async function waitFor(check, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** A PATH whose mkdir answers as Rust coreutils does when another process creates the directory first: exit 0, no line for -v. */
export function lostRaceMkdirPath(root) {
  const bin = join(root, 'lost-race-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'mkdir'), `#!/bin/sh
for last; do :; done
[ -d "$last" ] && exit 0
exec /bin/mkdir "$@"
`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}
