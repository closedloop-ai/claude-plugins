import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureScratchLease, exportScratchProof, runScratchStack, scratchLeaseTerminal, scratchOverlay } from './scratch-cleanup.mjs';
import { currentMachineId } from '../../vibe/scripts/machine-id.mjs';
import { exportProofSession } from '../../vibe/scripts/session-record.mjs';

const OTHER_MACHINE = 'a'.repeat(64);
const HELPERS = fileURLToPath(new URL('./helpers.mjs', import.meta.url));

/** A lead worktree with an active vibe session record, a clean proof worktree at its commit, and an empty program. */
function carriedLeaseRepo(t, prefix) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const main = path.join(root, 'main');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(main, 'a.txt'), 'a\n');
  git(main, 'add', '.');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'a');
  const lead = path.join(root, 'lead');
  const proof = path.join(root, 'proof');
  git(main, 'worktree', 'add', '-q', '-b', 'vibe/iss-1', lead);
  git(main, 'worktree', 'add', '-q', '-b', 'proof/abc-1', proof);
  writeFileSync(path.join(git(lead, 'rev-parse', '--absolute-git-dir'), 'vibe-session.json'),
    JSON.stringify({ slug: 'iss-1', status: 'active', liveTicket: 'ISS-1', createdAt: '2026-11-30T20:00:00.000Z' }));
  const orchDir = path.join(root, 'program');
  mkdirSync(orchDir);
  return { root, git, main, lead, proof, orchDir };
}

test('scratch overlay labels services, named volumes and networks and refuses local image builds', () => {
  const project = 'vibe-scratch-test';
  const config = { services: { postgres: { image: 'postgres:16' }, seed: { image: 'seed:1' } },
    volumes: { data: { name: project + '_data' } }, networks: { private: { name: project + '_private' } } };
  const overlay = scratchOverlay(config, 'token-one', project);
  assert.equal(overlay.services.postgres.labels['vibe.owner-token'], 'token-one');
  assert.equal(overlay.services.seed.labels['vibe.owner-token'], 'token-one');
  assert.equal(overlay.volumes.data.labels['vibe.owner-token'], 'token-one');
  assert.equal(overlay.networks.private.labels['vibe.owner-token'], 'token-one');
  assert.throws(() => scratchOverlay({ services: { app: { build: '.' } } }, 'token', project), /locally built/);
  assert.throws(() => scratchOverlay({ services: { postgres: { volumes: [{ type: 'volume', target: '/data' }] } } }, 'token', project),
    /named volumes/);
  assert.throws(() => scratchOverlay({ services: { postgres: {} }, volumes: { shared: { external: true } } }, 'token', project),
    /shared/);
  for (const volumes of [{ data: { name: 'production_data' } }, { data: { driver_opts: { type: 'none', device: '/host', o: 'bind' } } }]) {
    assert.throws(() => scratchOverlay({ services: { postgres: {} }, volumes }, 'token', project), /explicit|host-backed/);
  }
  assert.throws(() => scratchOverlay({ services: { postgres: {} }, networks: { default: { name: 'foreign-net' } } }, 'token', project),
    /explicit/);
  for (const service of [{ privileged: true }, { network_mode: 'host' }, { volumes: [{ type: 'bind', source: '/host', target: '/data' }] }]) {
    assert.throws(() => scratchOverlay({ services: { postgres: service } }, 'token', project), /host|privileged/);
  }
});

