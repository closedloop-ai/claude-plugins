import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { vibeRoot } from '../../../shared/vibe-install.mjs';
import { commitAt } from './fixtures/e2e-lock-args.mjs';
import { LoadBasis, loadedSkillEvidence } from './loaded-skill.mjs';
import "./test-slot-isolation.mjs";

const CLI = fileURLToPath(new URL('./fixtures/e2e-lock-cli.mjs', import.meta.url));
const HELPERS = fileURLToPath(new URL('../../fleet-orchestrator/scripts/helpers.mjs', import.meta.url));
const CONTAINER = 'd'.repeat(64);
const PROJECT = 'iss15026-qa';

/** A Docker stand-in whose project holds one container once `created` exists, with that file's time as its creation witness. */
function fakeDocker(dir) {
  const docker = path.join(dir, 'docker');
  const created = path.join(dir, 'created');
  writeFileSync(docker, `#!/bin/sh
case "$1 $2" in
  "container ls") [ -f "${created}" ] && echo ${CONTAINER}; exit 0;;
  "volume ls"|"network ls") exit 0;;
  "container inspect") [ -f "${created}" ] || { echo "Error response from daemon: No such container: $3" >&2; exit 1; }
    printf '[{"Id":"%s","Created":"%s","Config":{"Labels":{"com.docker.compose.project":"${PROJECT}"}}}]' "$3" "$(cat "${created}")"; exit 0;;
esac
exit 2
`, { mode: 0o755 });
  return { docker, created };
}

test('ISS-15026 AC-4 an e2e-lock run started for a helper records its Compose project and resources on that helper', (t) => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vibe-helper-run-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orch = path.join(dir, 'orch');
  const worktree = path.join(dir, 'worktree');
  mkdirSync(orch);
  mkdirSync(worktree);
  const head = commitAt(worktree);
  writeFileSync(path.join(orch, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'claude', checkedAt: 'now',
    loadedSkill: loadedSkillEvidence('test', 'claude', vibeRoot(), 'fleet-orchestrator', LoadBasis.HookObserved), harnesses: [] }));
  const { docker, created } = fakeDocker(dir);
  const env = { ...process.env, HOME: dir, VIBE_E2E_DOCKER: docker };
  Reflect.deleteProperty(env, 'VIBE_E2E_FOREIGN_COMPOSE');
  const start = spawnSync(process.execPath, [HELPERS, orch, 'start', 'qa', '--owner', 'writer', '--ticket', 'ISS-15026',
    '--repo', 'closedloop-ai/symphony-alpha', '--pr', '42', '--ending', 'pr-terminal', '--project', PROJECT], { encoding: 'utf8', env });
  assert.equal(start.status, 0, start.stderr);
  const up = `require('node:fs').writeFileSync(${JSON.stringify(created)}, new Date().toISOString())`;
  const lockArgs = ['run', '--head', head, '--lock-dir', path.join(dir, 'lock'), '--ticket', 'ISS-15026'];

  const foreign = spawnSync(process.execPath, [CLI, ...lockArgs, '--helper', 'qa', '--helper-orch', orch, process.execPath, '-e', up],
    { encoding: 'utf8', cwd: worktree, env: { ...env, COMPOSE_PROJECT_NAME: 'someone-else' } });
  assert.notEqual(foreign.status, 0, 'a helper run on another project is refused before it starts');
  assert.match(foreign.stderr, /owns Compose project iss15026-qa, not someone-else/);

  Reflect.deleteProperty(env, 'COMPOSE_PROJECT_NAME');
  const run = spawnSync(process.execPath, [CLI, ...lockArgs, '--helper', 'qa', '--helper-orch', orch, process.execPath, '-e',
    `${up};process.stdout.write(process.env.COMPOSE_PROJECT_NAME)`], { encoding: 'utf8', cwd: worktree, env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, PROJECT, 'the run takes the helper\'s project without the caller naming it');
  assert.doesNotMatch(run.stderr, /HELPER-RESOURCES-NOT-RECORDED/);
  const helper = JSON.parse(readFileSync(path.join(orch, 'helpers.json'), 'utf8')).qa;
  assert.equal(helper.dockerResources.project, PROJECT);
  assert.deepEqual(helper.dockerResources.containers.map((entry) => entry.id), [CONTAINER],
    'the reconcile at PR merge now has the exact identity to remove');

  const missing = spawnSync(process.execPath, [CLI, ...lockArgs, '--helper', 'missing', '--helper-orch', orch, process.execPath, '-e', '0'],
    { encoding: 'utf8', cwd: worktree, env });
  assert.notEqual(missing.status, 0, 'a helper with no recorded project is refused before the run');
  assert.match(missing.stderr, /Helper missing was started without --project/);

  const ledger = JSON.parse(readFileSync(path.join(orch, 'helpers.json'), 'utf8'));
  writeFileSync(path.join(orch, 'helpers.json'), JSON.stringify({ ...ledger, ownerless: { project: PROJECT } }));
  const refused = spawnSync(process.execPath, [CLI, ...lockArgs, '--helper', 'ownerless', '--helper-orch', orch, process.execPath, '-e', '0'],
    { encoding: 'utf8', cwd: worktree, env });
  assert.equal(refused.status, 0, 'the command\'s own result stands');
  assert.match(refused.stderr, /HELPER-RESOURCES-NOT-RECORDED ownerless iss15026-qa: /, 'a record that cannot be made is said');
});
