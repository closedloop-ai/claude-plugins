import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { snapshotFixture } from './snapshot-test-fixture.mjs';
import { PLUGIN_ROOT, writeLoopbackSsh, writeRemoteCodexStub } from '../../fleet-orchestrator/scripts/fleet-test-support.mjs';

const TIMEOUT = { timeout: 60_000 };

function fixture(options) {
  return snapshotFixture({ ...options, inspect(result) {
    assert.equal(result.status, 0, result.stderr);
  } });
}


test('ISS-14476 snapshot excludes retired writer state and exact PR before scheduling watcher events', TIMEOUT, () => {
  const f = fixture({ fleetHome: true });
  writeFileSync(join(f.work, 'board.json'), JSON.stringify({ writers: {
    done: { pr: '42', repo: 'acme/app', retiredAt: '2026-11-20T00:10:00Z', retiredReason: 'verified merge' },
  } }));
  writeFileSync(join(f.work, 'sessions.txt'), 'local done RETIRED\n');
  writeFileSync(join(f.work, 'prs.txt'), 'acme/app 42 done\nacme/app 43 other\n');
  writeFileSync(join(f.work, 'config.env'), 'CLAUDE_USAGE=0\n');
  const snapshot = f.run('ok');
  assert.doesNotMatch(snapshot, /acme\/app#42|^local done |board .* done/m);
  assert.match(snapshot, /^pr acme\/app#43 OPEN/m);
});

test('ISS-14476 the watcher does not wake merely because previously tracked rows retired', TIMEOUT, () => {
  const f = fixture({ fleetHome: true });
  const fake = join(f.root, 'next-snapshot.sh');
  const current = 'pr acme/app#43 OPEN\nsession local active RUN\n';
  writeFileSync(fake, `printf '%s' '${current}'\n`, { mode: 0o700 });
  writeFileSync(join(f.work, 'board.json'), JSON.stringify({ writers: {
    done: { pr: '42', repo: 'acme/app', retiredAt: '2026-11-20T00:10:00Z', retiredReason: 'verified merge' },
  } }));
  const prior = 'session local done active\nboard PUSH-READY-UNKNOWN done\npr acme/app#42 MERGED\n' + current;
  writeFileSync(join(f.work, 'last-snapshot.txt'), prior);
  const watch = fileURLToPath(new URL('./watch.sh', import.meta.url));
  const result = spawnSync('zsh', [watch, f.work, '1'], {
    env: { ...process.env, WATCH_SNAPSHOT: fake, HEARTBEAT_SECONDS: '1' }, encoding: 'utf8', timeout: 8_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^HEARTBEAT/);
  assert.doesNotMatch(result.stdout, /^EVENT/m);
  assert.equal(readFileSync(join(f.work, 'last-snapshot.txt'), 'utf8'), current);
});

const WATCH = fileURLToPath(new URL('./watch.sh', import.meta.url));

for (const mode of ['native awk', 'strict awk stand-in']) {
  // On hosts whose awk accepts newlines in -v, reproduce the macOS parser
  // error at the argv boundary and delegate every valid invocation unchanged.
  const fixture = (t, options) => {
    const f = snapshotFixture({ ...options, inspect: result => assert.equal(result.status, 0, result.stderr) });
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    f.env.HOME = f.root;
    writeFileSync(join(f.bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    if (mode === 'native awk') symlinkSync('/usr/bin/awk', join(f.bin, 'awk'));
    else {
      writeFileSync(join(f.bin, 'awk'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.some((arg, i) => arg === '-v' && args[i + 1]?.includes('\\n'))) {
  console.error('fixture awk: newline in -v');
  process.exit(2);
}
process.exit(require('child_process').spawnSync('/usr/bin/awk', args, { stdio: 'inherit' }).status ?? 2);
`, { mode: 0o755 });
    }
    return f;
  };

  test(`AC-146 ${mode}: one changed line in a multiline baseline`, t => {
    const f = fixture(t);
    const baseline = join(f.work, 'last-snapshot.txt');
    const unchanged = 'docker-disk local ok free=100\nsession local steady RUN\n';
    writeFileSync(baseline, unchanged + 'session local writer RUN\n');
    const snapshot = join(f.root, 'next.sh');
    writeFileSync(snapshot, `print -r -- '${unchanged}session local writer IDLE'\n`);
    const run = spawnSync('zsh', [WATCH, f.work, '1'], {
      env: { ...f.env, WATCH_SNAPSHOT: snapshot, HEARTBEAT_SECONDS: '1' }, encoding: 'utf8', timeout: 8_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split('\n'), ['EVENT', '< session local writer RUN', '> session local writer IDLE']);
    assert.equal(readFileSync(baseline, 'utf8'), unchanged + 'session local writer IDLE\n');
  });

  for (const failure of ['nonzero', 'filter', 'empty filter']) {
    test(`AC-146 ${mode}: ${failure} check preserves the last good snapshot`, t => {
      const f = fixture(t);
      const baseline = join(f.work, 'last-snapshot.txt');
      const original = 'session local writer RUN\ndocker-disk local ok free=100\n';
      writeFileSync(baseline, original);
      const snapshot = join(f.root, 'next.sh');
      const script = failure === 'nonzero' ? 'print partial; exit 2' : "print 'docker-disk local ok free=101'";
      writeFileSync(snapshot, script + '\n');
      if (failure !== 'nonzero') {
        const bin = join(f.root, 'fail');
        mkdirSync(bin);
        writeFileSync(join(bin, 'awk'), `#!/bin/sh\ncase "$*" in *codex*) exit ${failure === 'filter' ? 2 : 0};; esac\nexec /usr/bin/awk "$@"\n`, { mode: 0o755 });
        f.env.PATH = `${bin}:${f.env.PATH}`;
      }
      const run = spawnSync('zsh', [WATCH, f.work, '1'], {
        env: { ...f.env, WATCH_SNAPSHOT: snapshot, HEARTBEAT_SECONDS: '1' }, encoding: 'utf8', timeout: 8_000,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /check failed/);
      assert.match(run.stdout, /^HEARTBEAT/m);
      assert.doesNotMatch(run.stdout, /^EVENT$/m);
      assert.equal(readFileSync(baseline, 'utf8'), original);
    });
  }

  test(`AC-146 ${mode}: a successful empty check clears the previous rows`, t => {
    const f = fixture(t);
    const baseline = join(f.work, 'last-snapshot.txt');
    writeFileSync(baseline, 'session local writer RUN\n');
    const snapshot = join(f.root, 'next.sh');
    writeFileSync(snapshot, 'exit 0\n');
    mkdirSync(join(f.work, 'events'));
    writeFileSync(join(f.work, 'events', 'changed'), 'independent event\n');
    const run = spawnSync('zsh', [WATCH, f.work, '1'], {
      env: { ...f.env, WATCH_SNAPSHOT: snapshot, HEARTBEAT_SECONDS: '1' }, encoding: 'utf8', timeout: 8_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /snapshot check failed/);
    assert.doesNotMatch(readFileSync(baseline, 'utf8'), /session local writer/);
  });

  for (const startup of [false, true]) {
    test(`AC-146 ${mode}: recovery after a failed ${startup ? 'initial' : 'later'} check`, t => {
      const f = fixture(t);
      const baseline = join(f.work, 'last-snapshot.txt');
      const original = 'session local writer RUN\nsession local steady RUN';
      if (!startup) writeFileSync(baseline, original + '\n');
      const snapshot = join(f.root, 'next.sh');
      writeFileSync(snapshot, `
        if [[ ! -f "$1/first" ]]; then touch "$1/first"; exit 2; fi
        if [[ ! -f "$1/second" ]]; then
          touch "$1/second"
          print -r -- '${original}'
        else
          print -r -- 'session local writer IDLE
session local steady RUN'
        fi
      `);
      const run = spawnSync('zsh', [WATCH, f.work, '1'], {
        env: { ...f.env, WATCH_SNAPSHOT: snapshot, HEARTBEAT_SECONDS: '3' }, encoding: 'utf8', timeout: 8_000,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /snapshot check failed/);
      assert.deepEqual(run.stdout.trim().split('\n'), ['EVENT', '< session local writer RUN', '> session local writer IDLE']);
      assert.equal(readFileSync(baseline, 'utf8'), 'session local writer IDLE\nsession local steady RUN\n');
    });
  }

  test(`AC-146 ${mode}: an independent alert still arrives after a failed snapshot`, t => {
    const f = fixture(t);
    const baseline = join(f.work, 'last-snapshot.txt');
    const original = 'session local writer RUN\n';
    writeFileSync(baseline, original);
    const snapshot = join(f.root, 'next.sh');
    mkdirSync(join(f.work, 'events'));
    writeFileSync(join(f.work, 'events', 'worktree-cleanup.md'), '- local: CLEANUP-FAILED unavailable\n');
    writeFileSync(snapshot, 'exit 2\n');
    const run = spawnSync('zsh', [WATCH, f.work, '1'], {
      env: { ...f.env, WATCH_SNAPSHOT: snapshot, HEARTBEAT_SECONDS: '1' }, encoding: 'utf8', timeout: 8_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^> event worktree-cleanup[.]md local: CLEANUP-FAILED unavailable$/m);
    assert.equal(readFileSync(baseline, 'utf8'), original + 'event worktree-cleanup.md local: CLEANUP-FAILED unavailable\n');
  });

  test(`AC-146 ${mode}: retired and finished identities stay out of recovery`, t => {
    const f = fixture(t, { fleetHome: true });
    writeFileSync(join(f.work, 'board.json'), JSON.stringify({ writers: {
      old1: { retiredAt: '2026-11-20T00:10:00.000Z' }, old2: { retiredAt: '2026-11-20T00:10:00.000Z' },
      finished: { status: 'DONE' }, running: { status: 'running' }, remoteRunning: { status: 'running' },
    } }));
    const remote = join(f.root, 'remote');
    mkdirSync(remote);
    const ssh = join(f.bin, 'ssh');
    const transportErrors = join(f.root, 'ssh-errors');
    writeFileSync(transportErrors, '');
    writeLoopbackSsh(f.bin, join(f.root, 'ssh-args'));
    writeFileSync(ssh, readFileSync(ssh, 'utf8').replace('exec bash -c',
      `exec 2>>${JSON.stringify(transportErrors)}\nexec bash -c`));
    chmodSync(ssh, 0o755);
    writeRemoteCodexStub(f.bin, PLUGIN_ROOT);
    writeFileSync(join(f.work, 'sessions.txt'),
      'local old1\nlocal old2\nlocal finished\nlocal running\nremote old1\nremote old2\nremote finished\nremote remoteRunning\n');
    writeFileSync(join(f.work, 'config.env'),
      `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${remote}\nREMOTE_SHELL="bash -c"\nCLAUDE_USAGE=0\n`);
    writeFileSync(join(f.work, 'prs.txt'), '');
    const calls = join(f.root, 'calls');
    // The shipper takes liveness.mjs as its first argument. Only stub the
    // script Node is executing, leaving shipment and archive creation real.
    writeFileSync(join(f.bin, 'node'), `#!/bin/sh
case "\${1##*/}" in
  recover.mjs)
    [ "$2" = --report ] && exit 0
    shift 2
    printf 'recover %s\\n' "$@" >> "${calls}"
    exit 0
    ;;
  liveness.mjs) shift 2; printf '%s active 0\\n' "$@"; exit 0 ;;
esac
exec "${process.execPath}" "$@"
`, { mode: 0o755 });
    f.env.RECOVER = '1';
    const snapshot = f.run('ok');
    const diagnostic = `Snapshot:\n${snapshot}\nLoopback transport stderr:\n${readFileSync(transportErrors, 'utf8')}`;
    assert.equal(readFileSync(calls, 'utf8'), 'recover running\nrecover remoteRunning\n', diagnostic);
    assert.equal(readFileSync(join(f.work, 'live.txt'), 'utf8'), 'local running active 0\nremote remoteRunning active 0\n', diagnostic);
  });
}
