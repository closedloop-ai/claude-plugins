// watch.sh as a process: its pid record, single-copy lock, heartbeat exit, event wake and owned TERM exit.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { watcherState } from './watcher.mjs';
import { workDir } from './test-support.mjs';
import { lostRaceMkdirPath } from '../../fleet-orchestrator/scripts/fleet-test-support.mjs';

const WATCH = fileURLToPath(new URL('./watch.sh', import.meta.url));

test('watch.sh records its pid at start, and a killed watcher reads as dead', { timeout: 30_000 }, async (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, 'last-snapshot.txt'), 'session local a RUN\n');
  // Its own process group, so killing it also ends the `sleep` it is waiting in.
  const child = spawn('zsh', [WATCH, dir, '600'], { stdio: 'ignore', detached: true });
  const killGroup = () => {
    if (!(child.pid > 1)) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  };
  t.after(killGroup);
  const file = join(dir, 'watcher.json');
  for (let i = 0; i < 100 && !existsSync(file); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.pid, child.pid);
  assert.equal(state.intervalSeconds, 600);
  assert.equal(watcherState(dir).ok, true);
  const exited = new Promise((resolve) => child.on('exit', resolve));
  killGroup();
  await exited;
  assert.equal(watcherState(dir).line, `watcher MISSING(pid ${child.pid} dead)`);
});

test('a second watch.sh on the same work dir is refused while the first runs, and starts once it is gone', { timeout: 30_000 }, async (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, 'last-snapshot.txt'), 'session local a RUN\n');
  const child = spawn('zsh', [WATCH, dir, '600'], { stdio: 'ignore', detached: true });
  const killGroup = () => {
    if (!(child.pid > 1)) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  };
  t.after(killGroup);
  for (let i = 0; i < 100 && !existsSync(join(dir, 'watcher.json')); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  // Detached too, so if it is not refused, killing its group also ends the sleep it would wait in.
  const second = spawn('zsh', [WATCH, dir, '600'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  t.after(() => {
    if (second.pid > 1) {
      try {
        process.kill(-second.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  let stderr = '';
  second.stderr.on('data', (chunk) => { stderr += chunk; });
  const status = await Promise.race([
    new Promise((resolve) => second.on('exit', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('still running'), 5_000)),
  ]);
  assert.equal(status, 3);
  assert.match(stderr, new RegExp(`watcher pid ${child.pid} already runs`));
  assert.match(stderr, new RegExp(`kill-guard\\.mjs own ${child.pid}' and 'kill ${child.pid}' as two steps`));
  assert.match(stderr, /run_in_background\), never with &/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'watcher.json'), 'utf8')).pid, child.pid, 'the refused copy leaves the live watcher record alone');
  const exited = new Promise((resolve) => child.on('exit', resolve));
  killGroup();
  await exited;
  // SIGKILL skips the EXIT trap, so the lock is left behind with a dead pid; the next start takes it over.
  const third = spawn('zsh', [WATCH, dir, '600'], { stdio: 'ignore', detached: true });
  t.after(() => {
    if (third.pid > 1) {
      try {
        process.kill(-third.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  let state = null;
  for (let i = 0; i < 100 && state?.pid !== third.pid; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try { state = JSON.parse(readFileSync(join(dir, 'watcher.json'), 'utf8')); } catch { state = null; }
  }
  assert.equal(state?.pid, third.pid);
});

test('an armed watcher with no change exits with HEARTBEAT after HEARTBEAT_SECONDS (7 quiet hours overnight)', { timeout: 30_000 }, (t) => {
  const dir = workDir(t);
  const snapshot = join(dir, 'fake-snapshot.sh');
  writeFileSync(snapshot, 'print "session local a RUN"\n');
  writeFileSync(join(dir, 'config.env'), 'HEARTBEAT_SECONDS=2\n');
  const run = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, WATCH_SNAPSHOT: snapshot } });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^HEARTBEAT no change for 2s: read every teammate message/m);
  assert.ok(JSON.parse(readFileSync(join(dir, 'watcher.json'), 'utf8')).exitedAt, 'the heartbeat exit is recorded, so watcher.mjs says to re-arm');
});

test('new usage read times do not emit an event when the usage band is unchanged', { timeout: 30_000 }, (t) => {
  const dir = workDir(t);
  const snapshot = join(dir, 'fake-usage-snapshot.sh');
  writeFileSync(snapshot, 'print "session local a RUN"\nprint "codex-usage local under80% ok resets=0 read=$(date -u +%Y-%m-%dT%H:%M:%SZ) source=snapshot"\n');
  writeFileSync(join(dir, 'config.env'), 'HEARTBEAT_SECONDS=2\n');
  const run = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, WATCH_SNAPSHOT: snapshot } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^HEARTBEAT no change for 2s:/m);
  assert.doesNotMatch(run.stdout, /^EVENT$/m);
  assert.match(readFileSync(join(dir, 'last-snapshot.txt'), 'utf8'), /read=\d{4}-\d{2}-\d{2}T/);
});

test('AC-7 AC-8: changing Docker free bytes alone is no event; a machine dropping to LOW or UNREADABLE is', { timeout: 30_000 }, (t) => {
  const dir = workDir(t);
  const snapshot = join(dir, 'fake-disk-snapshot.sh');
  // Each read reports one more free byte, so only the comparison key can keep the line quiet.
  writeFileSync(snapshot, 'n=$(( $(cat ${0:h}/reads 2>/dev/null || print 0) + 1 )); print $n > ${0:h}/reads\n'
    + 'print "session local a RUN"\nprint "docker-disk local $(cat ${0:h}/state) free=$(( 90000000000 + n ))"\n');
  writeFileSync(join(dir, 'state'), 'ok');
  writeFileSync(join(dir, 'config.env'), 'HEARTBEAT_SECONDS=2\n');
  const env = { ...process.env, WATCH_SNAPSHOT: snapshot };
  const quiet = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 20_000, env });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /^HEARTBEAT no change for 2s:/m);
  assert.doesNotMatch(quiet.stdout, /^EVENT$/m);
  for (const state of ['LOW', 'UNREADABLE(no daemon)']) {
    writeFileSync(join(dir, 'state'), state);
    const changed = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 20_000, env });
    assert.equal(changed.status, 0, changed.stderr);
    assert.match(changed.stdout, /^EVENT$/m);
    assert.ok(changed.stdout.split('\n').some((line) => line === (state === "LOW" ? "> docker-disk local LOW" : "> docker-disk local UNREADABLE(no daemon) consecutive=2")), changed.stdout);
  }
});

