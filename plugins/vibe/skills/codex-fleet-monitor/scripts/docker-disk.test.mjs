import assert from 'node:assert/strict';
import test from 'node:test';
import { dockerDiskLine } from './docker-disk.mjs';

const measured = (freeBytes) => () => ({ path: '/var/lib/docker', freeBytes, thresholdBytes: 64_000_000_000 });

test('AC-7 AC-8: a machine at or above 80,000,000,000 free bytes is ok; one below it is LOW with the threshold', () => {
  assert.equal(dockerDiskLine('local', measured(80_000_000_000)), 'docker-disk local ok free=80000000000');
  assert.equal(dockerDiskLine('remote', measured(120_500_000_000)), 'docker-disk remote ok free=120500000000');
  assert.equal(dockerDiskLine('local', measured(79_999_999_999)),
    'docker-disk local LOW free=79999999999 threshold=80000000000');
  // Above the 64 GB admission minimum but under 1.25 times it still warns before a run is refused.
  assert.equal(dockerDiskLine('remote', measured(70_000_000_000)),
    'docker-disk remote LOW free=70000000000 threshold=80000000000');
});

test('AC-7 AC-8: an unreadable probe is its own one-line UNREADABLE state, never an omitted line', () => {
  const line = dockerDiskLine('local', () => { throw new Error('docker probe is unreadable: Cannot connect\nto the Docker daemon'); });
  assert.equal(line, 'docker-disk local UNREADABLE(docker probe is unreadable: Cannot connect to the Docker daemon)');
  assert.equal(dockerDiskLine('remote', () => { throw 'gone'; }), 'docker-disk remote UNREADABLE(gone)');
  assert.equal(dockerDiskLine('local', () => ({ path: '/x', freeBytes: Number.NaN })), 'docker-disk local UNREADABLE(free bytes are not a whole number)');
});

test('AC-7: the machine label is only local or remote', () => {
  assert.throws(() => dockerDiskLine('laptop', measured(1)), /machine must be local or remote/);
});
