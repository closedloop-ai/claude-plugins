// @vibe-test-reads plugins/vibe/**/*.md
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readAssembled } from './skill-split.mjs';
import "../../../lib/vibe/scripts/test-slot-isolation.mjs";

const read = relative => readAssembled(fileURLToPath(new URL(relative, import.meta.url)));

test('writers verify their work before recording readiness for the board and watcher', () => {
  const writer = read('../../../agents/vibe-change-worker.md');
  const fleet = read('../../fleet-orchestrator/SKILL.md');
  const template = read('../../fleet-orchestrator/references/templates.md');
  const quality = read('../references/quality-loop.md');
  const vibe = read('../SKILL.md');
  const cadence = read('./push-cadence.mjs');
  const commitHelper = read('./commit-worktree.mjs');
  assert.match(writer, /uncommitted.*push-ready/s);
  assert.match(fleet, /`writer --ready <sha>` for the board and watcher[^\n]*`UNREADY-COMMIT`[^\n]*`PUSH-READY-UNKNOWN`/);
  assert.match(template, /--ready.*uncommitted/s);
  assert.doesNotMatch(fleet + template, /checkpoint at least every 45 minutes|review findings.*follow-up commits/);
  assert.doesNotMatch(quality, /writer commits every change that compiles/);
  assert.match(writer, /\bdeclare `--ready <sha>`\s+through the existing board rule \(fleet-orchestrator, Monitoring\)/);
  assert.match(vibe, /extends\s+the fleet-orchestrator push-ready guidance/);
  assert.doesNotMatch(cadence + commitHelper + fleet, /follow-up commits|push a checkpoint|checkpoint is pushed at least every 45 minutes/i);
});

test('criteria audit, rulings, rollout, independent review and verification precede PR creation', () => {
  const handoff = read('../../handoff/SKILL.md');
  const open = handoff.indexOf('It opens the pull request on the already pushed branch');
  for (const gate of ['scripts/criteria-audit.mjs --ticket', 'node scripts/rulings-check.mjs --ticket', 'node scripts/rollout-gate.mjs --worktree']) {
    const index = handoff.indexOf(gate);
    assert.ok(index !== -1 && index < open, `${gate} must run before the PR opens`);
  }
  assert.ok(handoff.indexOf('## 6. Independent integrated review') < open);
  assert.ok(handoff.indexOf('### Running app verification') < open);
  assert.match(handoff.slice(handoff.indexOf('## 9. Hand it over'), open), /uncommitted/);
  const upload = handoff.indexOf('## 7. Upload the last changes');
  const commit = handoff.indexOf('ROOT commits the reviewed deliverable LOCALLY', upload);
  const push = handoff.indexOf('It runs the normal pre-push hook', upload);
  for (const gate of ['### Running app verification', 'scripts/criteria-audit.mjs --ticket', 'node scripts/rulings-check.mjs --ticket',
    'node scripts/rollout-gate.mjs --worktree', 'in `pre-pr` mode', '### Pinned-base Storybook train',
    'Before readiness in step 6, resume the SAME writer', '`scripts/live-ticket-check.mjs` on the private candidate ticket']) {
    const index = handoff.indexOf(gate);
    assert.ok(index >= 0 && index < commit && index < push, `${gate} must accept the dirty candidate before first commit/push`);
  }
  assert.doesNotMatch(handoff, /After step 7 verifies the final publication, dispatch read-only/);
  assert.match(handoff.slice(0, commit), /all CI\s+lanes[\s\S]*exact job shapes[\s\S]*Focused subsets never substitute/i);
  assert.match(handoff.slice(handoff.indexOf('## 8.'), handoff.indexOf('## 9.')), /discovered after publication[\s\S]*new-commit[\s\S]*never amend a pushed/i);
  const monitor = read('../../codex-fleet-monitor/SKILL.md');
  assert.doesNotMatch(monitor, /add the new PR to `prs.txt` and start its review/);
  assert.match(monitor, /observe automatically started checks and reviews/);
});

test('public Claude eval examples always freeze identified inputs in fresh directories', () => {
  const readme = read('../../../README.md');
  const commands = [...readme.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]).filter(code => /claude-eval|claude plugin eval/.test(code));
  assert.equal(commands.length, 2);
  for (const command of commands) {
    assert.doesNotMatch(command, /claude plugin eval\s+\./);
    assert.match(command, /tested-head\.mjs claude-eval/);
    assert.match(command, /mktemp -d/);
    assert.match(command, /--no-publish/);
  }
  assert.match(commands[1], /--tag visual-cues --scaffold --allow-tools Bash Write Edit --model opus --runs 3 -j 4 --no-publish --ablation none/);
});

test('ticket execution keeps failing-first evidence without committing a red checkpoint', () => {
  const execute = read('../../cl-execute/references/implementation-review-pr.md');
  assert.doesNotMatch(execute, /Commit the focused test that fails on the base first/);
  assert.match(execute, /recorded failing run.*uncommitted/s);
  const planning = read('../../cl-execute/references/planning-and-gates.md');
  assert.doesNotMatch(planning, /red-first test that implementation commits before the fix/);
});

