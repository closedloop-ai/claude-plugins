import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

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

test('a fully cached Docker build reports its own image witness', { timeout: 120_000 }, (t) => {
  const probe = runDocker(['info', '--format', '{{.ServerVersion}}']);
  if (probe.error?.code === 'ENOENT') return t.skip('Docker CLI is not installed');
  if (probe.error) throw probe.error;
  if (probe.status !== 0) return t.skip(`Docker daemon is unavailable: ${probe.stderr.trim()}`);

  const context = mkdtempSync(join(tmpdir(), 'vibe-docker-cache-'));
  const project = `vibe-e2e-${randomUUID().replaceAll('-', '')}`;
  const warmTag = `${project}-warm`;
  const cachedTag = `${project}-web`;
  const foreignTag = `${project}-foreign`;
  const createdTags = [];
  t.after(() => {
    try {
      for (const tag of createdTags) docker(['image', 'rm', tag]);
    } finally {
      rmSync(context, { recursive: true, force: true });
    }
  });

  writeFileSync(join(context, 'Dockerfile'), 'FROM scratch\nCOPY message /message\n');
  function build(tag) {
    const built = docker(['build', '--progress=plain', '--tag', tag, context]);
    createdTags.push(tag);
    return built.stdout + built.stderr;
  }

  writeFileSync(join(context, 'message'), project);
  build(warmTag);
  const warm = inspectImage(warmTag);
  const reservation = new Date().toISOString();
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
  assert.notEqual(foreign.id, cached.id);
});
