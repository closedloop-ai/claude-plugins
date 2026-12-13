import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { CODE_ONLY, fixture } from "./writer-placement-test-fixture.mjs";

bindProviderInProcess(after);

test('keep-local advisories preserve valid placement and reject unsupported attribution', (t) => {
  const { dir, run, evidence, keep } = fixture(t);
  assert.equal(run('placement', 'ISS-2', '--evidence', evidence('ISS-2', CODE_ONLY)).status, 0);
  const unverified = (result, ticket) => {
    assert.equal(result.status, 0, result.stderr);
    assertPolicyAdvisory(result.stderr, "PLACEMENT_RULING_UNVERIFIED", new RegExp(`${ticket} has no matching keep-local ruling`), /cite exact operator words/);
  };
  unverified(run('placement', 'ISS-2', '--keep-local', 'cloud import task_01'), 'ISS-2');
  for (const ticket of ['ISS-7', 'ISS-8']) assert.equal(run('placement', ticket, '--evidence', evidence(ticket, CODE_ONLY)).status, 0);
  const quote = 'keep this ticket local for the paired workspace';
  unverified(run('placement', 'ISS-7', '--keep-local', quote), 'ISS-7');
  const file = path.join(dir, 'rulings.md');
  writeFileSync(file, `- Ruling 2026-11-19 (orchestrator: ISS-7 checked capacity): "${quote}"\n`);
  const claim = (ticket, words, source) => run('placement', ticket, '--keep-local', words, '--ruling-source', source);
  unverified(claim('ISS-7', quote, '2026-11-19 (orchestrator: ISS-7 checked capacity)'), 'ISS-7');
  assert.equal(keep('ISS-8', quote).status, 0);
  const source = '2026-11-19 (AskUserQuestion: ISS-8 operator placement)';
  unverified(claim('ISS-7', quote, source), 'ISS-7');
  unverified(claim('ISS-8', quote.toUpperCase(), source), 'ISS-8');
  assert.equal(run('writer', 'valid', '--tickets', 'ISS-8').status, 0);
  const conflict = run('placement', 'ISS-8', '--keep-local', quote, '--worktree', dir,
    '--import-request', path.join(dir, 'missing-cloud-request.json'), '--lane-receipt', 'cloud-validate-fixture.json');
  assertPolicyAdvisory(conflict.stderr, "PLACEMENT_EVIDENCE_CONFLICT", /ISS-8 supplied a keep-local request/, /use the verified import/);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Git|session|worktree|ENOENT/i, "the import still checks identity");
  writeFileSync(file, '- No active local exception for this item.\n');
  assert.equal(run('retire', 'valid', '--reason', 'the prior assignment ended').status, 0);
  const stale = run('writer', 'new', '--tickets', 'ISS-8', '--repo', 'fixture/widgets');
  assert.equal(stale.status, 0, stale.stderr);
  assertPolicyAdvisory(stale.stderr, "WRITER_PLACEMENT_UNRECORDED", /ISS-8 is placed cloud.*dispatch it with/, /record the placement with writer-placement\.mjs/);
});