test('writer E2E guidance separates dirty local receipts from the clean remote wrapper', () => {
  const writer = read('../../../agents/vibe-change-worker.md');
  const verifier = read('../../../agents/vibe-verify-worker.md');
  const fleet = read('../../fleet-orchestrator/SKILL.md');
  assert.match(writer, /HEAD-only.*prepush/s);
  assert.match(verifier, /e2e-lock\.mjs[\s\S]*--source-hash/);
  assert.match(verifier, /vibe-e2e-results/);
  assert.match(verifier, /`fleet\.sh <orchDir> remote slot heavy <owner> <worktree>[^`]*`[\s\S]*clean/i);
  assert.doesNotMatch(verifier, /external `e2e-slot\.sh`[^\n]*--source-hash/);
  assert.match(fleet, /--source-hash/);
  // The evidence field guide (its `source: "working-tree"` rule) moved from the verifier's prose into the schema tool's --example output.
  assert.match(verifier, /pr-evidence-schema\.mjs --example/);
  assert.match(execFileSync(process.execPath, [fileURLToPath(new URL('../../handoff/scripts/pr-evidence-schema.mjs', import.meta.url)), '--example'], { encoding: 'utf8' }), /working-tree/);
});

test('review and verification precede publication, with explicit commit recovery boundaries', () => {
  const handoff = read('../../handoff/SKILL.md');
  const environment = read('../references/environment.md');
  const review = handoff.indexOf('## 6. Independent integrated review');
  const upload = handoff.indexOf('## 7. Upload the last changes');
  const commit = handoff.indexOf('ROOT commits the reviewed deliverable LOCALLY', upload);
  const push = handoff.indexOf('It runs the normal pre-push hook', upload);
  assert.ok(review < commit && commit < push);
  const recovery = handoff.slice(commit, handoff.indexOf('## 8.'));
  assert.match(recovery, /pre-push hook[\s\S]*fix(?:es)?\s+uncommitted[\s\S]*--amend[\s\S]*unpushed[\s\S]*rerun/i);
  assert.match(recovery, /--prepare-main-sync[\s\S]*fetch(?:es)? fresh `origin\/main`[\s\S]*ordinary merge commit[\s\S]*one extra[\s\S]*not iteration/i);
  assert.match(environment, /root commits the staged merge[\s\S]*one extra[\s\S]*not iteration/i);
  assert.match(environment, /failed pre-push check[\s\S]*still local[\s\S]*After push[\s\S]*immutable[\s\S]*new commit[\s\S]*never an amend[\s\S]*force push/i);
  assert.match(recovery, /Once pushed[\s\S]*immutable[\s\S]*required source fix[\s\S]*new commit[\s\S]*never amend[\s\S]*never force/i);
  const ticketFill = handoff.slice(handoff.indexOf('## 8.'), handoff.indexOf('## 9.'));
  assert.match(ticketFill, /source or\s+criterion mismatch[\s\S]*SAME writer[\s\S]*steps 3 through 7[\s\S]*new commit[\s\S]*never amend[\s\S]*session and ticket[\s\S]*retry/i);
});

test('AC-36 the writer definition carries each of the five ISS-14353 behavior and test-integrity rules', () => {
  const writer = read('../../../agents/vibe-change-worker.md');
  const rules = [
    [/Latch subscribed defaults on open\./, 'opening-value lifecycle'],
    [/Trace named list order to its owner/, 'exact reference-data semantics'],
    [/test fixed values outside options/, 'read-only out-of-options state'],
    [/Before deleting tests, map surviving cases to their owners\./, 'surviving-contract coverage on deletion'],
    [/Isolate storage before and after,\s*exercise separate users and organizations, and perform the action named by each case\./, 'isolated multi-tenant tests that perform their action'],
  ];
  for (const [pattern, name] of rules) assert.match(writer, pattern, name);
});

test("ISS-14915 the guardrails reviewer blocks a source the ticket or a person does not give", () => {
  const reviewer = read('../../../agents/vibe-guardrails-reviewer.md');
  const check = reviewer.slice(reviewer.indexOf('\n15. Rule provenance'), reviewer.indexOf('\n16. ')).replace(/\s+/g, ' ');
  for (const [pattern, name] of [
    [/Read each ticket a changed comment, record or PR body names as a behavior or visual source and quote the words that ask for it; a citation its text does not support is blocking \(`unsupported-citation`\)/, 'an unsupported ticket citation'],
    [/A repair that changes rendered pixels, one made to pass an existing test included, is named in the PR body with a criterion, PRD line or dated operator ruling; a test is never its source/, 'a pixel-changing repair whose only source is a test'],
    [/A frozen story or visual diff called expected without such a source stays unresolved and blocks; a test or an agent's word is not one/, 'an expected row that cites a test'],
  ]) assert.match(check, pattern, name);
});

test("the copy rule and its reviewer exempt the plugin's own tool messages and nothing a product shows", () => {
  const rule = read('../references/guardrails.md').split('## Copy\n')[1].split('\n## ')[0].replace(/\s+/g, ' ');
  assert.match(rule, /messages the plugin's own scripts, hooks, skills and agents print, in the repository that publishes the plugin, are not user-visible words/i);
  assert.match(rule, /Anything a product renders still is/);
  assert.match(rule, /The person is the author of user-visible words\./);
  const reviewer = read('../../../agents/vibe-guardrails-reviewer.md').replace(/\s+/g, ' ');
  assert.match(reviewer, /The plugin's own tool messages, in the repository that publishes it, are not copy \(`guardrails\.md`, "Copy"\)/);
});

test('handoff documents that prepare-main-sync runs in the environment worker\'s exclusive redeploy record action', () => {
  const handoff = read('../../handoff/references/handoff-pr.md');
  assert.match(handoff, /`prepare-main-sync` runs in the environment worker's exclusive\s+`redeploy` record action/);
});
