import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fleetConfig, heavyWorkBarred } from './heavy-bar.mjs';

// A flat fleet work dir whose config.env holds `config`.
function home(t, config) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'heavy-bar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'config.env'), config);
  return dir;
}

test('AC-1 AC-2: the fleet config decides the heavy-work bar before the environment, which decides only when the config is silent', (t) => {
  const cases = [
    ['LOCAL_HEAVY_BARRED=0\n', '1', false],
    ['LOCAL_HEAVY_BARRED=1\n', '0', true],
    ['LOCAL_HEAVY_BARRED=1\n', undefined, true],
    ['', '1', true],
    ['', undefined, false],
  ];
  for (const [config, barred, expected] of cases) {
    const env = { FLEET_HOME: home(t, config), HOME: os.tmpdir(), ...(barred === undefined ? {} : { LOCAL_HEAVY_BARRED: barred }) };
    assert.equal(heavyWorkBarred(env), expected, `config ${JSON.stringify(config)} env ${barred}`);
  }
});

test('AC-2: with no fleet program and no chat binding the config is empty', () => {
  assert.deepEqual(fleetConfig({ HOME: os.tmpdir() }), {});
});
