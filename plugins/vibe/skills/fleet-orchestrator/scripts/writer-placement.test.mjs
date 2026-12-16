import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { CODE_ONLY, fixture as placementFixture, NEEDS_APP } from "./writer-placement-test-fixture.mjs";

bindProviderInProcess(after);

// These established success cases now carry the exact operator input required by the placement boundary.
const operatorRulings = new Map([
  ['a local writer start warns for a cloud-placed ticket until the operator records a reason, which the board shows',
    { ticket: 'ISS-7', quote: 'cloud runner cannot reach the staging database' }],
  ['status lists each writer ticket with its placement and reason',
    { ticket: 'ISS-2', quote: 'operator wants it beside ISS-1' }],
  ['folding a ticket into a writer on the board is assigning it: the same placement check and keep-local rule apply',
    { ticket: 'ISS-2', quote: 'cloud import task_01' }],
]);
const fixture = (t) => placementFixture(t, operatorRulings.get(t.name));

test('a writer start warns until each of its tickets has a placement decision from the check', (t) => {
  const { run, evidence } = fixture(t);
  const unnamed = run('writer', 'w1', '--runtime', 'claude');
  assert.equal(unnamed.status, 0, unnamed.stderr);
  assert.match(unnamed.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: writer w1 names no ticket: pass --tickets <slug,slug>/);
  const undecided = run('writer', 'w1', '--tickets', 'ISS-1', '--runtime', 'claude');
  assert.equal(undecided.status, 0, undecided.stderr);
  assert.match(undecided.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-1: run board\.mjs <orchDir> placement ISS-1 --evidence <file>/);
  assert.match(run('status').stdout, /^PLACEMENT w1 ISS-1 none: no placement decision recorded$/m, 'a warned start shows the missing decision');

  const recorded = run('placement', 'ISS-1', '--evidence', evidence('app', NEEDS_APP));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stdout, /^PLACEMENT ISS-1 local: ticket needs the running app or its status is unknown$/m);
  assert.equal(run('writer', 'w1', '--tickets', 'ISS-1', '--runtime', 'claude').status, 0);
  assert.equal(run('writer', 'w1', '--status', 'building').status, 0, 'an existing row keeps updating without naming its ticket again');

  const added = run('writer', 'w1', '--tickets', 'ISS-1,ISS-2');
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-2/, 'a ticket added to a running writer is checked too');
  assert.doesNotMatch(added.stderr, /ISS-1/);
});

test('a writer start takes its tickets from an open unit naming it', (t) => {
  const { run, evidence } = fixture(t);
  assert.equal(run('unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1').status, 0);
  assert.equal(run('placement', 'ISS-1', '--evidence', evidence('app', NEEDS_APP)).status, 0);
  const partial = run('writer', 'w1');
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-2/);
  assert.equal(run('placement', 'ISS-2', '--evidence', evidence('app2', NEEDS_APP)).status, 0);
  assert.equal(run('writer', 'w1').status, 0);
});