test('scratch wrapper registers before Docker up and captures exact resources after launch', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vibe-scratch-wrapper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const composeFile = path.join(dir, 'compose.yml');
  writeFileSync(composeFile, 'services:\n  postgres:\n    image: postgres:16\n');
  const calls = [];
  const run = (bin, args) => {
    calls.push([bin, args]);
    if (args.includes('start')) {
      const name = args[3];
      const project = args[args.indexOf('--project') + 1];
      writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ [name]: { project, ownerToken: 'owner-token', expiresAt: '2026-11-04T00:00:00Z' } }));
      return '';
    }
    if (args.includes('config')) {
      const project = args[args.indexOf('--project-name') + 1];
      return JSON.stringify({ services: {
        postgres: { image: 'postgres:16' },
        seed: {
          image: 'pgvector/pgvector:pg16',
          deploy: { resources: { limits: { memory: '2g' } } },
          command: ['postgres', '-c', 'log_checkpoints=on'],
        },
        client: { image: 'example:1', command: ['seed'] },
      },
        volumes: { data: { name: project + '_data' } }, networks: { default: { name: project + '_default' } } });
    }
    if (args.includes('up')) {
      const files = args.flatMap((arg, i) => arg === '-f' ? [args[i + 1]] : []);
      const [snapshot, overlay] = files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
      assert.deepEqual(snapshot.services.postgres, {
        image: 'postgres:16', mem_limit: 4294967296,
        command: ['postgres', '-c', 'shared_buffers=1048576kB', '-c', 'effective_cache_size=3145728kB'],
      });
      assert.equal(snapshot.services.seed.mem_limit, 2147483648);
      assert.equal(snapshot.services.seed.deploy.resources.limits.memory, 2147483648);
      assert.deepEqual(snapshot.services.seed.command, [
        'postgres', '-c', 'log_checkpoints=on', '-c', 'shared_buffers=524288kB', '-c', 'effective_cache_size=1572864kB',
      ]);
      assert.deepEqual(snapshot.services.client, { image: 'example:1', command: ['seed'] });
      assert.equal(overlay.services.postgres.labels['vibe.owner-token'], 'owner-token');
      assert.equal(overlay.volumes.data.labels['vibe.owner-token'], 'owner-token');
      assert.deepEqual(args.slice(-2), ['up', '-d'], 'Compose keeps the labeled containers');
      assert.ok(!args.includes('--rm'));
    }
    return '';
  };
  const result = runScratchStack({ orchDir: dir, name: 'pg', owner: 'writer', ticket: 'ticket-one',
    worktree: dir, ttlSeconds: 600, composeFile }, { run, docker: 'docker' });
  assert.equal(result.ownerToken, 'owner-token');
  const reserved = calls.findIndex(([, args]) => args.includes('start'));
  const up = calls.findIndex(([, args]) => args.includes('up'));
  const captured = calls.findIndex(([, args]) => args.includes('resources'));
  assert.ok(reserved >= 0 && up > reserved && captured > up, 'Docker starts after reservation and before exact capture');
  assert.equal(calls[up][1][1], '--project-name', 'scratch Compose uses the long project option');
  assert.equal(readFileSync(composeFile, 'utf8').includes('postgres:16'), true);
});

test('scratch wrapper launches the private checked Compose snapshot after original replacement', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vibe-scratch-drift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const composeFile = path.join(dir, 'compose.yml');
  writeFileSync(composeFile, 'services:\n  postgres:\n    image: postgres:16\n');
  const calls = [];
  const run = (_bin, args) => {
    calls.push(args);
    if (args.includes('start')) {
      const name = args[3];
      writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ [name]: {
        project: args[args.indexOf('--project') + 1], ownerToken: 'owner-token', expiresAt: '2026-11-04T00:00:00Z' } }));
      return '';
    }
    if (args.includes('config')) {
      writeFileSync(composeFile, 'services:\n  postgres:\n    privileged: true\n');
      return JSON.stringify({ services: { postgres: { image: 'postgres:16' } } });
    }
    if (args.includes('up')) {
      const snapshot = args[args.indexOf('-f') + 1];
      assert.notEqual(snapshot, composeFile);
      assert.deepEqual(JSON.parse(readFileSync(snapshot, 'utf8')), { services: { postgres: {
        image: 'postgres:16', mem_limit: 4294967296,
        command: ['postgres', '-c', 'shared_buffers=1048576kB', '-c', 'effective_cache_size=3145728kB'],
      } } });
    }
    return '';
  };
  runScratchStack({ orchDir: dir, name: 'pg', owner: 'writer', ticket: 'ticket-one',
    worktree: dir, ttlSeconds: 600, composeFile }, { run, docker: 'docker' });
  assert.equal(calls.some((args) => args.includes('up')), true);
});

