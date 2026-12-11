import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, remoteConfig, TIMEOUT, waitFor } from './fleet-test-support.mjs';

function setup(t) {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const shim = join(f.root, 'bin', 'node');
  writeFileSync(shim, readFileSync(shim, 'utf8').replace('#!/usr/bin/env bash\n',
    `#!/usr/bin/env bash\nif [[ "$1" == *slot-run.mjs ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\n`));
  const work = join(f.root, 'target work');
  mkdirSync(work);
  return { ...f, work, lock: join(f.root, 'locks', 'heavy-1.lock') };
}

function start(f, host, ...payload) {
  const start = f.run([host, 'slot', 'heavy', 'writer', f.work, '--detach', ...payload], { SLOT_LOCK_POLL_SECONDS: '1' });
  assert.equal(start.status, 0, start.stdout + start.stderr);
  const id = start.stdout.trim();
  assert.match(id, /^[a-f0-9-]{36}$/);
  return id;
}

function poll(f, host, id) {
  const peek = f.run([host, 'slot-status', id]);
  assert.equal(peek.status, 0, peek.stdout + peek.stderr);
  const [json, holder] = peek.stdout.trimEnd().split('\n');
  return { ...JSON.parse(json), holder };
}

test('a failed SSH poll leaves the detached remote run and heavy slot running', TIMEOUT, async (t) => {
  const f = setup(t);
  const release = join(f.root, 'release');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'REMOTE_HEAVY_SLOTS=1\n'));
  const ssh = join(f.root, 'bin', 'ssh');
  writeFileSync(ssh, readFileSync(ssh, 'utf8').replace('#!/usr/bin/env bash\n',
    '#!/usr/bin/env bash\nif [ "${DROP_TEST_POLL:-}" = 1 ]; then exit 255; fi\n'));
  const id = start(f, 'remote', 'sh', '-c', 'echo started; for n in $(seq 1 150); do [ ! -e "$1" ] || break; sleep 0.1; done; echo finished; exit 7', 'run', release);
  try {
    await waitFor(() => {
      const state = poll(f, 'remote', id);
      assert.notEqual(state.status, 'finished', state.logTail);
      return /^started$/m.test(state.logTail);
    }, 5000);
    assert.equal(f.run(['remote', 'slot-status', id], { DROP_TEST_POLL: '1' }).status, 255);
    assert.match(poll(f, 'remote', id).holder, /^writer pid /);
    assert.equal(existsSync(f.lock), true);
  } finally {
    writeFileSync(release, '');
  }
  await waitFor(() => poll(f, 'remote', id).status === 'finished', 5000);
  const finished = poll(f, 'remote', id);
  assert.equal(finished.exitCode, 7);
  assert.match(finished.logTail, /started[\s\S]*finished/);
  assert.equal(existsSync(f.lock), false);
});

test('local heavy admission waits outside the calling turn and runs after the load drops', TIMEOUT, async (t) => {
  const f = setup(t);
  const load = join(f.root, 'load');
  writeFileSync(load, '40');
  writeFileSync(join(f.root, 'bin', 'cut'), `#!/bin/sh\ncat "${load}"\n`);
  writeFileSync(join(f.root, 'bin', 'sysctl'), `#!/bin/sh\nprintf '{ %s 0 0 }\\n' "$(cat "${load}")"\n`);
  const id = start(f, 'local', 'printf', 'admitted');
  try {
    await waitFor(() => poll(f, 'local', id).logTail.includes('hard ceiling'), 5000);
    assert.equal(poll(f, 'local', id).status, 'running');
    assert.equal(existsSync(f.lock), false);
  } finally {
    writeFileSync(load, '0');
  }
  await waitFor(() => poll(f, 'local', id).status === 'finished', 5000);
  const finished = poll(f, 'local', id);
  assert.equal(finished.exitCode, 0, finished.logTail);
  assert.match(finished.logTail, /admitted/);
  assert.equal(existsSync(f.lock), false);
});
