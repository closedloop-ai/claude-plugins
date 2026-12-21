import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { batchTestResult, criterionRevert } from './cloud-pre-pr-batch.mjs';

const file = 'plugins/vibe/lib/vibe/scripts/owned-docker.mjs';
const test = 'plugins/vibe/lib/vibe/scripts/owned-docker-cache.test.mjs';
const caseName = 'cleanup accepts a witnessed cached Docker image and refuses a replacement tag';
const base = 'fbafdd83a085e647b48ab8ded1aca62d7d9266d7';
const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const head = git(['rev-parse', 'HEAD']);
const run = (path, name) => {
  const args = ['--test', '--test-reporter=tap'];
  if (name) args.push('--test-name-pattern', name);
  const result = spawnSync(process.execPath, [...args, path], { encoding: 'utf8', timeout: 120_000 });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  return batchTestResult('node', {
    exitCode: result.status, stdoutTail: result.stdout, stderrTail: result.stderr,
  }, name);
};

const candidate = run(test);
console.log('VIBE_DOCKER_CANDIDATE', JSON.stringify(candidate));
assert.equal(candidate.outcome, 'pass');
const reverted = criterionRevert({ file, test, case: caseName }, base, head, git, run);
console.log('VIBE_DOCKER_REVERT', JSON.stringify(reverted));
assert.equal(reverted.outcome, 'expected-failure');
assert.match(reverted.failureWindow, /Image tag predates the reservation/);
assert.equal(git(['status', '--porcelain', '--untracked-files=no']), '');
