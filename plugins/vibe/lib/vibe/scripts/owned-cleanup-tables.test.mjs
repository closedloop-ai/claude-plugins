import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionPlanEvidencePaths, SELF_APPROVED_MARKER } from '../../../skills/vibe/scripts/session-plan.mjs';
import { bindProviderInProcess } from '../../../skills/vibe/scripts/test-fixtures.mjs';
import { fixture, git } from './owned-cleanup-test-fixture.mjs';
import "./test-slot-isolation.mjs";

// Installs the provider for this process, as on a person's computer; most worktrees below bind none.
bindProviderInProcess(after);

const idle = { processCwds: () => [], slotHeld: () => false };
const TABLES = '.closedloop-ai/decision-tables';
const PLANS = '.closedloop-ai/vibe-plans';
const TABLE = '# Session table\n\n| ID | Outcome |\n|---|---|\n| DT-1 | kept |\n';
const PLAN = '# Plan\n\nBuild the first part.\n';
const PROVIDER = { state: 'bound', name: 'vibe-closedloop-provider', capabilities: ['tickets', 'plans', 'graph', 'memory', 'recipes'],
  root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../vibe-closedloop-provider') };

function put(root, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
}

/** A finished, idle worktree whose private folder holds `files`; `session` adds to its record. */
function finished(t, files, session = {}) {
  const f = fixture(t);
  appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), '.closedloop-ai/\n.notes/\nprivate/\n__pycache__\nnotes.txt\n');
  writeFileSync(f.sessionFile, JSON.stringify({ slug: 'session', status: 'handed-off', ticket: 'ISS-7', provider: { state: 'none' },
    pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.head }, ...session }));
  assert.ok(f.register());
  put(f.worktree, files);
  return f;
}

/** The same with a bound provider, an approved plan document and `published` as its last saved text. */
function planned(t, files, { published = PLAN, status = 'APPROVED' } = {}) {
  const f = finished(t, files, { livePlan: 'PLN-1', livePlanStatus: status, provider: PROVIDER });
  if (published !== null) {
    const { root, published: file } = sessionPlanEvidencePaths(f.worktree, f.home);
    mkdirSync(root, { recursive: true });
    writeFileSync(file, `${SELF_APPROVED_MARKER}\n\n${published}`);
  }
  return f;
}

async function removed(f, live = {}) {
  const swept = await f.sweep(live, idle);
  assert.deepEqual(swept.removed, [f.worktree], swept.leftover.join('\n'));
  assert.equal(existsSync(f.worktree), false);
}

async function kept(f, reason, live = {}, options = {}) {
  const swept = await f.sweep(live, { ...idle, ...options });
  assert.deepEqual(swept.removed, []);
  assert.equal(existsSync(f.worktree), true);
  const line = swept.leftover.join('\n');
  assert.ok(line.endsWith(reason), `${line}\nshould end with: ${reason}`);
}

const unknown = (...names) => `unknown ignored data: ${names.join(', ')}`;

test('ISS-16226 AC-93 a merged worktree left with only tables vibe wrote is removed, with no provider bound', async (t) => {
  await removed(finished(t, { [`${TABLES}/session.md`]: TABLE }));
  await removed(finished(t, { [`${TABLES}/session.md`]: TABLE, [`${TABLES}/iss-7.md`]: TABLE, 'tools/__pycache__/a.cpython-313.pyc': 'x' }));
  await removed(finished(t, Object.fromEntries(['iss-8', 'ISS-9', 'pln-3'].map((name) => [`${TABLES}/${name}.md`, TABLE])),
    { liveTicket: 'ISS-8', memberTickets: ['ISS-9'], livePlan: 'PLN-3' }));
});

test('ISS-16226 AC-93 a merged worktree left with tables and proved published plans is removed', async (t) => {
  const second = '# Second plan\n\n- step\n\n---\n\nA rule inside a plan.\n';
  await removed(planned(t, { [`${TABLES}/session.md`]: TABLE, [`${PLANS}/request-1.md`]: PLAN }));
  await removed(planned(t, { [`${TABLES}/session.md`]: TABLE, [`${PLANS}/request-1.md`]: PLAN, [`${PLANS}/request-2.md`]: second },
    { published: `${PLAN}\n---\n\n${second}`, status: 'EXECUTED' }));
  // The ticket worker adds this section to the tracker's copy after the merge, below the title or above it.
  const section = '## Production visual QA\n\nNo flags: no user interface.\n\nChecked: 2026-12-24T18:00:00Z\n';
  for (const published of [PLAN.replace('# Plan\n', `# Plan\n\n${section}`), `${section}\n${PLAN}`]) {
    await removed(planned(t, { [`${PLANS}/request-1.md`]: PLAN }, { published, status: 'EXECUTED' }));
  }
});

