import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reconcileGeneratedE2E, reserveGeneratedE2E } from './owned-docker.mjs';

function runDocker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000 });
}

function docker(args) {
  const result = runDocker(args);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker ${args.join(' ')}\n${result.stderr}`);
  return result;
}

function inspectImage(tag) {
  const { Id: id, Created: created } = JSON.parse(docker([
    'image', 'inspect', '--format', '{{json .}}', tag,
  ]).stdout);
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(Date.parse(created)), `Docker reported invalid Created: ${created}`);
  return { id, created };
}

test('cleanup accepts a witnessed cached Docker image and refuses a replacement tag', { timeout: 120_000 }, (t) => {
  const probe = runDocker(['info', '--format', '{{.ServerVersion}}']);
  if (probe.error?.code === 'ENOENT') return t.skip('Docker CLI is not installed');
  if (probe.error) throw probe.error;
  if (probe.status !== 0) return t.skip(`Docker daemon is unavailable: ${probe.stderr.trim()}`);

  const directory = mkdtempSync(join(tmpdir(), 'vibe-docker-cache-'));
  const context = join(directory, 'build');
  mkdirSync(context);
  const token = randomUUID().replaceAll('-', '');
  const project = `vibe-e2e-${token}`;
  const warmTag = `vibe-cache-${token}-warm`;
  const cachedTag = `${project}-web`;
  const foreignTag = `${project}-foreign`;
  const createdTags = new Set();
  t.after(() => {
    try {
      for (const tag of createdTags) docker(['image', 'rm', tag]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  writeFileSync(join(context, 'Dockerfile'), 'FROM scratch\nCOPY message /message\n');
  function build(tag) {
    const built = docker(['build', '--progress=plain', '--tag', tag, context]);
    createdTags.add(tag);
    return built.stdout + built.stderr;
  }

  writeFileSync(join(context, 'message'), project);
  build(warmTag);
  const warm = inspectImage(warmTag);
  const reservation = new Date().toISOString();
  const options = { run: runDocker };
  const record = reserveGeneratedE2E({
    token, project, owner: { identity: 'fixture owner', token }, startedAt: reservation,
    plannedTags: [cachedTag], file: join(directory, 'reservation.json'),
  }, options);
  const output = build(cachedTag);
  const cached = inspectImage(cachedTag);

  writeFileSync(join(context, 'message'), `${project}-unrelated`);
  build(foreignTag);
  const foreign = inspectImage(foreignTag);
  const copyWasCached = /^(#\d+) \[[^\]]+\] COPY message \/message\s*\n\1 CACHED\b/m.test(output);
  const predatesReservation = Date.parse(cached.created) < Date.parse(reservation);
  t.diagnostic(`VIBE_DOCKER_CACHE ${JSON.stringify({
    reservation, warm, cached, foreign, copyWasCached, predatesReservation,
  })}`);
  assert.ok(copyWasCached, `Docker did not report a cache hit on COPY:\n${output}`);
  assert.ok(predatesReservation, 'the cached image must exercise the older creation time');
  assert.notEqual(foreign.id, cached.id);

  docker(['image', 'rm', warmTag]);
  createdTags.delete(warmTag);
  assert.throws(() => reconcileGeneratedE2E(record, options), /Image tag predates the reservation/);
  record.observedImages = [{ tag: cachedTag, ...cached, success: true }];

  const savedTag = `${project}-saved`;
  docker(['image', 'tag', cachedTag, savedTag]);
  createdTags.add(savedTag);
  docker(['image', 'tag', foreignTag, cachedTag]);
  try {
    assert.throws(() => reconcileGeneratedE2E(record, options), /Built image tag changed its wave witness/);
    assert.deepEqual(inspectImage(cachedTag), foreign);
  } finally {
    docker(['image', 'tag', savedTag, cachedTag]);
    docker(['image', 'rm', savedTag]);
    createdTags.delete(savedTag);
  }

  const result = reconcileGeneratedE2E(record, options);
  createdTags.delete(cachedTag);
  assert.deepEqual(result.removed, [{ kind: 'image-tag', id: cachedTag }]);
  assert.deepEqual(inspectImage(foreignTag), foreign);
});
