import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { lastMessages, loadState, nextState, ORCHESTRATOR_PROVENANCE, parseCli, run, saveState } from './codex-session.mjs';
import { localPlanPaths } from '../../vibe/scripts/local-plans.mjs';
import { FLEET_SECTION_NAME, WORKER_THREAD_SOURCE } from '../../codex-fleet-monitor/scripts/thread-sidebar.mjs';
import { endClient, isolateSessionTests, linkedVibeWorktreeFixture, stubClient, workDir } from "./codex-session-test-support.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";


isolateSessionTests();

// A writer recorded its parent orchestrator's capacity stop as a human ruling (2026-10-26); every turn and steer
// this client sends says who it is from.
const SENT = `$vibe resume the session for the ticket.\nProvider: none\n\n${ORCHESTRATOR_PROVENANCE}`;

/** An App Server with no "Fleet workers" section yet. */
const SIDEBAR = {
  'thread/name/set': {},
  'threadSection/list': { data: [{ id: 'S-pinned', name: 'Pinned' }], nextCursor: null },
  'threadSection/create': { section: { id: 'S-new', name: FLEET_SECTION_NAME } },
  'thread/section/move': {},
};

test('the fleet CLI refuses a sessionless saved thread before connecting to App Server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-session-cli-'));
  execFileSync('git', ['init', '-q', '-b', 'vibe/example', dir]);
  const prompt = join(dir, 'prompt.md');
  writeFileSync(prompt, '$vibe build this request\nProvider: none\n');
  saveState(join(dir, 'state'), 'writer', { threadId: 'thread-1', cwd: dir, turns: [] });
  const result = spawnSync(process.execPath, [new URL('./codex-session.mjs', import.meta.url).pathname,
    'turn', join(dir, 'state'), 'writer', '--prompt-file', prompt], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no vibe session record/);
});

test('parseCli reads each command and its options', () => {
  assert.deepEqual(parseCli(['turn', 'state', 'w1', '--prompt-file', 'p.md', '--cwd', 'wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high', '--sandbox', 'workspace-write']), {
    command: 'turn', stateDir: 'state', name: 'w1', promptFile: 'p.md', cwd: resolve('wt'), ticket: 'ISS-1',
    reason: undefined, incident: undefined, model: 'm', effort: 'high', sandbox: 'workspace-write', count: 1,
  });
  assert.equal(parseCli(['end', 'state', 'w1', '--reason', 'merged']).reason, 'merged');
  assert.equal(parseCli(['steer', 'state', 'w1', '--prompt-file', 'p.md']).command, 'steer');
  assert.equal(parseCli(['last', 'state', 'w1', '--count', '3']).count, 3);
  assert.equal(parseCli(['last', 'state', 'w1']).count, 1);
  assert.equal(parseCli(['fresh', 'state', 'w1', '--prompt-file', 'p.md', '--ticket', 'ISS-2']).ticket, 'ISS-2');
});

test('parseCli rejects bad commands, names and option combinations', () => {
  const rejects = (argv, pattern) => assert.throws(() => parseCli(argv), pattern);
  rejects(['start', 'state', 'w1'], /command must be one of/);
  rejects(['turn', 'state'], /expected <stateDir> <name>/);
  rejects(['last', 'state', 'w1', 'extra'], /expected <stateDir> <name>/);
  rejects(['last', 'state', '../w1'], /name must be/);
  rejects(['turn', 'state', 'w1'], /turn needs --prompt-file/);
  rejects(['steer', 'state', 'w1'], /steer needs --prompt-file/);
  rejects(['steer', 'state', 'w1', '--prompt-file', 'p', '--cwd', 'x'], /--cwd applies to turn only/);
  rejects(['last', 'state', 'w1', '--effort', 'high'], /--effort applies to turn only/);
  rejects(['turn', 'state', 'w1', '--prompt-file', 'p', '--count', '2'], /--count applies to last only/);
  rejects(['turn', 'state', 'w1', '--prompt-file', 'p', '--effort', 'very high'], /effort must be/);
  rejects(['turn', 'state', 'w1', '--prompt-file', 'p', '--sandbox', 'open'], /sandbox must be one of/);
  rejects(['last', 'state', 'w1', '--count', '0'], /count must be a positive integer/);
  rejects(['last', 'state', 'w1', '--count', '1.5'], /count must be a positive integer/);
  rejects(['last', 'state', 'w1', '--fleet-context', '{"program":"example","remoteHost":"box"}'], /--fleet-context applies to turn, steer and fresh only/);
  rejects(['last', 'state', 'w1', '--bogus'], /Unknown option/);
  rejects(['steer', 'state', 'w1', '--prompt-file', 'p', '--ticket', 'ISS-1'], /--ticket applies to turn and fresh only/);
  rejects(['end', 'state', 'w1'], /end needs --reason stopped\|merged/);
  rejects(['end', 'state', 'w1', '--reason', 'done'], /end needs --reason/);
  rejects(['end', 'state', 'w1', '--reason', 'merged', '--prompt-file', 'p'], /--prompt-file applies to turn, steer and fresh only/);
  rejects(['turn', 'state', 'w1', '--prompt-file', 'p', '--reason', 'merged'], /--reason applies to end only/);
});

test('state files round trip, are absent until saved, and must name a thread and cwd', () => {
  const { dir } = workDir();
  const stateDir = join(dir, 'sessions');
  assert.equal(loadState(stateDir, 'w1'), null);
  const state = { threadId: 'T1', cwd: '/wt', effort: 'high', turns: [] };
  saveState(stateDir, 'w1', state);
  assert.deepEqual(loadState(stateDir, 'w1'), state);
  assert.deepEqual(readdirSync(stateDir), ['w1.json']);
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ cwd: '/wt' }));
  assert.throws(() => loadState(dir, 'bad'), /has no threadId and cwd/);
});