test('a watcher without SendMessage surfaces a new event file', { timeout: 30_000 }, async (t) => {
  const dir = workDir(t);
  const snapshot = join(dir, 'fake-snapshot.sh');
  writeFileSync(snapshot, 'print "session local a RUN"\n');
  const child = spawn('zsh', [WATCH, dir, '1'], {
    env: { ...process.env, WATCH_SNAPSHOT: snapshot }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  for (let i = 0; i < 100 && !existsSync(join(dir, 'last-snapshot.txt')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  mkdirSync(join(dir, 'events'), { recursive: true });
  writeFileSync(join(dir, 'events', 'green-moved.md'), '# Green moved\n');
  const status = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(status, 0);
  assert.match(stdout, /^EVENT$/m);
  assert.match(stdout, /green-moved\.md/);
});

test("AC-089 review watcher TERM records the owned generation exit", async t => {
  const dir = workDir(t);
  writeFileSync(join(dir, "last-snapshot.txt"), "fixture\n");
  const snapshot = join(dir, "fixture.sh");
  writeFileSync(snapshot, "echo fixture\n");
  const child = spawn("zsh", [WATCH, dir, "1"], {stdio:"ignore", env:{...process.env, WATCH_SNAPSHOT:snapshot}});
  const finished = new Promise(resolve => child.once("close",resolve));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  const file = join(dir,"watcher.json");
  for (let i=0; i<100 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve,50));
  assert.equal(JSON.parse(readFileSync(file,"utf8")).pid,child.pid);
  child.kill("SIGTERM");
  await finished;
  const record = JSON.parse(readFileSync(file,"utf8"));
  assert.equal(record.pid,child.pid);
  assert.ok(Number.isFinite(Date.parse(record.exitedAt)));
  assert.equal(existsSync(join(dir,"watch.lock")),false);
});

test("ISS-15204 bash starts the watcher from its own script directory", (t) => {
  const dir = workDir(t);
  const snapshot = join(dir, "fake-snapshot.sh");
  writeFileSync(snapshot, 'print "session local a RUN"\n');
  writeFileSync(join(dir, "config.env"), "HEARTBEAT_SECONDS=1\n");
  const run = spawnSync("bash", [WATCH, dir, "1"], { encoding: "utf8", timeout: 15_000,
    env: { ...process.env, WATCH_SNAPSHOT: snapshot } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^HEARTBEAT /m);
});

for (const [name, writesPid] of [['is still being taken by another start', true], ['was abandoned', false]]) {
  test(`a lock with no pid yet that ${name} ${writesPid ? 'is left alone' : 'is taken over'}`, { timeout: 30_000 }, async (t) => {
    const dir = workDir(t);
    writeFileSync(join(dir, 'last-snapshot.txt'), 'session local a RUN\n');
    const lock = join(dir, 'watch.lock');
    mkdirSync(lock);
    const child = spawn('zsh', [WATCH, dir, '600'], { stdio: 'ignore', detached: true });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    t.after(() => {
      if (!(child.pid > 1)) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    });
    // The guard file shows the start has begun judging the lock.
    for (let i = 0; i < 100 && !existsSync(`${lock}.guard`); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    if (writesPid) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
      assert.equal(await exited, 3);
      assert.equal(readFileSync(join(lock, 'pid'), 'utf8').trim(), String(process.pid));
      return;
    }
    for (let i = 0; i < 100 && !existsSync(join(dir, 'watcher.json')); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readFileSync(join(lock, 'pid'), 'utf8').trim(), String(child.pid));
  });
}

test('a watch lock that another start created at the same moment is not shared', { timeout: 30_000 }, (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, 'last-snapshot.txt'), 'session local a RUN\n');
  mkdirSync(join(dir, 'watch.lock'));
  writeFileSync(join(dir, 'watch.lock', 'pid'), `${process.pid}\n`);
  const start = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, HEARTBEAT_SECONDS: '1', PATH: lostRaceMkdirPath(dir) } });
  assert.equal(start.status, 3, start.stdout + start.stderr);
  assert.match(start.stderr, new RegExp(`watcher pid ${process.pid} already runs`));
  assert.equal(readFileSync(join(dir, 'watch.lock', 'pid'), 'utf8'), `${process.pid}\n`);
});

