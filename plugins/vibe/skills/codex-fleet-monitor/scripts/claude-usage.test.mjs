import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeUsageLine, parseUsage } from './claude-usage.mjs';
import { readUsageReadings, recordUsageReading, usageStatuses, usageWatchLines } from './usage-state.mjs';

// The real `claude -p "/usage"` lines, as the operator's session printed them.
const REAL = [
  'Current session: 51% used · resets Oct 22 at 12:39pm (America/Chicago)',
  'Current week (all models): 69% used · resets Oct 27 at 9am (America/Chicago)',
].join('\n');

// The real lines of Claude Code 2.1.357, which had no session line at that moment.
const WITH_DAY = [
  'Current week (all models): 4% used · day 4 of 7 · resets Dec 27 at 8am (America/Chicago)',
  'Current week (Fable): 0% used · resets Dec 27 at 8am (America/Chicago)',
].join('\n');

test('parses the session and all-models weekly usage from the real /usage output', () => {
  assert.deepEqual(parseUsage(REAL), {
    session: { used: 51, resets: 'Oct 22 at 12:39pm (America/Chicago)' },
    week: { used: 69, resets: 'Oct 27 at 9am (America/Chicago)' },
  });
  assert.equal(parseUsage('Usage is not available in this mode.'), null);
});

test('ISS-16226 AC-77 reads the percentage and the reset time whatever parts stand between them', () => {
  const week = { used: 4, resets: 'Dec 27 at 8am (America/Chicago)' };
  assert.deepEqual(parseUsage(WITH_DAY), { week }, 'no session line, and a per-model week is never the all-models week');
  assert.deepEqual(parseUsage(WITH_DAY.split('\n').reverse().join('\r\n')), { week });
  assert.equal(parseUsage(WITH_DAY.split('\n')[1]), null, 'only a per-model week');
  assert.deepEqual(parseUsage(WITH_DAY.replace('day 4 of 7', 'day 4 of 7 · on pace')), { week });
  assert.deepEqual(parseUsage(`Current session: 51% used · hour 2 of 5\n${WITH_DAY}`), { session: { used: 51, resets: null }, week });
  assert.equal(claudeUsageLine('local', parseUsage(WITH_DAY), 80), 'claude-usage local session=not-reported week=under80%');
  assert.equal(claudeUsageLine('local', parseUsage(WITH_DAY.replace('4%', '92%')), 80),
    'claude-usage local session=not-reported week=HIGH(90%) resets=Dec_27_at_8am_(America/Chicago)');
});

test('the line uses the Codex bands: one band below the threshold, HIGH with the reset time from it', () => {
  assert.equal(claudeUsageLine('local', parseUsage(REAL), 80), 'claude-usage local session=under80% week=under80%');
  const high = parseUsage(REAL.replace('51%', '86%'));
  assert.equal(claudeUsageLine('local', high, 80), 'claude-usage local session=HIGH(80%) week=under80% resets=Oct_22_at_12:39pm_(America/Chicago)');
  assert.equal(claudeUsageLine('local', parseUsage(REAL.replace('69%', '95%')), 80), 'claude-usage local session=under80% week=HIGH(90%) resets=Oct_27_at_9am_(America/Chicago)');
  assert.equal(claudeUsageLine('local', null), 'claude-usage local unreadable READFAIL');
});