test('nextState binds a session to its first cwd and keeps model and effort between turns', () => {
  assert.throws(() => nextState(null, { effort: 'high' }), /a new session needs --cwd/);
  assert.throws(() => nextState(null, { cwd: '/wt', ticket: 'ISS-1' }), /a new session needs --effort/);
  assert.throws(() => nextState(null, { cwd: '/wt', ticket: 'ISS-1', effort: 'high' }), /a new session needs --model/);
  assert.deepEqual(nextState(null, { cwd: '/wt', ticket: 'ISS-1', model: 'm1', effort: 'high' }), {
    threadId: undefined, cwd: '/wt', model: 'm1', effort: 'high', sandbox: undefined, turns: [], ticket: 'ISS-1',
  });
  assert.equal(nextState({ threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', turns: [] }, { ticket: 'ISS-2' }).ticket, 'ISS-2');
  // A single-use run, or an older caller, has no ticket; the session still starts.
  assert.deepEqual(nextState(null, { cwd: '/wt', model: 'm1', effort: 'high' }), {
    threadId: undefined, cwd: '/wt', model: 'm1', effort: 'high', sandbox: undefined, turns: [],
  });
  const saved = { threadId: 'T1', cwd: '/wt', model: 'm1', effort: 'medium', sandbox: 'workspace-write', turns: [{ turnId: 'u1' }] };
  assert.deepEqual(nextState(saved, { cwd: '/wt' }), saved);
  assert.equal(nextState(saved, { model: 'm2' }).model, 'm2');
  assert.throws(() => nextState(saved, { cwd: '/other' }), /bound to \/wt/);
});

test('turn on a new session starts a thread, names it, moves it into Fleet workers, starts the turn and saves the state', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': { turn: { id: 'U1' } } });
  const line = await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']));
  assert.equal(line, 'w1 turn T1 U1');
  assert.deepEqual(client.calls, [
    { method: 'thread/start', params: { cwd: '/wt', model: 'm', approvalPolicy: 'never', threadSource: WORKER_THREAD_SOURCE } },
    { method: 'thread/name/set', params: { threadId: 'T1', name: 'w1 · ISS-1' } },
    { method: 'threadSection/list', params: {} },
    { method: 'threadSection/create', params: { name: FLEET_SECTION_NAME } },
    { method: 'thread/section/move', params: { threadId: 'T1', sectionId: 'S-new' } },
    {
      method: 'turn/start',
      params: {
        threadId: 'T1', input: [{ type: 'text', text: SENT, text_elements: [] }],
        cwd: '/wt', model: 'm', effort: 'high', approvalPolicy: 'never',
      },
    },
  ]);
  const saved = JSON.parse(readFileSync(join(dir, 'w1.json'), 'utf8'));
  assert.equal(saved.loadedSkill.actorId, 'T1');
  assert.equal(saved.loadedSkill.skill, 'vibe');
  // PR #371 review: spawn-time evidence is the installed definition, never claimed as an observed read.
  assert.deepEqual([saved.loadedSkill.runtime, saved.loadedSkill.basis], ['codex', 'installed-at-spawn']);
  delete saved.loadedSkill;
  assert.deepEqual(saved, {
    threadId: 'T1', cwd: '/wt', model: 'm', effort: 'high', turns: [{ turnId: 'U1', kind: 'turn', promptFile }], ticket: 'ISS-1',
  });
});

test('AC-3: turn on a saved session resumes its thread with the saved options', async () => {
  const { dir, promptFile } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', effort: 'medium', sandbox: 'danger-full-access', turns: [] });
  const client = stubClient({ 'thread/resume': {}, 'turn/start': { turn: { id: 'U2' } } });
  assert.equal(await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile])), 'w1 turn T1 U2');
  assert.deepEqual(client.calls[0], {
    method: 'thread/resume',
    params: { threadId: 'T1', cwd: '/wt', sandbox: 'danger-full-access', approvalPolicy: 'never' },
  });
  assert.equal(client.calls[1].params.effort, 'medium');
  assert.deepEqual(client.calls[1].params.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(loadState(dir, 'w1').turns.length, 1);
});

test('fleet turns keep the bound plan and advance only after its current phase is checked off', async (t) => {
  const { dir, worktree, record, recordPath } = linkedVibeWorktreeFixture(t);
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, '$vibe resume the session for the ticket.\nProvider: none\n');
  writeFileSync(recordPath, JSON.stringify(record));
  const paths = localPlanPaths(worktree, { requestId: '01-plan' });
  mkdirSync(paths.plans, { recursive: true });
  const plan = '# Implementation Plan: Example\n\n## Tasks\n\n### Phase 1: Prepare\n\n- [x] **T-1.1**: Prepare\n\n' +
    '### Phase 2: Deliver\n\n- [ ] **T-2.1**: Deliver\n\n### Phase 3: Verify\n\n- [ ] **T-3.1**: Verify\n';
  writeFileSync(paths.plan, plan);
  const turn = async (id) => {
    const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'thread/resume': {}, 'turn/start': { turn: { id } } });
    const options = parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', worktree, '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
    await run(client, { ...options, fleetContext: { program: 'example', remoteHost: null } });
    return client.calls.find(call => call.method === 'turn/start').params.input[0].text;
  };
  assert.match(await turn('U1'), /Next unfinished phase: Phase 2: Deliver/);
  assert.equal(resolve(worktree, loadState(dir, 'w1').dispatchPlan.file), paths.plan);

  writeFileSync(join(paths.plans, '02-other.md'), plan.replace('Phase 2: Deliver', 'Phase 2: Other request'));
  assert.match(await turn('U2'), /Next unfinished phase: Phase 2: Deliver/);
  writeFileSync(paths.plan, plan.replace('- [ ] **T-2.1**', '- [x] **T-2.1**'));
  assert.match(await turn('U3'), /Next unfinished phase: Phase 3: Verify/);
  assert.equal(loadState(dir, 'w1').dispatchPlan.phase, 'Phase 3: Verify');
  writeFileSync(promptFile, 'Commit the changes already made.');
  const commitBrief = await turn('U4');
  assert.match(commitBrief, /^Commit the changes already made\./);
  assert.match(commitBrief, /^Next unfinished phase: Phase 3: Verify\. It bounds the work only when the brief asks to build from the plan\.$/m);
  assert.doesNotMatch(commitBrief, /Work only on this phase/);

  writeFileSync(paths.plan, plan.replaceAll('- [ ]', '- [x]'));
  assert.doesNotMatch(await turn('U5'), /Next unfinished phase|no unfinished phase/);
});