test('scratch launch keeps its owner record when post-start resource capture fails', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vibe-scratch-capture-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const composeFile = path.join(dir, 'compose.yml');
  writeFileSync(composeFile, 'services:\n  postgres:\n    image: postgres:16\n');
  let started = false;
  const run = (_bin, args) => {
    if (args.includes('start')) {
      const name = args[3];
      writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ [name]: { owner: 'writer', ticket: 'ticket-one',
        project: args[args.indexOf('--project') + 1], ownerToken: 'owner-token', expiresAt: '2026-11-04T00:00:00Z' } }));
      return '';
    }
    if (args.includes('config')) return JSON.stringify({ services: { postgres: { image: 'postgres:16' } } });
    if (args.includes('up')) { started = true; return ''; }
    if (args.includes('resources')) throw new Error('capture unavailable');
    return '';
  };
  assert.throws(() => runScratchStack({ orchDir: dir, name: 'pg', owner: 'writer', ticket: 'ticket-one',
    worktree: dir, ttlSeconds: 600, composeFile }, { run, docker: 'docker' }), /capture unavailable/);
  assert.equal(started, true);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).pg.ownerToken, 'owner-token');
});

/** runScratchStack against a Compose config of `services`; returns the launched snapshot, the resources call and the result or error. */
function launchScratch(t, services) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vibe-scratch-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const composeFile = path.join(dir, 'compose.yml');
  writeFileSync(composeFile, 'services: {}\n');
  const seen = { snapshot: null, resources: null, registered: false };
  const run = (_bin, args) => {
    if (args.includes('start')) {
      seen.registered = true;
      writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ [args[3]]: {
        project: args[args.indexOf('--project') + 1], ownerToken: 'owner-token', expiresAt: '2026-11-04T00:00:00Z' } }));
      return '';
    }
    if (args.includes('config')) return JSON.stringify({ services });
    if (args.includes('up')) seen.snapshot = JSON.parse(readFileSync(args[args.indexOf('-f') + 1], 'utf8'));
    if (args.includes('resources')) seen.resources = args;
    return '';
  };
  try {
    seen.result = runScratchStack({ orchDir: dir, name: 'pg', owner: 'writer', ticket: 'ticket-one', worktree: dir, ttlSeconds: 600, composeFile },
      { run, docker: 'docker' });
  } catch (error) { seen.error = error; }
  return seen;
}

const GIB = 1024 ** 3;
const recordedSettings = (seen) => JSON.parse(seen.resources[seen.resources.indexOf('--postgres-settings') + 1]);

test('scratch Postgres keeps the memory settings its Compose command sets when they fit the limit and derives only the unset one', (t) => {
  const seen = launchScratch(t, {
    bench: { image: 'postgres:16', mem_limit: 4 * GIB, command: ['postgres', '-c', 'shared_buffers=242259', '-c', 'effective_cache_size=484519'] },
    half: { image: 'postgres:16', mem_limit: '4g', command: ['postgres', '-cshared_buffers=1GB'] },
  });
  assert.equal(seen.error, undefined, seen.error?.message);
  assert.deepEqual(seen.snapshot.services.bench.command, ['postgres', '-c', 'shared_buffers=242259', '-c', 'effective_cache_size=484519']);
  assert.deepEqual(seen.snapshot.services.half.command, ['postgres', '-cshared_buffers=1GB', '-c', 'effective_cache_size=3145728kB']);
  assert.deepEqual(seen.result.postgresSettings.bench, { memLimit: 4 * GIB,
    shared_buffers: { value: '242259', bytes: 242259 * 8192, from: 'compose' },
    effective_cache_size: { value: '484519', bytes: 484519 * 8192, from: 'compose' } });
  assert.deepEqual(seen.result.postgresSettings.half.shared_buffers, { value: '1GB', bytes: GIB, from: 'compose' });
  assert.equal(seen.result.postgresSettings.half.effective_cache_size.from, 'derived');
});

test('a scratch shared_buffers that does not fit under the memory limit is refused before the stack starts, naming the setting and the limit', (t) => {
  for (const command of [['postgres', '-c', 'shared_buffers=4GB'], ['postgres', '--shared-buffers=524288'], ['postgres', '-c', 'shared_buffers=5GB'],
    ['postgres', '-c', 'shared_buffers=1GB', '-c', 'shared_buffers=4096MB']]) {
    const seen = launchScratch(t, { db: { image: 'postgres:16', mem_limit: 4 * GIB, command } });
    assert.match(seen.error?.message ?? '', /^Scratch service db sets shared_buffers=\S+ \(\d+ bytes\), which does not fit its memory limit of 4294967296 bytes/, command.join(' '));
    assert.equal(seen.snapshot, null, 'Compose never started the stack');
    assert.equal(seen.registered, false, 'no scratch registration is left to block a retry under the same name');
  }
  const under = launchScratch(t, { db: { image: 'postgres:16', mem_limit: 4 * GIB, command: ['postgres', '-c', 'shared_buffers=4194303kB'] } });
  assert.equal(under.error, undefined, 'one kilobyte under the limit fits');
  assert.deepEqual(under.snapshot.services.db.command, ['postgres', '-c', 'shared_buffers=4194303kB', '-c', 'effective_cache_size=3145728kB']);
});