// A saved `/usage` transcript is imported into the Codex app's sidebar as an "Imported session" chat (ISS-13279).
test('the usage probe runs claude without saving a session', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(join(dir, 'args.txt'))}\nprintf '%s\\n' ${JSON.stringify(REAL)}\n`);
  chmodSync(fake, 0o755);
  const script = fileURLToPath(new URL('./claude-usage.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, dir, 'local'], { encoding: 'utf8', env: { ...process.env, HOME: dir, CLAUDE_BIN: fake } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^claude-usage local session=.* read=\S+ source=claude-usage$/);
  // The probe repeats, so it loads no settings and names the small model (ISS-16226 AC-74).
  assert.deepEqual(readFileSync(join(dir, 'args.txt'), 'utf8').trim().split('\n'),
    ['--strict-mcp-config', '--setting-sources', '', '--model', 'haiku', '-p', '--no-session-persistence', '/usage']);
  const persisted = readUsageReadings(dir).find((reading) => reading.runtime === 'claude');
  assert.equal(persisted.runtime, 'claude');
  assert.equal(persisted.source, 'claude-usage');
  assert.ok(Number.isFinite(Date.parse(persisted.readAt)));
});

test('an expired cache reuses one recent success, with the original read time, then reports a repeat failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'claude');
  const cache = join(dir, 'claude-usage.txt');
  const script = fileURLToPath(new URL('./claude-usage.mjs', import.meta.url));
  const run = (timeout) => spawnSync(process.execPath, [script, dir, 'local'], { encoding: 'utf8',
    env: { ...process.env, CLAUDE_BIN: fake, CLAUDE_USAGE_SECONDS: '30', CLAUDE_USAGE_TIMEOUT_SECONDS: timeout ?? '' } });
  const expire = () => utimesSync(cache, new Date(), new Date(Date.now() - 31_000));
  writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' 'Current week (all models): 69% used'\n", { mode: 0o700 });
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /session=not-reported week=under80%/);
  writeFileSync(fake, '#!/bin/sh\nexec sleep 5\n');
  assert.equal(run().stdout, good.stdout, 'the current mtime avoids another probe');
  expire();
  const fallback = run('1');
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, / failed=\S+/);
  assert.equal(fallback.stdout.split(' failed=')[0], good.stdout.trimEnd());
  assert.deepEqual(usageWatchLines(usageStatuses(readUsageReadings(dir))), []);
  expire();
  writeFileSync(fake, '#!/bin/sh\nexit 1\n');
  assert.match(run().stdout, /unreadable READFAIL/);
  assert.match(usageWatchLines(usageStatuses(readUsageReadings(dir)))[0], /READFAIL/);
});

test('a good reading already older than twice the interval cannot mask a failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'claude');
  const cache = join(dir, 'claude-usage.txt');
  const old = new Date(Date.now() - 61_000);
  const line = `claude-usage local session=not-reported week=under80% read=${old.toISOString()} source=cli`;
  recordUsageReading(dir, { runtime: 'claude', machine: 'local', status: 'ok', source: 'cli', readAt: old.toISOString(), line });
  writeFileSync(cache, line);
  utimesSync(cache, old, old);
  writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const script = fileURLToPath(new URL('./claude-usage.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8',
    env: { ...process.env, CLAUDE_BIN: fake, CLAUDE_USAGE_SECONDS: '30' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /unreadable READFAIL/);
});

test('ISS-16226 AC-74 the usage probe loads settings only when the launches without them fail', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'claude');
  const log = join(dir, 'calls.txt');
  const probe = (label, reading = 'session=under80%') => {
    rmSync(log, { force: true });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./claude-usage.mjs', import.meta.url)), dir, label],
      { encoding: 'utf8', env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude'), CLAUDE_BIN: fake } });
    assert.match(result.stdout, new RegExp(`^claude-usage ${label} ${reading} `), result.stderr);
    return readFileSync(log, 'utf8').trim().split('\n').map((line) => [line.includes('--setting-sources'), line.includes('haiku')]);
  };
  const script = (refusal) => writeFileSync(fake,
    `#!/bin/sh\nprintf '%s ' "$@" >> "${log}"\necho >> "${log}"\n${refusal}\ncat "${dir}/usage"\n`, { mode: 0o700 });
  writeFileSync(join(dir, 'usage'), REAL);
  script('');
  assert.deepEqual(probe('first'), [[true, true]]);
  script('case "$*" in *setting-sources*) exit 1;; esac');
  assert.deepEqual(probe('second'), [[true, true], [true, false], [false, false]]);
  script('');
  writeFileSync(join(dir, 'usage'), 'Usage, worded in a way nobody has seen yet');
  assert.deepEqual(probe('unread', 'unreadable READFAIL'), [[true, true]], 'AC-78: an answer that cannot be read is not asked again');
  writeFileSync(join(dir, 'usage'), REAL);
  mkdirSync(join(dir, '.claude'));
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: 'helper' }));
  assert.deepEqual(probe('third'), [[false, false]], 'a setting that decides the sign-in is kept');
});

test('ISS-16226 AC-141 keeps exact weekly usage below HIGH without changing the watch line', async t => {
  const { watchUsageEvents } = await import('./watch-usage-state.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'claude-week-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'usage');
  const script = fileURLToPath(new URL('./claude-usage.mjs', import.meta.url));
  const status = fileURLToPath(new URL('./usage-state.mjs', import.meta.url));
  const probe = (percent, resets = 'Sunday') => {
    rmSync(join(dir, 'claude-usage.txt'), { force: true });
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' 'Current week (all models): ${percent}% used · resets ${resets}'\n`,
      { mode: 0o700 });
    const env = { ...process.env, HOME: dir, CLAUDE_BIN: fake };
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    const report = spawnSync(process.execPath, [status, 'status', dir], { encoding: 'utf8', env });
    assert.match(report.stdout, new RegExp(`week-used=${percent}% week-resets=${resets}`));
    return result.stdout;
  };
  const initial = probe(48);
  const later = probe(58);
  assert.deepEqual(watchUsageEvents(dir, initial.replace("not-reported", "unknown"), later), []);
  assert.match(watchUsageEvents(dir, later, probe(88)).join('\n'), /HIGH\(80%\)/);
  probe(2, 'Next-Sunday');
});