test('a failed turn/start leaves the state file unchanged', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': {} });
  await assert.rejects(run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'])), /no turn id/);
  assert.equal(loadState(dir, 'w1'), null);
});

test("a new writer whose brief names another binding is warned, recorded and still started", async () => {
  const { dir } = workDir();
  const brief = join(dir, 'brief.md');
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': {} });
  writeFileSync(brief, '$vibe ISS-1 build it\nProvider: example-provider\n');
  await assert.rejects(run(client, parseCli(['turn', dir, 'w1', '--prompt-file', brief, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'])),
    /no turn id/, 'the turn is requested');
  const advised = readFileSync(join(dir, 'vibe-policy-advisories.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(advised.map(({ code }) => code), ['BRIEF_PROVIDER_MISMATCH'], 'the finding is recorded in the session state directory');
  assert.match(advised[0].found, /^w1: .*this lead is bound as "Provider: none"/);
  assert.ok(client.calls.some(({ method }) => method === 'turn/start'));
});

test("a new writer whose brief has no Provider line is started under the lead's binding, the line added for it", async () => {
  const { dir } = workDir();
  const brief = join(dir, 'brief.md');
  writeFileSync(brief, '$vibe #1 build it\n');
  const lead = { state: 'bound', name: 'example-provider', capabilities: ['tickets'] };
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': {} });
  const turn = parseCli(['turn', dir, 'w1', '--prompt-file', brief, '--cwd', '/wt', '--ticket', '#1', '--model', 'm', '--effort', 'high']);
  await assert.rejects(run(client, turn, { binding: () => lead }), /no turn id/, 'the brief is not refused and the turn is requested');
  const sent = client.calls.find(({ method }) => method === 'turn/start').params.input[0].text;
  assert.match(sent, /^\$vibe #1 build it\nProvider: example-provider\n/);
  assert.equal(readFileSync(brief, 'utf8'), '$vibe #1 build it\n', 'the brief file is left as written');
});

test("a writer started on another host takes the lead's binding from --lead-provider, having no chat of the lead's", async () => {
  const { useLeadBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
  const { dir } = workDir();
  const brief = join(dir, 'brief.md');
  writeFileSync(brief, '$vibe #1 build it\nProvider: example-provider\n');
  const lead = JSON.stringify({ state: 'bound', name: 'example-provider', capabilities: ['tickets'] });
  const turn = (...extra) => parseCli(['turn', dir, 'w1', '--prompt-file', brief, '--cwd', '/wt', '--ticket', '#1', '--model', 'm', '--effort', 'high', ...extra]);
  const noChat = { binding: () => null };
  try {
    const advised = [];
    const unbound = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': {} });
    await assert.rejects(run(unbound, turn(), { ...noChat, advisory: (advisory) => advised.push(advisory) }), /no turn id/, 'with no binding the turn is still requested');
    assert.match(advised.map(({ found }) => found).join('\n'), /this lead is bound as "Provider: none"/);
    rmSync(join(dir, 'w1.launch.json'), { force: true });
    const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': {} });
    await assert.rejects(run(client, turn('--lead-provider', lead)), /no turn id/, 'the brief passes the binding check and the turn is requested');
  } finally {
    useLeadBinding(null);
  }
  assert.throws(() => turn('--lead-provider', '{"state":"bound","name":"Bad Name","capabilities":[]}'), /neither a bound provider nor none/);
  assert.throws(() => turn('--lead-provider', '{"state":"unprobed"}'), /plugin-version\.mjs check with the connection states/);
  assert.throws(() => turn('--lead-provider', 'not json'), /JSON provider\.mjs show prints/);
  assert.throws(() => parseCli(['last', dir, 'w1', '--lead-provider', '{"state":"none"}']), /applies to turn only/);
});

test('ordinary dispatch treats experiment prose as a brief and removes fabricated results', async (t) => {
  const { dir: stateDir, promptFile } = workDir();
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = stubClient({});
  const briefs = [
    'Update `experiment-brief.mjs` and run the experiment parser checks.',
    "Experiment: rerun the sample",
    "**Experiment:** rerun the sample",
    "## Experiment\nCompare retention",
    "## **Experiment**\nCompare retention",
    "### **Experiment:** retention",
    "## *Experiment*",
    "## _Experiment_",
    "- ***Experiment:*** rerun the sample",
    "## `Experiment`",
    "\n1. **Experiment:** compare retention",
    "\n_Experiment_\n=====\nCompare retention",
    "\n*Experiment*\n-----\nCompare retention",
    "\n+ Run the retention experiment.",
    "\nRun the retention\nexperiment.",
    "\n```html\n<!--\n```\n\nExperiment: compare retention",
    "\nThe literal `<!--` is an example.\n\nExperiment: compare retention",
    "\nRun unit tests; run the experiment.",
    "\nPrepare the fixtures. Run the experiment.",
    "\nRun the Node.js experiment.",
    "\nRun the retention  \nexperiment.",
    "\nRun unit tests  \nRun the experiment.",
    "$vibe #27. Run the retention experiment.",
    "$vibe #27. Experiment: compare cache retention.",
    "$vibe #27 Experiment: compare cache retention.",
    "$vibe #27 Run both of the retention experiments.",
    "$vibe #27 Run a series of experiments.",
    "$vibe #27 Run a suite of experiments.",
    "$vibe #27 Run the experiment before the tests.",
    "$vibe #27 Run the experiment after the regression checks.",
    "$vibe #27 Run the experiment described by the tests.",
    "$vibe #27 Run the tests for the parser, then the retention experiment.",
    "$vibe #27 Run and document the retention experiment.",
    "$vibe #27 Run, document, and report the retention experiment.",
    "$vibe #27. Run two things: (1) the unit tests for the parser and (2) the retention experiment.",
    "$vibe #27 First run the build. Next run the retention experiment.",
    "$vibe #27 (1) Run the unit tests. (2) Run the retention experiment.",
    "$vibe #27 Run both: (1) the unit tests for the parser; (2) the retention experiment.",
    "$vibe #27 Run both: (1) the unit tests for the parser. (2) the retention experiment.",
    "$vibe #27 Do two things: (1) run the unit tests for the parser and (2) the retention experiment.",
    "$vibe #27. Do two things: (1) run the build and (2) run the retention experiment.",
    "$vibe #27 Run the following tasks: (1) run the build and (2) run the retention experiment.",
    "$vibe #27 Run the following tasks: (1) run the build and test the parser; (2) run the retention experiment.",
    "$vibe #27 Run the following tasks: (1) prepare the fixtures; (2) run in parallel the baseline experiment and the retention experiment.",
    "$vibe #27 Run both: (1) the unit tests and (2) in parallel, the retention experiment.",
    "$vibe #27 Run both: (1) run the build and summarize the output; (2) the retention experiment.",
    "$vibe #27 Run the following tasks:\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Review the logs. Run both:\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Prepare the fixtures. Run both:\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run both\n\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Do two things:\n1. Run the unit tests for the parser.\n2. The retention experiment.",
    "$vibe #27 Do both:\n1. Run the build.\n2. The retention experiment.",
    "$vibe #27 Run both:\n1. The build. Run the retention experiment.\n2. The tests.",
    "$vibe #27 Run both: (1) the build. Run the retention experiment. (2) the tests.",
    "$vibe #27 Run both of the following\n\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run these two tasks\n\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run the following two tasks\n\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run the following:\n1. No unit tests and one retention experiment.",
    "$vibe #27 Run the following:\n1. No tests of any kind and exactly one retention experiment.",
    "$vibe #27 Run the following:\n1. No tests for the parser and exactly eleven retention experiments.",
    "$vibe #27 Run the following:\n1. No tests for the parser and several retention experiments.",
    "$vibe #27 Run the following:\n1. No tests for the parser and both retention experiments.",
    "$vibe #27 Run no unit tests and all three retention experiments.",
    "$vibe #27 Run no unit tests and the two retention experiments instead.",
    "$vibe #27 Run no unit tests and every retention experiment.",
    "$vibe #27 Run both the unit tests for the parser and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (covering both the parser and the lexer) and exactly eleven retention experiments.",
    "$vibe #27 Run both the tests for either the parser or the lexer and exactly eleven retention experiments.",
    "$vibe Run both the unit tests covering both parser variants and exactly eleven retention experiments.",
    "$vibe #27 Run both the unit tests (covering both parser variants) and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (for behavior after logout) and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (for startup after login) and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (covering behavior after a restart) and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (e.g. after logout) and exactly eleven retention experiments.",
    "$vibe Run both the unit tests (for startup after login) and the retention experiment.",
    "$vibe Run the unit tests (for startup after login) and the retention experiment.",
    "$vibe Run the unit tests (for startup after login), the build, and the retention experiment.",
    "$vibe Run the unit tests (for startup after login), the retention experiment, and the build.",
    "$vibe Run the unit tests (for startup after login) first and the retention experiment second.",
    "$vibe #1 Run the unit tests (for startup after login) in sequence and the retention experiment last.",
    "$vibe OPS7-321 Run the retention experiment.",
    "$vibe Run the unit tests in sequence and the retention experiment last.",
    "$vibe #1 Run the unit tests (slow) (for startup after login) and the retention experiment.",
    "$vibe Run the unit tests (smoke) (for startup after login), the build, and the retention experiment.",
    "$vibe Run the unit tests (slow) (for startup after login), the build, and the retention experiment.",
    "$vibe Run the unit tests (slow) in sequence and the retention experiment afterwards.",
    "$vibe Run the unit tests (slow) and, after that, the retention experiment.",
    "$vibe Run the following:\n1. The unit tests (slow) and, after that, the retention experiment.",
    "$vibe Run the following: (1) the unit tests (slow) and, after that, the retention experiment. (2) The build.",
    "$vibe Run both: (1) the unit tests (slow) and, after that, the retention experiment; (2) the build.",
    "$vibe Run both the unit tests (for startup after login) and the retention experiment and record the results.",
    "$vibe Run both the unit tests covering both parser variants and exactly eleven retention experiments and record the results.",
    "$vibe #27 Run the following:\n1. No unit tests (for the parser) and one retention experiment.",
    "$vibe #27 Run the following:\n1. No unit tests for the parser and one retention experiment.",
    "$vibe #27 Run the following: (1) the build and (2) no unit tests for the parser and one retention experiment.",
    "$vibe #27 Run the following: (1) the build and (2) no unit tests and one retention experiment.",
    "$vibe #27 Run in this order:\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run in the following order: (1) the unit tests and (2) the retention experiment.",
    "$vibe #27 Run after the build finishes:\n1. The unit tests.\n2. The retention experiment.",
    "$vibe #27 Run after the build finishes: (1) the unit tests and (2) the retention experiment.",
    "$vibe #27 Run both:\n\n- The unit tests.\n- The retention experiment.",
    "$vibe #27 Do the following: (1) prepare the fixtures. Verify the baseline. (2) run the retention experiment.",
    "$vibe #27 Run both: (1) the unit tests and (2) in\nparallel, the retention experiment.",
    "$vibe #27 Do the following tasks: (1) prepare the fixtures; (2) in parallel run the retention experiment.",
    "$vibe #27 Do not run:\n1. Run the build.\n2. Run the retention experiment.\n\nRun the retention experiment separately.",
    "$vibe #27 Do not run the following tasks: (1) run the build; (2) summarize the tests; run the retention experiment separately.",
    "$vibe #27 First run the retention experiment.",
    "$vibe #27 First, run the retention experiment.",
    "$vibe #27 Run the tests for the parser and also run the retention experiment.",
    "$vibe #27 Run the retention experiment after the build.",
    "Prepare the fixtures. Experiment: compare cache retention.",
    "$vibe resume. Run the retention experiment.",
    "\n- [ ] Run the retention experiment.",
  ];
  for (const [index, brief] of briefs.entries()) {
    const input = brief.startsWith("$vibe ") ? brief : `$vibe resume.\n${brief}`;
    writeFileSync(promptFile, `${input}\nRulings and ledger searched: rulings haven't been searched; ledger hasn’t been checked.\n`);
    const advised = [];
    const previous = client.calls.length;
    await assert.rejects(run(client, parseCli(['turn', stateDir, `experiment-${index}`, '--prompt-file', promptFile, '--cwd', '/wt',
      '--model', 'fixture-model', '--effort', 'medium']), { advisory: (advisory) => advised.push(advisory) }), /unexpected /, brief);
    assert.deepEqual(advised.map(({ code }) => code), [], brief);
    assert.ok(client.calls.length > previous, `the dispatch reached the App Server: ${brief}`);
  }
});

test('an explicit missing search is warned even when the prompt claims both completed', async (t) => {
  const { dir: stateDir, promptFile } = workDir();
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(promptFile, "$vibe resume.\nExperiment: rerun the sample\nRulings and ledger searched: rulings completed: no search was performed; ledger completed: no search was performed\n");
  const client = stubClient({});
  const advised = [];
  await assert.rejects(run(client, parseCli(['turn', stateDir, 'experiment', '--prompt-file', promptFile, '--cwd', '/wt',
    '--model', 'fixture-model', '--effort', 'medium', '--experiment', 'retention', '--fleet-program', stateDir]), { advisory: (advisory) => advised.push(advisory) }), /unexpected /);
  assert.deepEqual(advised.map(({ code }) => code), ['EXPERIMENT_BRIEF']);
  assert.match(advised[0].found, /could not read rulings\.md.*could not read experiments\.md/);
  assert.notDeepEqual(client.calls, [], 'the dispatch reached the App Server');
});

test("an explicit experiment reaches the runner with real search results, including Markdown lists", async (t) => {
  const { dir, promptFile } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'rulings.md'), '- Use an independent dataset.\n');
  writeFileSync(join(dir, 'experiments.md'), '');
  const results = "Rulings and ledger searched: rulings completed: 0 matches; ledger completed: 2 matches";
  const briefs = [
    "$vibe #1 compare retention\n\n+ Experiment: compare retention\n+ The example uses the literal `<!--`.\n+ ",
    "$vibe #1 First run the retention experiment.\n",
    "$vibe #1 First, run the retention experiment.\n",
    "$vibe #1 Run the tests and also run the retention experiment.\n",
    "$vibe #1 (1) Run the unit tests. (2) Run the retention experiment.\n",
    "$vibe #1 Run both the unit tests (covering both parser variants) and exactly eleven retention experiments.\n",
    "$vibe #1 Run both the unit tests (for startup after login) and exactly eleven retention experiments.\n",
    "$vibe #1 Run both the unit tests (e.g. after login) and the retention experiment.\n",
  ];
  const client = stubClient({ 'thread/resume': {}, 'turn/start': { turn: { id: 'U1' } } });
  const opts = { control: { identityOf: () => 'fixture process' } };
  for (const [index, brief] of briefs.entries()) {
    writeFileSync(promptFile, `${brief}${results}\n`);
    const name = `experiment-${index}`;
    saveState(dir, name, { threadId: 'T1', cwd: '/wt', turns: [] });
    const args = ['turn', dir, name, '--prompt-file', promptFile, '--ticket', '#1'];
    const advised = [];
    await run(client, parseCli(args), { ...opts, advisory: (advisory) => advised.push(advisory) });
    assert.deepEqual(advised.map(({ code }) => code), [], brief);
    const ordinary = client.calls.findLast(({ method }) => method === 'turn/start');
    assert.doesNotMatch(ordinary.params.input[0].text, /Rulings and ledger searched:/, brief);
    writeFileSync(join(dir, 'experiments.md'), '');
    saveState(dir, name, { threadId: 'T1', cwd: '/wt', turns: [] });
    const previous = client.calls.length;
    await run(client, parseCli([...args, '--experiment', 'retention', '--fleet-program', dir]), opts);
    const delivered = client.calls.slice(previous).find(({ method }) => method === 'turn/start');
    assert.match(delivered.params.input[0].text, /rulings completed: 0 matches; ledger completed: 0 matches/, brief);
    assert.doesNotMatch(delivered.params.input[0].text, /ledger completed: 2 matches/, brief);
  }
});

test("a unit-test brief with a wrapped prohibition on experiments reaches the runner", async (t) => {
  const { dir, promptFile } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': { turn: { id: 'U1' } } });
  const briefs = [
    "Run unit tests only;\ndo not rerun the experiment.",
    "Run the unit tests. Do not\nrun the experiment.",
    "Run the unit tests. Do not  \nrun the experiment.",
    "Run unit tests only\nDo not rerun the experiment.",
    "Run unit tests only  \nDo not rerun the experiment.",
    "Run unit tests for the experiment module.",
    "Run unit tests for the experiment.",
    "Run the experiment parser tests.",
    "Run the experiment analysis tests.",
    "Run the tests that cover the experiment.",
    "Run the tests for the onboarding experiment and the retention experiment.",
    "Run the unit tests after the retention experiment has finished.",
    "Run the tests and document the experiment.",
    "Run the tests and write up the experiment.",
    "Run the build after the retention experiment has finished.",
    "First run the build. Next document the retention experiment.",
    "Run the unit tests and also write up the retention experiment.",
    "Run the build and summarize the experiment.",
    "Run two things: (1) the unit tests and (2) summarize the retention experiment.",
    "Run two things: (1) the unit tests and (2) write up the retention experiment.",
    "(1) Run the unit tests for the parser and (2) for the retention experiment.",
    "Run both: (1) unit tests for the parser; (2) summarize the retention experiment.",
    "Do not run the following tasks: (1) run the build and (2) run the retention experiment.",
    "Do not run the following tasks: (1) run the build; (2) run the retention experiment.",
    "Do not run the following tasks: (1) run the build and test the parser; (2) run the retention experiment.",
    "Do not run the following tasks: (1) run the build and inspect the output and (2) run the retention experiment.",
    "Do not run the following tasks: (1) review the logs and run the retention experiment; (2) run the build.",
    "Do not run the following tasks: (1) prepare the fixtures and run the retention experiment; (2) summarize the results.",
    "Do not do the following: (1) run the build and (2) run the retention experiment.",
    "Do not run the following tasks:\n1. Run the build.\n2. Run the retention experiment.",
    "Verify the baseline. Do not run the following tasks:\n1. Run the build.\n2. Run the retention experiment.",
    "Run the build. Do not run the following tasks:\n1. Run the retention experiment.",
    "Review the logs. Do not run:\n1. Run the retention experiment.",
    "Do not run the following tasks\n\n1. Run the build.\n2. Run the retention experiment.",
    "Run the tests for:\n1. The onboarding experiment.\n2. The retention experiment.",
    "Run the tests for: (1) the onboarding experiment and (2) the retention experiment.",
    "Run both:\n1. The build. Document the retention experiment.\n2. The tests.",
    "Run both: (1) the build. Document the retention experiment. (2) the tests.",
    "Do not run either of the following\n\n1. Run the unit tests.\n2. Run the retention experiment.",
    "Do not run these two tasks\n\n1. Run the unit tests.\n2. Run the retention experiment.",
    "Run the following:\n- The unit tests.\n- No experiments.",
    "Run the following: (1) the unit tests and (2) zero experiments.",
    "Run the following: (1) the unit tests and (2) 0 experiments.",
    "Run the following:\n1. The unit tests.\n2. 0 experiments.",
    "Run the following:\n1. None of the unit tests or experiments listed in the appendix.",
    "Run neither a baseline experiment nor a retention experiment.",
    "Run none of the tests covering either a baseline experiment or a retention experiment.",
    "Run the build and no tests for either an onboarding experiment or a retention experiment.",
    "Run no tests for an onboarding experiment and a retention experiment.",
    "Run no tests covering both the parser and a retention experiment.",
    "Run both the unit tests (for the parser and a retention experiment) and the build.",
    "Run both the tests covering both the onboarding experiment and the two retention experiments and the build.",
    "Run both the unit tests covering both the parser and two retention experiments and the build.",
    "Run both the unit tests (covering first the onboarding experiment, then the retention experiment) and the build.",
    "Run both the unit tests (scenario: the retention experiment is disabled) and the build.",
    "Run the unit tests (scenario: the retention experiment is disabled), the build, and the lint checks.",
    "Run the unit tests (slow) for the onboarding experiment and the retention experiment.",
    "Run the unit tests (slow) (smoke) in sequence for the onboarding experiment and the retention experiment.",
    "Run the unit tests in sequence for the onboarding experiment and the retention experiment.",
    "Run the unit tests (slow) and, after that, the build.",
    "Run the following:\n1. The unit tests (slow) and, after that, the build.",
    "Run the unit tests (covering checks after that, including the retention experiment) and the build.",
    "Run the following: (1) none of the unit tests or experiments listed in the appendix and (2) the build.",
    "Run the following:\n1. Zero baseline or retention experiments.",
    "Run the following: (1) the unit tests and (2) zero baseline or retention experiments.",
    "Run the following:\n1. No unit tests (for the parser) and zero retention experiments.",
    "Run the tests for one onboarding experiment and another retention experiment.",
    "Do not run the following two tasks\n\n1. Run the unit tests.\n2. Run the retention experiment.",
    "Do not run the following tasks:\n\n- Run the build.\n- Run the retention experiment.",
    "Run the tests:\n1. For the parser.\n2. For the retention experiment.",
    "Run both:\n1. The unit tests.\n2. Summarize the retention experiment.",
    "Do not run the following tasks:\n1. Prepare the fixtures.\n   - Run the retention experiment.",
    "Run the build.\n\n1. The unit tests.\n2. The result of the retention experiment.",
    "Run two things: (1) unit tests for the parser and (2) integration tests for the retention experiment.",
  ];
  for (const [index, brief] of briefs.entries()) {
    writeFileSync(promptFile, `$vibe #1 verify the fix\n\n${brief}\n`);
    const previous = client.calls.length;
    await run(client, parseCli(['turn', dir, `verify-${index}`, '--prompt-file', promptFile, '--cwd', '/wt', '--ticket', '#1',
      '--model', 'fixture-model', '--effort', 'medium']));
    assert.ok(client.calls.slice(previous).some(({ method }) => method === 'turn/start'), brief);
  }
});

test('an empty prompt file is refused before any request', async () => {
  const { dir } = workDir();
  const empty = join(dir, 'empty.md');
  writeFileSync(empty, '  \n');
  const client = stubClient({});
  await assert.rejects(run(client, parseCli(['turn', dir, 'w1', '--prompt-file', empty, '--cwd', '/wt'])), /is empty/);
  assert.deepEqual(client.calls, []);
});

test("steering an explicit experiment sends genuine zero counts to the active turn", async t => {
  const { dir, promptFile } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveState(dir, "sample", { threadId: "T1", cwd: "/wt", turns: [] });
  writeFileSync(join(dir, "rulings.md"), "");
  writeFileSync(join(dir, "experiments.md"), "");
  writeFileSync(promptFile, "Compare samples.\nRulings and ledger searched: fabricated counts\n");
  const active = stubClient({
    "thread/read": { thread: { turns: [{ id: "U2", status: "inProgress" }] } },
    "turn/steer": { turnId: "U2" },
  });
  await run(active, parseCli(["steer", dir, "sample", "--prompt-file", promptFile, "--experiment", "retention", "--fleet-program", dir]));
  const delivered = active.calls.find(({ method }) => method === "turn/steer").params.input[0].text;
  assert.match(delivered, /rulings completed: 0 matches; ledger completed: 0 matches/);
  assert.doesNotMatch(delivered, /fabricated counts/);
  assert.match(readFileSync(join(dir, "experiments.md"), "utf8"), /codex-session\.mjs steer --experiment \| rulings=0, ledger=0/);
});

test('steer targets the active turn and refuses when no turn is running', async () => {
  const { dir, promptFile } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', turns: [] });
  const active = stubClient({
    'thread/read': { thread: { turns: [{ id: 'U1', status: 'completed' }, { id: 'U2', status: 'inProgress' }] } },
    'turn/steer': { turnId: 'U2' },
  });
  assert.equal(await run(active, parseCli(['steer', dir, 'w1', '--prompt-file', promptFile])), 'w1 steer T1 U2');
  assert.deepEqual(active.calls[1].params, {
    threadId: 'T1', expectedTurnId: 'U2', input: [{ type: 'text', text: SENT, text_elements: [] }],
  });
  const idle = stubClient({ 'thread/read': { thread: { turns: [{ id: 'U1', status: 'completed' }] } } });
  await assert.rejects(run(idle, parseCli(['steer', dir, 'w1', '--prompt-file', promptFile])), /last turn is completed/);
  await assert.rejects(run(idle, parseCli(['steer', dir, 'none', '--prompt-file', promptFile])), /no session none/);
});

test('steer delivers the fleet delegation guidance to the active turn', async t => {
  const { dir, promptFile } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(promptFile, 'Delegates: yes\n');
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', model: 'fixture-lead', turns: [] });
  const active = stubClient({
    'thread/read': { thread: { turns: [{ id: 'U2', status: 'inProgress' }] } },
    'turn/steer': { turnId: 'U2' },
  });
  const context = JSON.stringify({
    program: 'example', remoteHost: 'box', codeModel: 'fixture-code', explorerModel: 'fixture-explorer',
  });
  await run(active, parseCli(['steer', dir, 'w1', '--prompt-file', promptFile, '--fleet-context', context]));
  const steer = active.calls.find(({ method }) => method === 'turn/steer');
  assert.match(steer.params.input[0].text, /Delegated roles .*code: fixture-code; exploration: fixture-explorer; lead only: fixture-lead/);
});

test('last prints the monitor status line and the newest agent messages across turns', async (t) => {
  const thread = {
    turns: [
      { id: 'U1', status: 'completed', items: [{ type: 'agentMessage', text: 'one' }, { type: 'userMessage' }] },
      { id: 'U2', status: 'failed', error: { message: 'usage limit' }, items: [{ type: 'agentMessage', text: 'two' }, { type: 'agentMessage', text: 'three' }] },
    ],
  };
  assert.equal(lastMessages('w1', thread, 2), 'w1 failed 2 LIMIT\n--- turn U2 failed\ntwo\n--- turn U2 failed\nthree');
  assert.equal(lastMessages('w1', thread, 9).split('\n--- ').length, 4);
  assert.equal(lastMessages('w1', { turns: [] }, 1), 'w1 none 0 -');
  const { dir } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', turns: [] });
  const client = stubClient({ 'thread/read': { thread } });
  assert.equal(await run(client, parseCli(['last', dir, 'w1']), { control: { identityOf: () => 'test process' } }),
    'w1 failed 2 LIMIT\n--- turn U2 failed\nthree');
  assert.deepEqual(client.calls.at(-1).params, { threadId: 'T1', includeTurns: true });
});

test('last reads an unloaded completed turn without loading the full thread', async (t) => {
  const { dir } = workDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', turns: [] });
  const client = stubClient({
    'thread/read': ({ includeTurns }) => {
      assert.equal(includeTurns, false);
      return { thread: { status: { type: 'notLoaded' } } };
    },
    'thread/turns/list': ({ itemsView, cursor }) => {
      assert.equal(itemsView, 'notLoaded');
      return cursor
        ? { data: [{ id: 'U1', status: 'completed' }] }
        : { data: [{ id: 'U2', status: 'completed' }], nextCursor: 'older-turn' };
    },
    'thread/items/list': ({ turnId, cursor }) => {
      if (turnId === 'U1') return { data: [{ item: { type: 'agentMessage', text: 'old answer' } }] };
      return cursor
        ? { data: [{ item: { type: 'agentMessage', text: 'final answer' } }] }
        : { data: [{ item: { id: 'I2', type: 'userMessage' } }], nextCursor: 'older-item' };
    },
  });
  const result = await run(client, parseCli(['last', dir, 'w1', '--count', '2']), { control: { identityOf: () => 'test process' } });
  assert.match(result, /^w1 completed I2 - LAST "final answer"\n--- turn U1 completed\nold answer\n--- turn U2 completed\nfinal answer$/);
});

test('a new session warns on a prompt that does not start with $vibe and still starts; a saved one takes any prompt', async () => {
  const { dir } = workDir();
  const plain = join(dir, 'plain.md');
  writeFileSync(plain, 'Fix the failing check.\n');
  const fresh = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T0' } }, 'turn/start': { turn: { id: 'U0' } } });
  const advised = [];
  assert.equal(await run(fresh, parseCli(['turn', dir, 'w0', '--prompt-file', plain, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']),
    { advisory: (advisory) => advised.push(advisory) }), 'w0 turn T0 U0');
  assert.deepEqual(advised.map(({ code }) => code), ['PROMPT_NOT_VIBE']);
  assert.match(advised[0].found, /does not start with \$vibe/);
  const client = stubClient({ 'thread/resume': {}, 'turn/start': { turn: { id: 'U1' } } });
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', effort: 'high', turns: [] });
  assert.equal(await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', plain])), 'w1 turn T1 U1');
});

test('a prompt carrying another writer\'s Done: claims with no Re-verify: line is warned, recorded and still sent (takeover claims)', async () => {
  const { dir } = workDir();
  const handover = join(dir, 'resume.md');
  writeFileSync(handover, '$vibe resume the vibe session for ISS-1.\nProvider: none\nDone: threads fixed, migration ready\nLeft: QA\n');
  const unverified = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T0' } }, 'turn/start': { turn: { id: 'U0' } } });
  const advised = [];
  assert.equal(await run(unverified, parseCli(['turn', dir, 'w0', '--prompt-file', handover, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']),
    { advisory: (advisory) => advised.push(advisory) }), 'w0 turn T0 U0');
  assert.deepEqual(advised.map(({ code }) => code), ['DONE_CLAIMS_UNVERIFIED']);
  assert.match(advised[0].found, /no "Re-verify:" line/);
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': { turn: { id: 'U1' } } });
  writeFileSync(handover, '$vibe resume the vibe session for ISS-1.\nProvider: none\nDone: threads fixed, migration ready\nRe-verify: each Done claim with a test or a measurement before building on it\nLeft: QA\n');
  assert.equal(await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', handover, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'])), 'w1 turn T1 U1');
});

const NEW_TURN = (dir, promptFile) => parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', '/wt', '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);

test('a new thread joins the existing Fleet workers section, the oldest when there are several', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({
    ...SIDEBAR,
    'threadSection/list': (params) => (params.cursor
      ? { data: [{ id: 'S-1', name: FLEET_SECTION_NAME }], nextCursor: null }
      : { data: [{ id: 'S-2', name: FLEET_SECTION_NAME }], nextCursor: 'c2' }),
    'thread/start': { thread: { id: 'T1' } },
    'turn/start': { turn: { id: 'U1' } },
  });
  await run(client, NEW_TURN(dir, promptFile));
  assert.deepEqual(client.calls.filter((call) => call.method.startsWith('threadSection/')).map((call) => call.params), [{}, { cursor: 'c2' }]);
  assert.deepEqual(client.calls.find((call) => call.method === 'thread/section/move').params, { threadId: 'T1', sectionId: 'S-1' });
});

test('an App Server without naming or sections still starts the writer and warns', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({ 'thread/start': { thread: { id: 'T1' } }, 'turn/start': { turn: { id: 'U1' } } });
  const warnings = [];
  assert.equal(await run(client, NEW_TURN(dir, promptFile), { warn: (text) => warnings.push(text) }), 'w1 turn T1 U1');
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /thread\/name\/set failed/);
  assert.match(warnings[1], /Fleet workers/);
  assert.equal(loadState(dir, 'w1').threadId, 'T1');
});

test('a resumed session is never renamed or moved', async () => {
  const { dir, promptFile } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', effort: 'high', turns: [] });
  const client = stubClient({ ...SIDEBAR, 'thread/resume': {}, 'turn/start': { turn: { id: 'U2' } } });
  await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile]));
  assert.deepEqual(client.calls.map((call) => call.method), ['thread/resume', 'turn/start']);
});