test('a scratch memory setting this check cannot read is kept as written, recorded with no size and a warning, and the stack starts', (t) => {
  for (const value of ['0x8000', '010', 'lots']) {
    const seen = launchScratch(t, { db: { image: 'postgres:16', mem_limit: 4 * GIB, command: ['postgres', '-c', `shared_buffers=${value}`] } });
    assert.equal(seen.error, undefined, seen.error?.message);
    assert.deepEqual(seen.snapshot.services.db.command, ['postgres', '-c', `shared_buffers=${value}`, '-c', 'effective_cache_size=3145728kB'], value);
    const recorded = seen.result.postgresSettings.db.shared_buffers;
    assert.deepEqual([recorded.value, recorded.bytes, recorded.from], [value, null, 'compose'], value);
    assert.match(recorded.warning, /cannot read; it is kept as written and not checked against the memory limit/, value);
  }
});

test('with no memory settings, scratch Postgres derives both from the limit and records the settings it started with', (t) => {
  const seen = launchScratch(t, { postgres: { image: 'postgres:16' }, client: { image: 'example:1', command: ['seed'] } });
  assert.equal(seen.error, undefined, seen.error?.message);
  assert.deepEqual(seen.snapshot.services.postgres.command, ['postgres', '-c', 'shared_buffers=1048576kB', '-c', 'effective_cache_size=3145728kB']);
  const expected = { postgres: { memLimit: 4 * GIB, shared_buffers: { value: '1048576kB', bytes: GIB, from: 'derived' },
    effective_cache_size: { value: '3145728kB', bytes: 3 * GIB, from: 'derived' } } };
  assert.deepEqual(seen.result.postgresSettings, expected);
  assert.deepEqual(recordedSettings(seen), expected, 'the helper ledger receives the same settings');
});

test('AC-17 AC-19: a heavy-host scratch start for a lease on another host succeeds with the carried lease at the exact commit and is refused without it', (t) => {
  const { git, lead, proof, orchDir } = carriedLeaseRepo(t, 'vibe-scratch-carried-');
  assert.throws(() => exportScratchProof(orchDir, { owner: 'other', ticket: 'ISS-1', worktree: lead }), /machine that holds the live writer lease/);
  const carried = exportScratchProof(orchDir, { owner: 'iss-1', ticket: 'ISS-1', worktree: lead }, { host: os.hostname(), machineId: OTHER_MACHINE });
  assert.deepEqual(carried, { host: os.hostname(), machineId: OTHER_MACHINE, owner: 'iss-1', ticket: 'ISS-1',
    binding: { sessionId: 'iss-1', head: git(lead, 'rev-parse', 'HEAD'), tree: git(lead, 'rev-parse', 'HEAD^{tree}') } });
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1'), /machine that holds the live writer lease/, 'refused without the route');
  assert.deepEqual(captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1', carried), { kind: 'carried', host: os.hostname(), machineId: OTHER_MACHINE,
    head: carried.binding.head, sessionId: 'iss-1', owner: 'iss-1', ticket: 'ISS-1' }, 'two machines with the same hostname can carry a lease');
  assert.throws(() => captureScratchLease(orchDir, 'other', proof, 'ISS-1', carried), /carried lease/, 'another owner');
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-2', carried), /carried lease/, 'another ticket');
  const local = exportScratchProof(orchDir, { owner: 'iss-1', ticket: 'ISS-1', worktree: lead }, { host: 'local-alias' });
  assert.match(currentMachineId(), /^[a-f0-9]{64}$/);
  assert.equal(local.machineId, currentMachineId());
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1', local), /held by this same fleet machine/,
    'another hostname does not make the same machine remote');
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1', { ...carried, machineId: undefined }), /export it again/,
    'a hostname-only proof cannot establish another machine');
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1',
    { ...carried, binding: { ...carried.binding, head: '0'.repeat(40) } }), /exact commit/, 'another commit');
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const earlier = new Date(Date.now() - 1_000).toISOString();
  assert.equal(scratchLeaseTerminal({ writerLease: { kind: 'carried' }, worktree: proof, expiresAt: later }), false,
    'a carried lease is live until the stack TTL ends');
  assert.equal(scratchLeaseTerminal({ writerLease: { kind: 'carried' }, worktree: proof, expiresAt: earlier }), true,
    'after its TTL the heavy host sweep may reclaim the stack');
  assert.equal(scratchLeaseTerminal({ writerLease: { kind: 'carried' }, worktree: proof }), false, 'no TTL, never ended');
});

