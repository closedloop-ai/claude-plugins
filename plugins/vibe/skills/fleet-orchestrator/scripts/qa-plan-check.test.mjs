import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { missingRolloutCheckpoints, checkpoints, verdict } from './qa-plan-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const record = (sections) => sections.map(([id, routing]) => `### ${id}: title\n\n- Risk / requirement: AC-1\n${routing === null ? '' : `- Routing (\`AGENT_VERIFIED\` with its evidence, or the reason this checkpoint needs a human): ${routing}\n`}- Expected: x\n`).join('\n');

test('agent-verified and e2e-covered checkpoints are the agent\'s; a human one needs a reason no agent can cover', () => {
  const found = checkpoints(record([
    ['C1', 'AGENT_VERIFIED: DOM read on head abc'],
    ['C2', '`E2E_COVERED` by the move spec'],
    ['C3', 'needs a real device: trackpad scroll feel on the tree grid'],
    ['C4', 'screen reader announcement order (VoiceOver)'],
    ['C5', 'visual: whether the drag chip looks right'],
    ['C6', 'the operator should take a look'],
    ['C7', null],
    ['C8', 'the layout looks and feels right'],
  ]));
  assert.deepEqual(found.map((checkpoint) => [checkpoint.id, verdict(checkpoint).kind]), [
    ['C1', 'agent'],
    ['C2', 'agent'],
    ['C3', 'human'],
    ['C4', 'human'],
    ['C5', 'unverified'],
    ['C6', 'unverified'],
    ['C7', 'unverified'],
    ['C8', 'unverified'],
  ]);
  assert.match(verdict(found[4]).why, /compare its screenshot with the saved reference/);
});

test('the command reports all unverified checkpoints and continues with the agent-covered ones', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qa-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = path.join(dir, 'qa.md');
  writeFileSync(plan, record([["C1", "AGENT_VERIFIED: compared with the reference"],
    ["C2", "whether the spacing looks right"], ["C3", "ask someone"], ["C4", ""], ["C5", "real device"]]));
  const unverified = spawnSync(process.execPath, [path.join(HERE, "qa-plan-check.mjs"), "--plan", plan], { cwd: dir, env: { ...process.env, HOME: dir }, encoding: "utf8" });
  // ISS-15850: missing routing is reported without stopping the QA workflow.
  assert.equal(unverified.status, 0, unverified.stderr);
  for (const finding of [/C2: a visual judgment/, /C3: no reason an agent cannot cover/, /C4: no Routing line/]) {
    assertPolicyAdvisory(unverified.stderr, "QA_ROUTING_UNVERIFIED", finding, /record agent evidence or the human-only reason/);
  }
  assert.match(unverified.stdout, /^HUMAN C5: real device/m);
  assert.match(unverified.stdout, /human checkpoints: 1, unverified: 3/);
  writeFileSync(plan, record([['C1', 'AGENT_VERIFIED: capture compared with the reference']]));
  const clean = spawnSync(process.execPath, [path.join(HERE, 'qa-plan-check.mjs'), '--plan', plan], { encoding: 'utf8' });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout, 'human checkpoints: 0, unverified: 0\n');
});

test('every rollout, flag and rollback requirement is a cited QA checkpoint (a skipped PRD rollout gate)', () => {
  const ticket = '- Acceptance criteria:\n  - [ ] The new list renders behind the closed-by-default flag\n  - [ ] The legacy list stays as the rollback path\n  - [ ] Rows sort by updated time\n';
  const prd = '## Rollout\n\n- Staged cohort rollout with stop conditions\n';
  const plan = '### Q1: Flag off shows the legacy list\n- Criterion: AC-1\n- Routing: AGENT_VERIFIED\n';
  assert.deepEqual(missingRolloutCheckpoints(plan, ticket, prd).map(({ id }) => id), ['AC-2', 'PRD-1']);
  assert.deepEqual(missingRolloutCheckpoints(`${plan}### Q2: Rollback\n- Criterion: AC-2\n### Q3: Cohorts\n- Criterion: PRD-1\n`, ticket, prd), []);
});