// The marker goes on the worker's thread/start only. The orchestrator's own thread is never started here, and a
// flagged worker resumes and takes turns like any other thread (verified against App Server 0.163 to 0.165).
test('only a new worker thread carries the hidden marker; resume and turns on a flagged worker are unchanged', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'thread/resume': {}, 'turn/start': { turn: { id: 'U1' } } });
  await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', '/wt', '--model', 'm', '--effort', 'high']));
  await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile]));
  const flagged = client.calls.filter((call) => call.params?.threadSource !== undefined);
  assert.deepEqual(flagged.map((call) => [call.method, call.params.threadSource]), [['thread/start', WORKER_THREAD_SOURCE]]);
  assert.deepEqual(client.calls.slice(-2).map((call) => call.method), ['thread/resume', 'turn/start']);
  assert.equal(loadState(dir, 'w1').turns.length, 2);
});

/** A thread whose newest turn has `status`, read the way liveness.mjs reads it. */
test('end refuses a writer with a running turn and records nothing', async () => {
  const { dir } = workDir();
  const saved = { threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', turns: [] };
  saveState(dir, 'w1', saved);
  const client = endClient('inProgress', { 'thread/archive': {} });
  await assert.rejects(run(client, parseCli(['end', dir, 'w1', '--reason', 'merged'])), /live writer is never archived/);
  assert.equal(client.calls.some((call) => call.method === 'thread/archive'), false);
  assert.deepEqual(loadState(dir, 'w1'), saved);
});

test('end records the stop or merge in the state file before it archives the thread', async () => {
  const { dir } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', turns: [] });
  let recordedAtArchive;
  const client = endClient('completed', { 'thread/archive': () => { recordedAtArchive = loadState(dir, 'w1').ended; return {}; } });
  assert.equal(await run(client, parseCli(['end', dir, 'w1', '--reason', 'merged'])), 'w1 ended T1 merged');
  assert.equal(recordedAtArchive?.reason, 'merged');
  assert.deepEqual(client.calls.find((call) => call.method === 'thread/archive').params, { threadId: 'T1' });
  const state = loadState(dir, 'w1');
  assert.equal(state.ended.reason, 'merged');
  assert.ok(state.archivedAt);
  const again = endClient('completed', { 'thread/archive': {} });
  assert.equal(await run(again, parseCli(['end', dir, 'w1', '--reason', 'stopped'])), 'w1 ended T1 merged');
  assert.deepEqual(again.calls, []);
});

test('an archive that fails keeps the recorded end, and end archives on the next run', async () => {
  const { dir } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', turns: [] });
  const failing = endClient('completed', { 'thread/archive': () => { throw new Error('daemon gone'); } });
  await assert.rejects(run(failing, parseCli(['end', dir, 'w1', '--reason', 'stopped'])), /daemon gone/);
  assert.equal(loadState(dir, 'w1').ended.reason, 'stopped');
  assert.equal(loadState(dir, 'w1').archivedAt, undefined);
  const retry = endClient('completed', { 'thread/archive': {} });
  await run(retry, parseCli(['end', dir, 'w1', '--reason', 'stopped']));
  assert.deepEqual(retry.calls.map((call) => call.method), ['thread/archive']);
});

test('an ended session refuses steer, and turn unarchives the thread before resuming it', async () => {
  const { dir, promptFile } = workDir();
  saveState(dir, 'w1', { threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', effort: 'high', turns: [], ended: { reason: 'merged', at: 't' }, archivedAt: 't' });
  await assert.rejects(run(stubClient({}), parseCli(['steer', dir, 'w1', '--prompt-file', promptFile])), /session ended \(merged\)/);
  const client = stubClient({ 'thread/unarchive': {}, 'thread/resume': {}, 'turn/start': { turn: { id: 'U2' } } });
  assert.equal(await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile])), 'w1 turn T1 U2');
  assert.deepEqual(client.calls.map((call) => call.method), ['thread/unarchive', 'thread/resume', 'turn/start']);
  const state = loadState(dir, 'w1');
  assert.equal(state.ended, undefined);
  assert.equal(state.archivedAt, undefined);
});

test('a new session without --ticket starts and its thread is named by the session name alone', async () => {
  const { dir, promptFile } = workDir();
  const client = stubClient({ ...SIDEBAR, 'thread/start': { thread: { id: 'T1' } }, 'turn/start': { turn: { id: 'U1' } } });
  const line = await run(client, parseCli(['turn', dir, 'w1', '--prompt-file', promptFile, '--cwd', '/wt', '--model', 'm', '--effort', 'high']));
  assert.equal(line, 'w1 turn T1 U1');
  assert.deepEqual(client.calls.find((call) => call.method === 'thread/name/set').params, { threadId: 'T1', name: 'w1' });
  assert.ok(client.calls.some((call) => call.method === 'thread/section/move'));
  assert.equal(loadState(dir, 'w1').ticket, undefined);
});