test('a fleet writer lease names its worktree by either spelling, and another directory or thread, an ended record or a removed one ends it', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vibe-scratch-lease-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, 'checkout');
  mkdirSync(real);
  const link = path.join(root, 'link');
  symlinkSync(real, link);
  const stateDir = path.join(root, 'sessions');
  mkdirSync(stateDir);
  const writer = (record) => writeFileSync(path.join(stateDir, 'w1.json'), JSON.stringify(record));
  const helper = { worktree: real, writerLease: { kind: 'fleet', stateDir, name: 'w1', threadId: 'thread-1' } };
  writer({ cwd: link, threadId: 'thread-1' });
  assert.equal(scratchLeaseTerminal(helper), false, 'the same thread in the same directory, spelled through a symlink, is live');
  writer({ cwd: path.join(root, 'other'), threadId: 'thread-1' });
  assert.equal(scratchLeaseTerminal(helper), true, 'another directory');
  writer({ cwd: link, threadId: 'thread-2' });
  assert.equal(scratchLeaseTerminal(helper), true, 'another thread');
  writer({ cwd: link, threadId: 'thread-1', ended: { reason: 'merged' }, archivedAt: '2026-12-01T00:00:00Z' });
  assert.equal(scratchLeaseTerminal(helper), true, 'ended and archived');
  rmSync(path.join(stateDir, 'w1.json'));
  assert.equal(scratchLeaseTerminal(helper), true, 'its record removed');
});