test('several starts that find the same dead lock leave exactly one watcher', { timeout: 60_000 }, async (t) => {
  const dir = workDir(t);
  writeFileSync(join(dir, 'last-snapshot.txt'), 'session local a RUN\n');
  mkdirSync(join(dir, 'watch.lock'));
  writeFileSync(join(dir, 'watch.lock', 'pid'), `${spawnSync('true').pid}\n`);
  const starts = Array.from({ length: 6 }, () => spawn('zsh', [WATCH, dir, '600'], { stdio: 'ignore', detached: true }));
  t.after(() => {
    for (const start of starts) {
      if (!(start.pid > 1)) continue;
      try {
        process.kill(-start.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  const refused = [];
  for (const start of starts) start.on('exit', (code) => refused.push(code));
  for (let i = 0; i < 300 && refused.length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(refused, [3, 3, 3, 3, 3]);
});

test('ISS-16226 AC-137 ignores routine churn and alerts on a second disk miss', t => {
  const dir = workDir(t);
  const fixture = join(dir, 'snapshot.sh');
  const report = join(dir, 'events', 'worktree-cleanup.md');
  mkdirSync(join(dir, 'events'));
  writeFileSync(join(dir, 'last-snapshot.txt'), 'docker-disk local ok free=99\n');
  writeFileSync(report, '- local: KEPT finished\n');
  writeFileSync(fixture, `
    n=$(cat "$1/ticks" 2>/dev/null || echo 0)
    echo $(( n + 1 )) > "$1/ticks"
    echo 'docker-disk local UNREADABLE(probe failed)'
    echo 'usage codex local READFAIL last-good=2026-12-26T12:00:00Z'
  `);
  const run = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, WATCH_SNAPSHOT: fixture, HEARTBEAT_SECONDS: '1' } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(dir, 'ticks'), 'utf8'), '2\n');
  assert.match(run.stdout, /^> docker-disk local UNREADABLE/m);
  assert.doesNotMatch(run.stdout, /READFAIL|HEARTBEAT|worktree-cleanup/);
  writeFileSync(report, '- local: CLEANUP-FAILED unreachable\n');
  const failed = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, WATCH_SNAPSHOT: fixture, HEARTBEAT_SECONDS: '1' } });
  assert.equal(failed.status, 0, failed.stderr);
  assert.match(failed.stdout, /^> event worktree-cleanup\.md local: CLEANUP-FAILED unreachable$/m);
  const high = 'codex-usage local HIGH(90%) ok resets=1';
  const worker = 'session local writer RUN';
  rmSync(report);
  writeFileSync(join(dir, 'last-snapshot.txt'), `${high}\n${worker}\n`);
  writeFileSync(fixture, `
    n=$(cat "$1/ticks" 2>/dev/null || echo 0)
    echo $(( n + 1 )) > "$1/ticks"
    if (( n == 0 )); then echo 'codex-usage local ?% unknown resets=0'; else echo '${high}'; fi
    echo '${worker}'
  `);
  writeFileSync(join(dir, 'ticks'), '0\n');
  const stable = spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, WATCH_SNAPSHOT: fixture, HEARTBEAT_SECONDS: '2' } });
  assert.match(stable.stdout, /^HEARTBEAT/m);
  assert.doesNotMatch(stable.stdout, /^EVENT$/m);
  writeFileSync(fixture, `cat "$1/current.txt"\n`);
  const writer = 'session local writer RUN';
  const checkpoint = 'board UNREADY-COMMIT writer 123456';
  writeFileSync(join(dir, 'last-snapshot.txt'), `${writer}\n`);
  writeFileSync(join(dir, 'current.txt'), `${writer}\n${checkpoint}\n`);
  const active = () => spawnSync('zsh', [WATCH, dir, '1'], { encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, WATCH_SNAPSHOT: fixture, HEARTBEAT_SECONDS: '1' } });
  assert.match(active().stdout, /^HEARTBEAT/m);
  writeFileSync(join(dir, 'current.txt'), `session local writer IDLE\n${checkpoint}\n`);
  assert.match(active().stdout, /^> board UNREADY-COMMIT writer 123456$/m);

});
