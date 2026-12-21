import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { remotePluginLookup, writeRemoteCodexStub } from '../../../../vibe/skills/fleet-orchestrator/scripts/fleet-test-support.mjs';
const FLEET_HOME_ENTRY = new URL('./fleet-home.mjs', import.meta.url).href;
// Binding and command tests exercise the real CLI main. Scheduling has its own tests, so do not
// start worker-check.mjs loop here: it would keep writing the program heartbeat during teardown.
const CLI = `import { main } from ${JSON.stringify(FLEET_HOME_ENTRY)};
try { process.exit(main(process.argv.slice(1), process.env, { spawnLoop: () => process.pid })); }
catch (error) { process.stderr.write(error.message + '\\n'); process.exit(2); }`;
// Cases run outside any chat (no harness ids) with a private HOME, so the chat bindings fleet-home.mjs writes
// never reach the real ~/.vibe-hook-scope; a case that tests a chat passes its id in `env`.
export const TEST_HOME = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fleet-home-user-')));
process.on('exit', () => rmSync(TEST_HOME, { recursive: true, force: true }));
export const outsideChat = (env) => {
  const base = { ...process.env, HOME: TEST_HOME };
  Reflect.deleteProperty(base, 'CLAUDE_CODE_SESSION_ID');
  Reflect.deleteProperty(base, 'CODEX_THREAD_ID');
  Reflect.deleteProperty(base, 'FLEET_HOME');
  return { ...base, ...env };
};
export const run = (args, env = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', CLI, '--', ...args],
  { encoding: 'utf8', env: outsideChat(env) });
export const tempRoot = (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fleet-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

export const chatEnv = (chat) => ({ CLAUDE_CODE_SESSION_ID: chat });

/** A loopback fleet home with recorded Node calls and the real shell dispatch path. */
export function remoteHomeFixture(t, pluginRoot) {
  const root = tempRoot(t);
  const home = path.join(root, 'fleet');
  run(['start', 'iss-1', '--shape', 'fleet', '--home', home]);
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs) exec ${JSON.stringify(process.execPath)} "$@";; esac\nprintf "arg:%s\\n" "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'ssh'), '#!/usr/bin/env bash\nexec bash -c "${@: -1}"\n', { mode: 0o755 });
  writeRemoteCodexStub(bin, pluginRoot);
  writeFileSync(path.join(home, 'config.env'), `REMOTE_HOST=box\nREMOTE_FLEET_HOME=${root}/remote\nREMOTE_SHELL="bash -c"\nCODEX_MODEL=m\nCODEX_EFFORT=high\n`);
  const prompt = path.join(home, 'programs', 'iss-1', 'prompts', 'w1-01.md');
  writeFileSync(prompt, '$vibe ISS-1\n');
  const fleet = (...args) => spawnSync('bash', [path.join(pluginRoot, 'skills', 'fleet-orchestrator', 'scripts', 'fleet.sh'), home, ...args], { encoding: 'utf8', env: outsideChat({ PATH: `${bin}:${process.env.PATH}` }) });
  return { root, home, prompt, fleet };
}