test('a mid-build lead carries its last commit and tree to a remote scratch start; a lead with no session record is named plainly', (t) => {
  const { root, git, main, lead, proof, orchDir } = carriedLeaseRepo(t, 'vibe-scratch-dirty-');
  const bare = path.join(root, 'bare');
  git(main, 'worktree', 'add', '-q', '-b', 'fleet/iss-2', bare);
  writeFileSync(path.join(lead, 'a.txt'), 'edited mid-build\n');
  writeFileSync(path.join(lead, 'new.txt'), 'untracked\n');
  assert.throws(() => exportProofSession(lead), /clean originating worktree/, 'the handoff proof export still needs a clean lead');
  const carried = exportScratchProof(orchDir, { owner: 'iss-1', ticket: 'ISS-1', worktree: lead }, { host: os.hostname(), machineId: OTHER_MACHINE });
  assert.deepEqual(carried.binding, { sessionId: 'iss-1', head: git(lead, 'rev-parse', 'HEAD'), tree: git(lead, 'rev-parse', 'HEAD^{tree}') },
    'the binding is the last commit and its tree, never the uncommitted edits');
  assert.equal(captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1', carried).head, carried.binding.head);
  writeFileSync(path.join(proof, 'a.txt'), 'edited mid-build\n');
  assert.throws(() => captureScratchLease(orchDir, 'iss-1', proof, 'ISS-1', carried), /changes outside the session's exact tree/,
    'the heavy host still proves the exact committed tree');
  assert.throws(() => exportScratchProof(orchDir, { owner: 'iss-2', ticket: 'ISS-2', worktree: bare }),
    (error) => error.message.includes(`no vibe session record for the lead worktree ${bare}`) && !/ticket differs/.test(error.message));
  assert.throws(() => exportScratchProof(orchDir, { owner: 'iss-1', ticket: 'ISS-9', worktree: lead }), /ticket differs from the originating session/);

  git(proof, 'checkout', '--', 'a.txt');
  const composeFile = path.join(root, 'lane-db.yml');
  writeFileSync(composeFile, 'services:\n  db:\n    image: postgres:16\n    ports: ["127.0.0.1:55461:5432"]\n');
  const dockerCli = path.join(root, 'fixture-docker');
  const inspected = path.join(root, 'inspected-docker');
  writeFileSync(dockerCli, `#!/bin/sh\ncase "$1 $2" in 'container ls'|'volume ls'|'network ls') ;; *) exit 2 ;; esac\nprintf '%s\\n' "$*" >> ${JSON.stringify(inspected)}\n`, { mode: 0o755 });
  const docker = [];
  const run = (bin, args) => {
    if (bin === process.execPath && args.includes('resources')) return '';
    if (bin === process.execPath) return execFileSync(bin, args, {
      encoding: 'utf8', env: { ...process.env, LOCAL_STATE_DIR: path.join(root, 'state'), VIBE_E2E_DOCKER: dockerCli },
    });
    docker.push(args);
    return args.includes('config') ? JSON.stringify({ services: { db: { image: 'postgres:16' } } }) : '';
  };
  const stack = runScratchStack({ orchDir, name: 'lane-db', owner: 'iss-1', ticket: 'ISS-1', worktree: proof, ttlSeconds: 3600,
    composeFile, carriedLease: JSON.stringify(carried) }, { run, docker: 'docker' });
  assert.deepEqual(readFileSync(inspected, 'utf8').trim().split('\n').map(line => line.split(' ').slice(0, 2).join(' ')),
    ['container ls', 'volume ls', 'network ls']);
  assert.ok(docker.some((args) => args.includes('up')), 'the registered lane database starts while the lead is still mid-build');
  const registered = JSON.parse(readFileSync(path.join(orchDir, 'helpers.json'), 'utf8'))['lane-db'];
  assert.equal(registered.project, stack.project);
  assert.equal(registered.writerLease.kind, 'carried');
  assert.equal(registered.writerLease.machineId, OTHER_MACHINE);
  assert.ok(Date.parse(registered.expiresAt) > Date.now(), 'its TTL is recorded, so the cleanup sweep reclaims it');
});

/** A fake Docker engine creates one volume with the launch overlay's labels and records its removal. */
function scratchVolumeFixture(root) {
  const composeFile = path.join(root, 'lane-db.yml');
  writeFileSync(composeFile, 'services:\n  db:\n    image: postgres:16\n');
  // The Docker engine's clock reads a second behind this host's, so the stack's own volume looks older than its lease.
  const engineCreated = new Date(Date.now() - 1_000).toISOString();
  const composedUp = path.join(root, 'compose-up');
  const volumeRemoved = path.join(root, 'volume-removed');
  const volumeInspect = path.join(root, 'volume-inspect.json');
  const present = `[ -f ${JSON.stringify(composedUp)} ] && [ ! -f ${JSON.stringify(volumeRemoved)} ]`;
  const dockerCli = path.join(root, 'fixture-docker');
  writeFileSync(dockerCli, `#!/bin/sh
case "$1 $2" in
  'container ls'|'network ls') exit 0 ;;
  'volume ls') ${present} && echo data; exit 0 ;;
  'volume inspect') ${present} && { cat ${JSON.stringify(volumeInspect)}; exit 0; }; echo 'Error response from daemon: get data: no such volume' >&2; exit 1 ;;
  'volume rm') touch ${JSON.stringify(volumeRemoved)}; echo data; exit 0 ;;
esac
exit 2
`, { mode: 0o755 });
  const env = { ...process.env, HOME: root, LOCAL_STATE_DIR: path.join(root, 'state'), VIBE_E2E_DOCKER: dockerCli };
  const run = (bin, args) => {
    if (bin === process.execPath) return execFileSync(bin, args, { encoding: 'utf8', env });
    if (args.includes('up')) {
      // Compose labels the project volume it creates with the overlay's owner token.
      const overlay = JSON.parse(readFileSync(args[args.lastIndexOf('-f') + 1], 'utf8'));
      writeFileSync(volumeInspect, JSON.stringify([{ Name: 'data', CreatedAt: engineCreated,
        Labels: { 'com.docker.compose.project': args[args.indexOf('--project-name') + 1], ...overlay.volumes.data.labels } }]));
      writeFileSync(composedUp, '');
    }
    return args.includes('config') ? JSON.stringify({ services: { db: { image: 'postgres:16',
      volumes: [{ type: 'volume', source: 'data', target: '/var/lib/postgresql/data' }] } }, volumes: { data: {} } }) : '';
  };
  return { composeFile, engineCreated, volumeRemoved, env, run };
}

test('a stack started with a carried lease is retired by its recorded owner with the matching token, though the engine clock reads its volume as older than its start', (t) => {
  const { root, lead, proof, orchDir } = carriedLeaseRepo(t, 'vibe-scratch-retire-');
  const carried = exportScratchProof(orchDir, { owner: 'iss-1', ticket: 'ISS-1', worktree: lead }, { host: os.hostname(), machineId: OTHER_MACHINE });
  const { composeFile, engineCreated, volumeRemoved, env, run } = scratchVolumeFixture(root);
  const stack = runScratchStack({ orchDir, name: 'lane-db', owner: 'iss-1', ticket: 'ISS-1', worktree: proof, ttlSeconds: 3600,
    composeFile, carriedLease: JSON.stringify(carried) }, { run, docker: 'docker' });
  const record = () => JSON.parse(readFileSync(path.join(orchDir, 'helpers.json'), 'utf8'))['lane-db'];
  assert.equal(record().writerLease.kind, 'carried', 'the stack runs on a lease carried from another fleet machine');
  assert.ok(Date.parse(engineCreated) < Date.parse(record().startedAt), 'the engine reads the volume as created before the lease started');
  assert.deepEqual(record().dockerResources.volumes.map(({ id, created }) => ({ id, created })), [{ id: 'data', created: engineCreated }],
    'its volume is recorded as its own');
  const retired = spawnSync(process.execPath, [HELPERS, orchDir, 'stopped', 'lane-db', '--owner', 'iss-1', '--owner-token', stack.ownerToken],
    { encoding: 'utf8', env });
  assert.equal(retired.status, 0, retired.stdout + retired.stderr);
  assert.ok(record().stoppedAt, 'the recorded owner retired its stack');
  assert.equal(existsSync(volumeRemoved), true, 'its volume was removed');
});

test('a recordless local scratch owner records labeled resources until expiry', (t) => {
  const { root, proof: worktree, orchDir } = carriedLeaseRepo(t, 'vibe-scratch-recordless-');
  const { composeFile, engineCreated, volumeRemoved, env, run } = scratchVolumeFixture(root);
  const name = 'migration-db';
  const owner = 'birch-worker';
  const ticket = 'GARDEN-12';
  const stack = runScratchStack({ orchDir, name, owner, ticket, worktree, ttlSeconds: 600, composeFile }, { run, docker: 'fixture-docker' });
  const ledgerFile = path.join(orchDir, 'helpers.json');
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  const record = ledger[name];
  assert.equal(record.owner, owner);
  assert.equal(record.ticket, ticket);
  assert.deepEqual(record.writerLease, { kind: 'explicit' });
  assert.deepEqual(record.dockerResources.volumes, [
    { id: 'data', created: engineCreated, project: stack.project, ownerToken: stack.ownerToken },
  ]);

  const stopped = () => spawnSync(process.execPath, [HELPERS, orchDir, 'stopped', name], { encoding: 'utf8', env });
  const beforeExpiry = stopped();
  assert.notEqual(beforeExpiry.status, 0);
  assert.match(beforeExpiry.stderr, /elapsed TTL/);
  assert.equal(existsSync(volumeRemoved), false);
  record.expiresAt = engineCreated;
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  const afterExpiry = stopped();
  assert.equal(afterExpiry.status, 0, afterExpiry.stderr);
  assert.equal(existsSync(volumeRemoved), true);

  const missingTicket = spawnSync(process.execPath, [HELPERS, orchDir, 'scratch-run', name,
    '--owner', owner, '--worktree', worktree, '--ttl-seconds', '600', '--compose-file', composeFile], { encoding: 'utf8', env });
  assert.notEqual(missingTicket.status, 0);
  assert.match(missingTicket.stderr, /scratch-run <name> --owner <writer> --ticket <slug>/);
});