test('a local writer start warns for a cloud-placed ticket until the operator records a reason, which the board shows', (t) => {
  const { run, evidence, page } = fixture(t);
  assert.match(run('placement', 'ISS-7', '--evidence', evidence('cloud', CODE_ONLY)).stdout, /^PLACEMENT ISS-7 cloud: code-only ticket needs neither running app nor local evidence$/m);
  for (const where of ['local', 'remote']) {
    const separate = fixture(t);
    assert.equal(separate.run('placement', 'ISS-7', '--evidence', separate.evidence('cloud', CODE_ONLY)).status, 0);
    const warned = separate.run('writer', `w-${where}`, '--tickets', 'ISS-7', '--where', where, '--repo', 'o/r');
    assert.equal(warned.status, 0, `${where}: ${warned.stderr}`);
    assert.match(warned.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: ISS-7 is placed cloud \(code-only ticket needs neither running app nor local evidence\): dispatch it with \.\.\/vibe\/scripts\/cloud-worker\.mjs, or record the operator's reason with board\.mjs <orchDir> placement ISS-7 --keep-local <reason>/);
  }
  assert.equal(run('placement', 'ISS-7', '--keep-local', ' ').status, 2, 'a blank reason is no reason');
  const unmatched = run('placement', 'ISS-7', '--keep-local', 'unverified reason');
  assert.equal(unmatched.status, 0, unmatched.stderr);
  assert.match(unmatched.stdout, /PLACEMENT ISS-7 cloud:/);
  assertPolicyAdvisory(unmatched.stderr, "PLACEMENT_RULING_UNVERIFIED", /ISS-7 has no matching keep-local ruling/, /cite exact operator words/);
  const kept = run('placement', 'ISS-7', '--keep-local', 'cloud runner cannot reach the staging database');
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(run('writer', 'w1', '--tickets', 'ISS-7', '--where', 'local').status, 0);
  assert.match(page(), /^## Placement\n\n- ISS-7 cloud, kept local: cloud runner cannot reach the staging database \(check: code-only ticket needs neither running app nor local evidence\)$/m);

  assert.equal(run('placement', 'ISS-7', '--evidence', evidence('cloud-again', CODE_ONLY)).status, 0);
  assert.match(run('status').stdout, /^PLACEMENT w1 ISS-7 cloud: code-only ticket needs neither running app nor local evidence$/m, 'new evidence drops a reason given against the old decision');
});

test('the decision comes only from the check over readable evidence', (t) => {
  const { dir, run, evidence } = fixture(t);
  assert.equal(run('placement', 'ISS-3', '--keep-local', 'reason').status, 2, 'no decision yet');
  const unreadable = run('placement', 'ISS-3', '--evidence', path.join(dir, 'missing.json'));
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stderr, /placement evidence .*missing\.json is not readable JSON/);
  assert.equal(run('placement', 'not-a-ticket', '--evidence', evidence('x', CODE_ONLY)).status, 2);
  const request = evidence('request', { ticket: 'ISS-3', placement: CODE_ONLY, criteria: [] });
  assert.match(run('placement', 'ISS-3', '--evidence', request).stdout, /^PLACEMENT ISS-3 cloud:/m, 'a cloud-worker request is read through its placement');
  assert.match(run('placement', 'ISS-4', '--evidence', evidence('local', { codeOnly: true, needsRunningApp: false, localEvidence: ['desktop capture'] })).stdout,
    /^PLACEMENT ISS-4 local: ticket needs local evidence: desktop capture$/m);
  const localKeep = run('placement', 'ISS-4', '--keep-local', 'reason');
  assert.equal(localKeep.status, 2);
  assert.match(localKeep.stderr, /ISS-4 is placed local .*a keep-local reason is only for a cloud decision/);
});

test('status lists each writer ticket with its placement and reason', (t) => {
  const { dir, run, evidence } = fixture(t);
  assert.equal(run('placement', 'ISS-1', '--evidence', evidence('app', NEEDS_APP)).status, 0);
  assert.equal(run('placement', 'ISS-2', '--evidence', evidence('cloud', CODE_ONLY)).status, 0);
  assert.equal(run('placement', 'ISS-2', '--keep-local', 'operator wants it beside ISS-1').status, 0);
  assert.equal(run('writer', 'w1', '--tickets', 'ISS-1,ISS-2').status, 0);
  assert.equal(run('placement', 'ISS-5', '--evidence', evidence('app5', NEEDS_APP)).status, 0);
  assert.equal(run('placement', 'ISS-6', '--evidence', evidence('app6', NEEDS_APP)).status, 0);
  const candidates = evidence('candidates', { tickets: ['ISS-1', 'ISS-2', 'ISS-5', 'ISS-6'].map(slug => ({ slug, repo: 'o/r', files: [slug] })) });
  assert.equal(run('writer', 'w2', '--tickets', 'ISS-5', '--candidates', candidates).status, 0);
  assert.equal(run('unit', 'ISS-5', '--tickets', 'ISS-5,ISS-6', '--writer', 'w2').status, 0, 'a fold after the start');
  const file = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(file, 'utf8'));
  board.writers.legacy = { status: 'started before placements were recorded' };
  board.writers.old = { tickets: ['ISS-9'] };
  writeFileSync(file, JSON.stringify(board));
  const lines = run('status').stdout.split('\n').filter((line) => line.startsWith('PLACEMENT'));
  assert.deepEqual(lines, [
    'PLACEMENT w1 ISS-1 local: ticket needs the running app or its status is unknown',
    'PLACEMENT w1 ISS-2 cloud, kept local: operator wants it beside ISS-1 (check: code-only ticket needs neither running app nor local evidence)',
    'PLACEMENT w2 ISS-5 local: ticket needs the running app or its status is unknown',
    'PLACEMENT w2 ISS-6 local: ticket needs the running app or its status is unknown',
    'PLACEMENT legacy - none: no ticket recorded for this writer',
    'PLACEMENT old ISS-9 none: no placement decision recorded',
  ]);
});