test('ISS-16226 AC-93 a plan that is not proved published keeps the worktree, and only that file is named', async (t) => {
  const plan = `${PLANS}/request-1.md`;
  const base = { [`${TABLES}/session.md`]: TABLE, [plan]: PLAN };
  await kept(planned(t, base, { status: 'DRAFT' }), unknown(plan));
  await kept(planned(t, base, { published: null }), unknown(plan));
  await kept(planned(t, { ...base, [plan]: `${PLAN}One more step.\n` }), unknown(plan));
  await kept(planned(t, { ...base, [plan]: 'Build the first part.\n' }), unknown(plan));
  await kept(planned(t, base, { published: `${PLAN}\n---\n\nA part cut from the local plan.\n` }), unknown(plan));
  await kept(planned(t, base, { published: `${PLAN}\n## Production visual QA\n\nNo flags: none.\n\nMore.\n` }), unknown(plan));
  await kept(planned(t, base, { published: `${PLAN}\n## Production visual QA\n\nNo flags: none.\n\n## Cut part\n\nChecked: yes\n` }), unknown(plan));
  await kept(planned(t, { ...base, [`${PLANS}/request-2.md`]: '# Never published\n' }), unknown(`${PLANS}/request-2.md`));
  await kept(planned(t, { ...base, [`${PLANS}/run.log`]: 'x', [`${PLANS}/reviews/r1.md`]: PLAN }), unknown(`${PLANS}/reviews`, `${PLANS}/run.log`));
  const unbound = planned(t, base);
  writeFileSync(unbound.sessionFile, JSON.stringify({ slug: 'session', status: 'handed-off', livePlan: 'PLN-1', livePlanStatus: 'APPROVED',
    pullRequest: { repo: unbound.pr.repo, number: unbound.pr.number, head: unbound.head }, provider: { state: 'none' } }));
  await kept(unbound, unknown(plan));
  const linked = planned(t, base);
  rmSync(path.join(linked.worktree, plan));
  put(linked.home, { 'elsewhere.md': PLAN });
  symlinkSync(path.join(linked.home, 'elsewhere.md'), path.join(linked.worktree, plan));
  await kept(linked, unknown(plan));
});

test('ISS-16226 AC-93 an unknown file beside the tables keeps the worktree, and the table is not named', async (t) => {
  const table = { [`${TABLES}/session.md`]: TABLE };
  await kept(finished(t, { ...table, 'notes.txt': 'x' }), unknown('notes.txt'));
  await kept(finished(t, { ...table, '.closedloop-ai/notes.md': 'x' }), unknown('.closedloop-ai/notes.md'));
});

test('ISS-16226 AC-93 only what vibe writes in a table folder counts as a table', async (t) => {
  const table = { [`${TABLES}/session.md`]: TABLE };
  const odd = { 'data.json': '{}', 'other.md': TABLE, 'session.md.12.tmp': TABLE, 'iss-7.md': 'my notes\n' };
  for (const [name, text] of Object.entries(odd)) {
    await kept(finished(t, { ...table, [`${TABLES}/${name}`]: text }), unknown(`${TABLES}/${name}`));
  }
  for (const folder of ['old', 'iss-7.md']) {
    await kept(finished(t, { ...table, [`${TABLES}/${folder}/session.md`]: TABLE }), unknown(`${TABLES}/${folder}`));
  }
  for (const root of ['private', '.notes']) {
    await kept(finished(t, { [`${root}/decision-tables/session.md`]: TABLE }), unknown(`${root}/decision-tables/session.md`));
  }
  for (const name of ['session.md', 'iss-7.md']) {
    const f = finished(t, name === 'session.md' ? { [`${TABLES}/iss-7.md`]: TABLE } : table);
    put(f.home, { 'elsewhere.md': TABLE });
    symlinkSync(path.join(f.home, 'elsewhere.md'), path.join(f.worktree, TABLES, name));
    await kept(f, unknown(`${TABLES}/${name}`));
  }
  const folder = finished(t, {});
  mkdirSync(path.join(folder.worktree, '.closedloop-ai'));
  put(folder.home, { 'tables/session.md': TABLE });
  symlinkSync(path.join(folder.home, 'tables'), path.join(folder.worktree, TABLES));
  await kept(folder, unknown(`${TABLES}/session.md`));
});

test('ISS-16226 AC-93 tables excuse nothing else: an edited file, a new file, a later commit or a running process', async (t) => {
  const tables = () => finished(t, { [`${TABLES}/session.md`]: TABLE });
  const edited = tables();
  writeFileSync(path.join(edited.worktree, 'README.md'), 'edited\n');
  await kept(edited, 'worktree has dirty or untracked files');
  const untracked = tables();
  put(untracked.worktree, { 'draft.md': 'x' });
  await kept(untracked, 'worktree has dirty or untracked files');
  const later = tables();
  git(later.worktree, 'commit', '-q', '--allow-empty', '-m', 'local only');
  await kept(later, 'Git worktree branch, head or common dir changed');
  await kept(tables(), 'session, process or lock remains active', {}, { processCwds: () => [4242] });
});

test('ISS-16226 AC-93 only a PR read as merged in the same pass, at the recorded head, releases the tables', async (t) => {
  const tables = () => finished(t, { [`${TABLES}/session.md`]: TABLE });
  const named = unknown(`${TABLES}/session.md`);
  await kept(tables(), named, { state: 'CLOSED' });
  await kept(tables(), 'PR remains open', { state: 'OPEN' });
  await kept(tables(), 'live PR identity changed', { head: 'b'.repeat(40) });
  await kept(tables(), 'live PR identity changed', { number: 43 });
  await kept(tables(), 'PR state is unreadable', {}, { readPr: async () => { throw new Error('PR state is unreadable'); } });
  const changing = tables();
  let reads = 0;
  await kept(changing, named, {}, { readPr: async () => ({ ...changing.pr, state: (reads += 1) === 1 ? 'MERGED' : 'CLOSED' }) });
  assert.equal(reads, 2);
  await removed(planned(t, { [`${PLANS}/request-1.md`]: PLAN }), { state: 'CLOSED' });
});