test('folding a ticket into a writer on the board is assigning it: the same placement check and keep-local rule apply', (t) => {
  const { dir, run, evidence } = fixture(t);
  const units = () => JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).units;
  assert.equal(run('placement', 'ISS-1', '--evidence', evidence('app', NEEDS_APP)).status, 0);
  assert.equal(run('writer', 'w1', '--tickets', 'ISS-1', '--where', 'local').status, 0);
  assert.equal(run('unit', 'ISS-1', '--tickets', 'ISS-1', '--writer', 'w1').status, 0);
  assert.equal(run('placement', 'ISS-2', '--evidence', evidence('cloud', CODE_ONLY)).status, 0);
  const cloud = run('unit', 'ISS-1', '--tickets', 'ISS-2');
  assert.equal(cloud.status, 0, cloud.stderr);
  assert.match(cloud.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: ISS-2 is placed cloud \(code-only ticket needs neither running app nor local evidence\): dispatch it with \.\.\/vibe\/scripts\/cloud-worker\.mjs, or record the operator's reason with board\.mjs <orchDir> placement ISS-2 --keep-local <reason>/);
  assert.deepEqual(units()['ISS-1'].tickets, ['ISS-1', 'ISS-2'], 'a warned fold is recorded');
  const undecided = run('unit', 'ISS-1', '--tickets', 'ISS-3');
  assert.equal(undecided.status, 0, undecided.stderr);
  assert.match(undecided.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-3/);
  assert.equal(run('placement', 'ISS-2', '--keep-local', 'cloud import task_01').status, 0);
  assert.equal(run('unit', 'ISS-1', '--tickets', 'ISS-2').status, 0);
  assert.deepEqual(units()['ISS-1'].tickets, ['ISS-1', 'ISS-2', 'ISS-3']);

  assert.equal(run('unit', 'ISS-5', '--tickets', 'ISS-5').status, 0, 'a unit with no writer yet waits for the writer start');
  const candidates = evidence('candidates', { tickets: ['ISS-1', 'ISS-2', 'ISS-3', 'ISS-5', 'ISS-7'].map(slug => ({ slug, repo: 'o/r', files: [slug] })) });
  const moved = run('unit', 'ISS-5', '--writer', 'w1', '--tickets', 'ISS-5', '--candidates', candidates);
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-5/, 'handing a unit to a running writer checks all its tickets');
  assert.equal(run('unit', 'ISS-7', '--tickets', 'ISS-7', '--writer', 'later').status, 0, 'a writer not on the board is checked at its start');
  const later = run('writer', 'later', '--candidates', candidates);
  assert.equal(later.status, 0, later.stderr);
  assert.match(later.stderr, /Warning \[WRITER_PLACEMENT_UNRECORDED\]: no placement decision for ISS-7/);
});

test("a fleet launch records all brief tickets and prints one executable cloud advisory", t => {
  const { dir, run, keep } = fixture(t);
  const brief = path.join(dir, "brief.md");
  writeFileSync(brief, `$vibe ISS-1, ISS-2\nPlacement: ${JSON.stringify(CODE_ONLY)}\nBuild the parser.\n`);
  const cloud = "fleet.sh program cloud session turn runner --runtime codex --prompt-file brief.md";
  const launchArgs = ["writer", "runner", "--where", "local", "--runtime", "codex",
    "--launch-brief", brief, "--cloud-command", cloud, "--status", "running"];
  const launch = run(...launchArgs);
  assert.equal(launch.status, 0, launch.stderr);
  assert.equal(launch.stderr.match(/^Warning \[WRITER_CLOUD_PLACEMENT\]/gm)?.length, 1);
  assert.ok(launch.stderr.includes(cloud));
  assert.match(launch.stderr, /ISS-1 \(code-only .+\), ISS-2 \(code-only .+\)/);
  const board = JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8"));
  assert.deepEqual(board.writers.runner.tickets, ["ISS-1", "ISS-2"]);
  assert.deepEqual(Object.values(board.placements).map(decision => decision.placement), ["cloud", "cloud"]);
  const mismatch = run("status").stdout.split("\n").filter(line => line.startsWith("PLACEMENT-MISMATCH "));
  assert.equal(mismatch.length, 1);
  assert.match(mismatch[0], /^PLACEMENT-MISMATCH runner local: ISS-1 .*ISS-2/);
  const quote = "Use the prepared local checkout for both tickets.";
  assert.equal(keep("ISS-1", quote).status, 0);
  const firstRuling = readFileSync(path.join(dir, "rulings.md"), "utf8");
  assert.equal(keep("ISS-2", quote).status, 0);
  const secondRuling = readFileSync(path.join(dir, "rulings.md"), "utf8");
  writeFileSync(path.join(dir, "rulings.md"), firstRuling + secondRuling);
  const continued = run(...launchArgs);
  assert.equal(continued.status, 0, continued.stderr);
  assert.doesNotMatch(continued.stderr, /WRITER_CLOUD_PLACEMENT/);
  assert.doesNotMatch(run("status").stdout, /PLACEMENT-MISMATCH/);
});

test("the fleet skill declares placement as the writer default and points to the same brief", () => {
  const skill = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /^A writer goes where its placement says\.$/m);
  assert.match(skill, /the same brief with `fleet\.sh <program> cloud session turn/);
  assert.doesNotMatch(skill, /Before assigning a writer, record placement with/);
});
