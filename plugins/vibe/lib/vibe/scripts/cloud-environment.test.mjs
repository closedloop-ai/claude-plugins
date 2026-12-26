import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_ENV_VAR, checkCloudSetup, CloudSetupError, createRefusal, resolveClaudeEnvironment, resolveClaudeRoutinePoolSize, sessionInitError } from './cloud-environment.mjs';
import { measureE2eIdentity } from './cloud-e2e-identity.mjs';
import { confirmCloudEnvironment } from './cloud-validation-environment.mjs';
import { pollTask, remoteTrigger, startClaude } from './cloud-worker.mjs';
import { readLedger } from './cloud-routines.mjs';

const REQUEST_ENV = 'env_01FromRequest';
const VAR_ENV = 'env_01FromVariable';
const CONFIG_ENV = 'env_01FromConfig';

/** A fleet home with no config.env, or one setting CLOUD_CLAUDE_ENV. */
function fleetHome(t, configured) {
  const home = mkdtempSync(path.join(tmpdir(), 'cloud-env-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (configured) writeFileSync(path.join(home, 'config.env'), `CODEX_MODEL=x\nCLOUD_CLAUDE_ENV="${configured}"\n`);
  return home;
}

const httpError = (status) => Object.assign(new Error(`RemoteTrigger failed: HTTP ${status}`), { httpStatus: status });

/** A RemoteTrigger stand-in recording calls; `overrides[action]` returns a value or throws. */
function fakeRemote(overrides = {}) {
  const calls = [];
  const remote = (action, payload) => {
    calls.push({ action, payload });
    if (overrides[action]) return overrides[action](payload);
    if (action === 'create') return { trigger: { id: 'routine_e', mcp_connections: [] } };
    if (action === 'update') return { trigger: { id: 'routine_e', mcp_connections: [] } };
    if (action === 'run') return { run_id: 'run_e', session_id: 'session_e' };
    if (action === 'list') return { data: [] };
    throw new Error(`unexpected ${action}`);
  };
  return { calls, remote };
}

/** A fixture home for the routine ledger and lock, never the real one. */
function ledgerHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'cloud-env-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const dispatchRequest = (fields = {}) => ({ ticket: 'ISS-1', provider: 'claude', model: 'claude-sonnet-5-5', repository: 'acme/local-fork', connectorAllowlist: [], ...fields });

test('the environment comes from the request, then the variable, then the fleet config, and that id is the one sent', async (t) => {
  const home = fleetHome(t, CONFIG_ENV);
  const env = { FLEET_HOME: home, [CLAUDE_ENV_VAR]: VAR_ENV };
  assert.deepEqual(resolveClaudeEnvironment({ claudeEnvironment: REQUEST_ENV }, { env }), { id: REQUEST_ENV, source: 'request claudeEnvironment' });
  assert.deepEqual(resolveClaudeEnvironment({}, { env }), { id: VAR_ENV, source: CLAUDE_ENV_VAR });
  assert.deepEqual(resolveClaudeEnvironment({ claudeEnvironment: ' ' }, { env: { FLEET_HOME: home, [CLAUDE_ENV_VAR]: '' } }),
    { id: CONFIG_ENV, source: `CLOUD_CLAUDE_ENV in ${path.join(home, 'config.env')}` });

  for (const [request, expected] of [[dispatchRequest({ claudeEnvironment: REQUEST_ENV }), REQUEST_ENV], [dispatchRequest(), VAR_ENV]]) {
    const { calls, remote } = fakeRemote();
    const started = await startClaude(request, 'brief', { remote, env, home: ledgerHome(t) });
    assert.equal(calls[0].action, 'create');
    assert.equal(calls[0].payload.body.job_config.ccr.environment_id, expected);
    assert.equal(started.environment.id, expected, 'the receipt records the environment used');
  }
});

test("a FLEET_HOME that names a program folder uses its own setting first, then its fleet home's", (t) => {
  const home = fleetHome(t, REQUEST_ENV);
  const program = path.join(home, 'programs', 'demo');
  mkdirSync(program, { recursive: true });
  const env = { FLEET_HOME: program };
  assert.equal(resolveClaudeEnvironment({}, { env }).id, REQUEST_ENV);
  writeFileSync(path.join(program, 'config.env'), `CLOUD_CLAUDE_ENV=${VAR_ENV}\nCLOUD_CLAUDE_ROUTINE_POOL_SIZE=5\n`);
  assert.equal(resolveClaudeEnvironment({}, { env }).id, VAR_ENV);
  assert.equal(resolveClaudeRoutinePoolSize({ env }), 5);
  const advice = checkCloudSetup({}, { remote: fakeRemote().remote, env }).checks.find((row) => row.check === 'lane-tools').detail;
  assert.ok(advice.includes(` in ${path.join(program, 'config.env')}.`), `the advice names the file that sets it: ${advice}`);
});

test('a missing environment names each file read and only the fixes the caller accepts', (t) => {
  const home = fleetHome(t);
  const program = path.join(home, 'programs', 'demo');
  mkdirSync(program, { recursive: true });
  const refusal = (request) => {
    try { return resolveClaudeEnvironment(request, { env: { FLEET_HOME: program } }); } catch (error) { return error.message; }
  };
  assert.ok(refusal({}).endsWith(`Looked in ${path.join(program, 'config.env')} and ${path.join(home, 'config.env')}.`), refusal({}));
  assert.match(refusal({}), /or "claudeEnvironment" in the request/);
  assert.doesNotMatch(refusal({ mainSync: { witness: {} } }), /claudeEnvironment/);
});

test('with no environment configured, or a malformed one, nothing is sent and the named error carries the fix', async (t) => {
  const env = { FLEET_HOME: fleetHome(t) };
  const { calls, remote } = fakeRemote();
  const home = ledgerHome(t);
  await assert.rejects(startClaude(dispatchRequest(), 'brief', { remote, env, home }), (error) => {
    assert.equal(error.code, CloudSetupError.EnvMissing);
    assert.match(error.message, /^CLOUD_ENV_MISSING: no Claude cloud environment is configured, and none is sent by default\. Fix: set VIBE_CLOUD_CLAUDE_ENV=<env id>, or CLOUD_CLAUDE_ENV=<env id> in the fleet home's config\.env/);
    return true;
  });
  await assert.rejects(startClaude(dispatchRequest({ claudeEnvironment: 'default' }), 'brief', { remote, env, home }), (error) => {
    assert.equal(error.code, CloudSetupError.EnvInvalid);
    assert.match(error.message, /default \(request claudeEnvironment\) is not an environment id/);
    return true;
  });
  assert.deepEqual(calls, [], 'no RemoteTrigger call without a valid environment');
});

test('a refused create is named: an environment this account cannot use, or a refused sign-in', async (t) => {
  const env = { FLEET_HOME: fleetHome(t) };
  const home = ledgerHome(t);
  const request = dispatchRequest({ claudeEnvironment: REQUEST_ENV });
  const unknown = fakeRemote({ create: () => { throw httpError(401); } });
  await assert.rejects(startClaude(request, 'brief', { remote: unknown.remote, env, home }), (error) => {
    assert.equal(error.code, CloudSetupError.EnvUnknown);
    assert.match(error.message, /create was refused \(HTTP 401\) for Claude environment env_01FromRequest \(request claudeEnvironment\) while this account's routine list answers/);
    return true;
  });
  assert.deepEqual(unknown.calls.map((call) => call.action), ['create', 'list'], 'nothing is fired after a refused create');
  const missing = fakeRemote({ create: () => { throw httpError(404); } });
  await assert.rejects(startClaude(request, 'brief', { remote: missing.remote, env, home }), { code: CloudSetupError.EnvUnknown });
  const signedOut = fakeRemote({ create: () => { throw httpError(403); }, list: () => { throw httpError(403); } });
  await assert.rejects(startClaude(request, 'brief', { remote: signedOut.remote, env, home }), (error) => {
    assert.equal(error.code, CloudSetupError.AuthRefused);
    assert.match(error.message, /refused this account \(HTTP 403\)\. Fix: sign in to Claude Code again with \/login/);
    return true;
  });
  const other = fakeRemote({ create: () => { throw httpError(500); } });
  await assert.rejects(startClaude(request, 'brief', { remote: other.remote, env, home }), (error) => error.httpStatus === 500 && !error.code);
  assert.deepEqual(readLedger(home).intents.length, 1, 'only the 500, which may have created a routine, keeps its intent on record');
  const tooLarge = fakeRemote({ create: () => { throw httpError(401); }, list: () => { throw Object.assign(new Error('CLOUD_RESULT_TOO_LARGE: the routine service answered, but the reply was too large to read here'), { code: CloudSetupError.ResultTooLarge }); } });
  await assert.rejects(startClaude(request, 'brief', { remote: tooLarge.remote, env, home }), { code: CloudSetupError.EnvUnknown }, 'a list reply too large to read still shows the account answers');
});

test('a fired run that never appears is CLOUD_RUN_NOT_CREATED, naming GitHub, the environment and what the routine reports', async () => {
  const environment = { id: REQUEST_ENV, source: 'request claudeEnvironment' };
  const { remote } = fakeRemote({
    list_runs: () => ({ data: [] }),
    get: () => ({ trigger: { last_run: { status: 'ROUTINE_RUN_STATUS_FAILED', failure_reason: 'ROUTINE_RUN_FAILURE_REASON_EXAMPLE' } } }),
  });
  const receipt = { provider: 'claude', routineId: 'routine_e', runId: 'run_e', environment, startedAt: new Date().toISOString() };
  await assert.rejects(pollTask(receipt, { repository: 'acme/local-fork', maxWallMs: 60_000, pollMs: 1000 }, { remote, sleep: async () => {} }), (error) => {
    assert.equal(error.code, CloudSetupError.RunNotCreated);
    assert.match(error.message, /The routine reports last run ROUTINE_RUN_STATUS_FAILED, ROUTINE_RUN_FAILURE_REASON_EXAMPLE\./);
    assert.match(error.message, /Fix: give the Claude account access to acme\/local-fork by installing the Claude GitHub App on it, or by running \/web-setup in Claude Code; confirm env_01FromRequest \(request claudeEnvironment\)/);
    return true;
  });
});

test('ISS-15234 check and create refusal share account-scoped candidate guidance', (t) => {
  const home = ledgerHome(t);
  const env = { FLEET_HOME: fleetHome(t) };
  const identity = { accountUuid: '11111111-1111-4111-8111-111111111111',
    organizationUuid: '22222222-2222-4222-8222-222222222222' };
  const account = { uuid: identity.accountUuid, organizationUuid: identity.organizationUuid };
  const request = { claudeEnvironment: REQUEST_ENV };
  const environmentPin = { ...identity, environmentId: REQUEST_ENV };
  const candidates = ['env_Ready', 'env_Expired', 'env_Unknown', 'env_MissingTools'];
  const inventory = { data: [...candidates, 'env_Ready', 'not an id']
    .map((environment_id) => ({ job_config: { ccr: { environment_id } } })) };
  const { remote, calls } = fakeRemote({ list: () => inventory });
  const tool = { commit: 'a'.repeat(40), ref: 'refs/heads/main' };
  const now = Date.now();
  const record = (environmentId, at, scope = identity, display = true) => {
    const checks = { workspace: true, nonRoot: true, ports: true, chromium: true, gitUtc: true,
      pnpm: true, display };
    assert.ok(confirmCloudEnvironment({ home, pin: { ...scope, environmentId }, environmentId,
      tool, sessionId: 'cse_example', completed: true, now: at, outcome: {
        name: 'cloud-capabilities', exitCode: 0,
        stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: tool.commit, checks })}`,
      } }));
  };
  record('env_Ready', now);
  record('env_Expired', now - 9 * 60 * 60_000);
  record('env_Unknown', now, { ...identity, organizationUuid: '33333333-3333-4333-8333-333333333333' });
  record('env_MissingTools', now, identity, false);
  const result = checkCloudSetup(request, { remote, env, home, account, environmentPin });
  const use = result.checks.find((row) => row.check === 'environment-use');
  assert.equal(result.ok, false);
  assert.equal(use.code, CloudSetupError.EnvUnknown);
  assert.match(use.detail, /env_Ready \(current lane-tool measurements verified\)/);
  assert.match(use.detail, /env_Expired \(lane-tool measurements expired\)/);
  assert.match(use.detail, /env_Unknown \(no lane-tool measurements/);
  assert.match(use.detail, /env_MissingTools \(current lane-tool measurements incomplete or failed\)/);
  assert.match(use.detail, /Recommended pin: env_Ready/);
  for (const id of candidates) {
    assert.ok(use.detail.includes(`VIBE_CLOUD_CLAUDE_ENV=${id} node '`), id);
  }
  assert.doesNotMatch(use.detail, /not an id/);
  const refusalCalls = [];
  const refusal = createRefusal(Object.assign(httpError(404), { apiCode: 'environment_not_found' }),
    resolveClaudeEnvironment(request, { env }), (action, payload, options) => remoteTrigger(action, payload, {
      ...options,
      run: (_command, args) => {
        refusalCalls.push([action, args[args.indexOf('--max-turns') + 1], options.retryTimeouts]);
        const stdout = [
          { message: { content: [{ type: 'tool_use', name: 'RemoteTrigger', id: 'one', input: { action: 'list' } }] } },
          { message: { content: [{ type: 'tool_result', tool_use_id: 'one', content: `HTTP 200\n${JSON.stringify(inventory)}` }] } },
          { type: 'result', subtype: 'error_max_turns', is_error: true },
        ].map((event) => JSON.stringify(event)).join('\n');
        return { status: 1, stdout, stderr: '' };
      },
    }), { home, identity });
  assert.equal(refusal.code, use.code);
  assert.ok(refusal.message.endsWith(use.detail.split('Environments in use')[1]));
  assert.deepEqual(refusalCalls, [['list', '1', false]]);
  const mismatched = checkCloudSetup(request, { remote, env, home, account,
    environmentPin: { ...environmentPin, environmentId: 'env_Ready' } });
  assert.equal(mismatched.checks.find((row) => row.check === 'account-pin').ok, false);
  assert.equal(mismatched.checks.find((row) => row.check === 'environment-use').detail, use.detail);
  record('env_Expired', now);
  assert.doesNotMatch(checkCloudSetup(request, { remote, env, home, account, environmentPin })
    .checks.find((row) => row.check === 'environment-use').detail, /Recommended pin/);
  assert.deepEqual(calls.map(({ action }) => action), ['list', 'list', 'list']);
});

test('the setup check reports each environment and API result with its fix, and what it cannot check', (t) => {
  // Operator rulings 2026-11-13 (ISS-14140; q6): the check reads this machine's one recorded routine with get, and with
  // none recorded it says so without asking for a list page; the list is read only for a recorded routine gone from the account.
  const used = { data: [{ id: 'trig_a', job_config: { ccr: { environment_id: REQUEST_ENV } } }, { id: 'trig_b', job_config: { ccr: { environment_id: 'env_01Other' } } }] };
  const standing = { id: 'trig_a' };
  const recorded = { get: () => ({ trigger: used.data[0] }) };
  const gone = { get: () => { throw httpError(404); }, list: () => used };
  const ok = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: fakeRemote(recorded).remote, standing, env: { FLEET_HOME: fleetHome(t) }, identityRecipe: null });
  assert.equal(ok.ok, false, "an account-free routine read cannot prove the lane tools");
  assert.deepEqual(ok.checks.map(({ check, ok: passed }) => [check, passed]), [['environment', true], ['api', true], ['environment-setup', null], ['environment-use', true], ['github', null], ['lane-tools', false], ['chrome-account', null], ['environment-lifecycle', null]]);
  assert.match(ok.checks.at(-1).detail, /Archive state is unverified/);
  assert.match(ok.checks[2].detail, /not exercised.*did not run the environment setup script/);
  assert.match(ok.checks[3].detail, /routine trig_a on this account runs in env_01FromRequest/);
  assert.match(ok.checks[4].detail, /No GitHub connection refusal is recorded.*read-only check/);

  const setupFailed = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { standing,
    remote: fakeRemote({ get: () => ({ trigger: { ...used.data[0], last_run: { status: 'archived', turn_count: 0, failure_reason: 'setup script exited 100' } } }) }).remote,
    env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(setupFailed.ok, false);
  assert.deepEqual([setupFailed.checks[2].check, setupFailed.checks[2].code], ['environment-setup', 'CLOUD_ENV_SETUP_FAILED']);
  assert.match(setupFailed.checks[2].detail, /setup script exited 100.*Fix the environment setup script/);

  const unseen = checkCloudSetup({ claudeEnvironment: 'env_01Unseen' }, { remote: fakeRemote(gone).remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(unseen.ok, false, 'an unverified environment cannot pass setup');
  assert.equal(unseen.checks[2].ok, null);
  assert.match(unseen.checks[2].detail, /no routine on this account uses env_01Unseen yet.*this account's routines use env_01FromRequest, env_01Other/);

  const missing = checkCloudSetup({}, { remote: fakeRemote(recorded).remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(missing.ok, false);
  assert.deepEqual([missing.checks[0].ok, missing.checks[0].code], [false, CloudSetupError.EnvMissing]);
  assert.match(missing.checks[0].detail, /Fix: set VIBE_CLOUD_CLAUDE_ENV/);

  const refused = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: fakeRemote({ get: () => { throw httpError(401); } }).remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(refused.ok, false);
  assert.deepEqual([refused.checks[1].ok, refused.checks[1].code], [false, CloudSetupError.AuthRefused]);
  assert.match(refused.checks[1].detail, /Fix: sign in to Claude Code again with \/login/);
  assert.equal(refused.checks.some((entry) => entry.check === 'environment-use'), false, 'use is not judged without the routine list');

  const down = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: fakeRemote({ get: () => { throw new Error('Claude RemoteTrigger get failed: not signed in'); } }).remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.deepEqual([down.ok, down.checks[1].code], [false, CloudSetupError.ApiError]);

  const none = fakeRemote();
  const fresh = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: none.remote, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(fresh.ok, false, 'nothing recorded cannot establish lane readiness');
  assert.deepEqual(fresh.checks[1], { check: 'api', ok: null, detail: 'no vibe cloud worker routine is recorded on this machine yet; the first cloud run creates it' });
  assert.deepEqual(none.calls, [], 'no list page is read when nothing is recorded');
});

test('remoteTrigger carries the HTTP status of a refused call', (t) => {
  const stream = (body) => [
    JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'RemoteTrigger', id: 'tool_1', input: { action: 'create' } }] } }),
    JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: body }] } }),
  ].join('\n');
  const run = (body) => () => ({ status: 0, stdout: stream(body), stderr: '' });
  // A create needs an intent the routine ledger recorded first (ISS-13998).
  const home = ledgerHome(t);
  mkdirSync(path.join(home, '.codex', 'vibe', 'cloud'), { recursive: true });
  writeFileSync(path.join(home, '.codex', 'vibe', 'cloud', 'routines.json'), JSON.stringify({ schema: 'vibe.cloud-routines/1', intents: [{ token: 'intent_1' }] }));
  const recorded = { home, intent: 'intent_1' };
  assert.throws(() => remoteTrigger('create', {}, { ...recorded, run: run('HTTP 401\n{"error":"unauthorized"}') }), (error) => error.httpStatus === 401 && /create failed: HTTP 401/.test(error.message));
  assert.throws(() => remoteTrigger('create', {}, { ...recorded, run: () => ({
    status: 0, stdout: stream('HTTP 200\n{"trigger":{"id":"t"}}') + '\n{"type":', stderr: '',
  }) }), /JSON|frame/i);
  assert.deepEqual(remoteTrigger('create', {}, { ...recorded, run: run('HTTP 200\n{"trigger":{"id":"t"}}') }), { trigger: { id: 't' } });
  const mismatched = () => ({ status: 0, stderr: '', stdout: [
    JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'RemoteTrigger', id: 'tool_1', input: { action: 'create', body: { echoed: 'differently' } } }] } }),
    JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'HTTP 200\n{"trigger":{"id":"t-created"}}' }] } }),
  ].join('\n') });
  assert.deepEqual(remoteTrigger('create', { body: {} }, { ...recorded, run: mismatched }), {
    trigger: { id: 't-created' }, echoWarning: 'RemoteTrigger create called an unexpected action',
  }, 'a confirmed created routine is returned for ledger adoption even when the echoed input differs');
});

test('AC-023 RemoteTrigger reports the terminal error, last executed result and stderr', () => {
  const use = (id) => ({ type: 'tool_use', name: 'RemoteTrigger', id, input: { action: 'list' } });
  const done = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
  const event = (item) => ({ message: { content: [item] } });
  const stdout = [
    { type: 'system', subtype: 'hook_started', hook_event: 'SessionStart' },
    event(use('first')), event(done('first', 'HTTP 503\n{"error":"first result"}')),
    event(use('last')), event(done('last', 'HTTP 502\n{"error":"last result"}')),
    { type: 'result', subtype: 'error_during_execution', errors: ['terminal failure'] },
  ].map(JSON.stringify).join('\n');
  assert.throws(() => remoteTrigger('list', {}, { run: () => ({ status: 1, stdout, stderr: 'transport exhausted' }) }), (error) => {
    assert.match(error.message, /error_during_execution.*terminal failure/);
    assert.match(error.message, /HTTP 502.*last result/);
    assert.match(error.message, /transport exhausted/);
    assert.doesNotMatch(error.message, /hook_started|first result/);
    return true;
  });
});

test('AC-023 only the executed RemoteTrigger call counts, and check surfaces its verified GitHub setup refusal', async (t) => {
  const home = ledgerHome(t);
  const env = { FLEET_HOME: fleetHome(t) };
  const request = dispatchRequest({ claudeEnvironment: REQUEST_ENV });
  const githubFix = 'Connect GitHub to your claude.ai account before saving a scheduled task using a GitHub repository.';
  const calls = [];
  const remote = (action, payload, options) => {
    calls.push(action);
    assert.equal(action, 'create');
    const stdout = [
      { type: 'system', subtype: 'hook_started', hook_event: 'SessionStart' },
      { message: { content: [{ type: 'tool_use', name: 'RemoteTrigger', id: 'rejected', input: { __unparsedToolInput: '{broken' } }] } },
      { message: { content: [{ type: 'tool_use', name: 'RemoteTrigger', id: 'verified', input: { action, ...payload } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 'verified', content: 'HTTP 401\n{"error":{"code":"github_token_missing"}}' }] } },
      { type: 'result', subtype: 'error_during_execution', errors: ['request was refused'] },
    ].map(JSON.stringify).join('\n');
    return remoteTrigger(action, payload, { ...options, run: () => ({ status: 1, stdout, stderr: '' }) });
  };
  await assert.rejects(startClaude(request, 'brief', { remote, env, home }), (error) => {
    assert.equal(error.code, 'CLOUD_GITHUB_TOKEN_MISSING');
    assert.equal(error.httpStatus, 401);
    assert.ok(error.message.includes(githubFix));
    return true;
  });
  const ledger = readLedger(home);
  const requestFile = path.join(home, 'check-request.json');
  writeFileSync(requestFile, JSON.stringify(request));
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./cloud-worker.mjs', import.meta.url)), 'check', '--request', requestFile], {
    cwd: home, env: { ...env, HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(cli.status, 1, cli.error?.message ?? cli.stderr);
  const checked = JSON.parse(cli.stdout);
  assert.deepEqual(calls, ['create'], 'the setup check never creates a probe routine');
  assert.deepEqual(ledger.intents, [], 'verified HTTP refusal cannot have created a routine');
  assert.equal(checked.ok, false);
  const github = checked.checks.find(({ check }) => check === 'github');
  assert.equal(github.code, 'CLOUD_GITHUB_TOKEN_MISSING');
  assert.ok(github.detail.includes(githubFix));
  await startClaude(request, 'brief', { remote: fakeRemote().remote, env, home });
  assert.equal(readLedger(home).githubTokenMissingAt, null, 'a successful create clears prior refusal evidence');
});

const TOO_LARGE = 'CLOUD_RESULT_TOO_LARGE: the routine service answered, but the reply was too large to read here';
const tooLargeError = () => Object.assign(new Error(TOO_LARGE), { code: CloudSetupError.ResultTooLarge });

test('AC-7 (ISS-14140): the check reads this machine\'s recorded routine with get and never asks for a list page', (t) => {
  const standing = { id: 'trig_standing', name: 'vibe cloud worker' };
  const { calls, remote } = fakeRemote({
    get: ({ trigger_id }) => ({ trigger: { id: trigger_id, job_config: { ccr: { environment_id: REQUEST_ENV } } } }),
    list: () => { throw tooLargeError(); },
  });
  const result = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(result.ok, false, 'a routine alone cannot prove the lane tools');
  assert.deepEqual(calls.map((call) => call.action), ['get']);
  assert.match(result.checks[1].detail, /answers for this account \(routine trig_standing\)/);
  assert.match(result.checks[2].detail, /not exercised.*setup script/);
  assert.match(result.checks[3].detail, /routine trig_standing on this account runs in env_01FromRequest/);
  const gone = fakeRemote({ get: () => { throw httpError(404); }, list: () => ({ data: [] }) });
  const fallback = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: gone.remote, standing, env: { FLEET_HOME: fleetHome(t) } });
  assert.deepEqual(gone.calls.map((call) => call.action), ['get', 'list'], 'a recorded routine gone from the account falls back to the list');
  assert.equal(fallback.checks[1].ok, true);
});

test('AC-8 (ISS-14140): a reply too large to read is named as such in the check, with no sign-in or CLI advice', (t) => {
  for (const overrides of [{ get: () => { throw httpError(404); }, list: () => { throw tooLargeError(); } }, { get: () => { throw tooLargeError(); } }]) {
    const standing = { id: 'trig_standing' };
    const result = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: fakeRemote(overrides).remote, standing, env: { FLEET_HOME: fleetHome(t) } });
    assert.equal(result.ok, false);
    assert.deepEqual([result.checks[1].check, result.checks[1].ok, result.checks[1].code], ['api', false, 'CLOUD_RESULT_TOO_LARGE']);
    assert.equal(result.checks[1].detail, TOO_LARGE);
    assert.doesNotMatch(result.checks[1].detail, /sign in|\/login|signed in|Fix:/i);
  }
});

test('the check lists the routine-removal line when routines vibe created are still recorded for removal', (t) => {
  const line = 'CLOUD_ROUTINE_REMOVAL_PENDING: 2 routine(s) vibe created are still recorded for removal; vibe retries on the next cloud run';
  const result = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote: fakeRemote().remote, pending: line, env: { FLEET_HOME: fleetHome(t) } });
  assert.deepEqual(result.checks.filter((row) => row.ok === false).map((row) => row.check), ['lane-tools'], 'a pending removal never fails the check');
  assert.deepEqual(result.checks.at(-1), { check: 'routine-removal', ok: null, detail: line });
});

test('G9: a routine ledger that cannot be read is its own failed check, never "nothing recorded"', (t) => {
  const problem = '/home/x/.codex/vibe/cloud/routines.json is not a vibe.cloud-routines/1 ledger';
  const { calls, remote } = fakeRemote();
  const result = checkCloudSetup({ claudeEnvironment: REQUEST_ENV }, { remote, ledgerProblem: problem, env: { FLEET_HOME: fleetHome(t) } });
  assert.equal(result.ok, false);
  assert.ok(result.checks.some((entry) => entry.check === 'ledger' && entry.ok === false && entry.detail === problem));
  assert.equal(result.checks.some((entry) => /no vibe cloud worker routine is recorded/.test(entry.detail)), false);
  assert.deepEqual(calls, []);
});

test('cloud check reports key presence only from a fresh matching hosted identity measurement', (t) => {
  const home = fleetHome(t);
  const account = { uuid: '11111111-1111-4111-8111-111111111111', organizationUuid: '22222222-2222-4222-8222-222222222222' };
  const environmentPin = { accountUuid: account.uuid, organizationUuid: account.organizationUuid, environmentId: REQUEST_ENV };
  const recipe = { identityKey: 'FIXTURE_PASSWORD', containerIdentity: ['FIXTURE_CLERK_KEY', { name: 'FIXTURE_OPTIONAL', required: false }] };
  const tool = { commit: 'a'.repeat(40), ref: 'refs/heads/tooling' };
  const remote = fakeRemote({ list: () => ({ data: [{ id: 'routine', job_config: { ccr: { environment_id: REQUEST_ENV } } }] }) }).remote;
  const request = { claudeEnvironment: REQUEST_ENV };
  const read = (identityRecipe = recipe) => checkCloudSetup(request, {
    home, env: { FLEET_HOME: home, FIXTURE_CLERK_KEY: 'local-only' }, remote, account, environmentPin, identityRecipe,
  }).checks.find(row => row.check === 'web-e2e-identity');
  const record = (at) => {
    const checks = { workspace: true, nonRoot: true, ports: true, chromium: true, gitUtc: true };
    const e2eIdentity = measureE2eIdentity(recipe, { FIXTURE_PASSWORD: 'hosted-private', FIXTURE_CLERK_KEY: '' });
    assert.equal(confirmCloudEnvironment({ home, pin: environmentPin, environmentId: REQUEST_ENV, tool, sessionId: 'session-hosted',
      completed: true, now: at, outcome: { name: 'cloud-capabilities', exitCode: 0,
        stdoutTail: 'CLOUD_HOST_RUNTIME ' + JSON.stringify({ commit: tool.commit, checks, e2eIdentity }) } }), true);
  };
  assert.deepEqual(read().presence, { FIXTURE_CLERK_KEY: null, FIXTURE_PASSWORD: null });
  record(Date.now());
  const known = read();
  assert.deepEqual(known.presence, { FIXTURE_CLERK_KEY: false, FIXTURE_PASSWORD: true });
  assert.doesNotMatch(JSON.stringify(known), /local-only|hosted-private|FIXTURE_OPTIONAL/);
  assert.deepEqual(read({ identityKey: 'FIXTURE_PASSWORD' }).presence, { FIXTURE_PASSWORD: null });
  record(Date.now() - 9 * 60 * 60_000);
  assert.deepEqual(read().presence, { FIXTURE_CLERK_KEY: null, FIXTURE_PASSWORD: null });
});

test("ISS-16226 AC-128 a setup error whose output the provider cut says so and names the run's page", () => {
  const line = (kind, text) => `[2026-12-26T02:23:31Z] ${kind}: ${text}`;
  const whole = [line("env[stderr]", "ERR_PNPM_FETCH_429"), line("env[error]", "Setup script failed with exit code 1.")].join("\n");
  assert.equal(sessionInitError(whole), "Setup script failed with exit code 1.; setup output tail: ERR_PNPM_FETCH_429");
  const cut = [line("env[error]", "Setup script failed with exit code 1."),
    line("assistant", "Setup script failed with exit code 1. Script output: Fetched 25.6 kB in 0s Selecting previous\u2026 [+2117 chars]")].join("\n");
  assert.match(sessionInitError(cut), /^Setup script failed with exit code 1\.; the provider's log cuts the setup output, so the real error may be missing; the run's page at https:\/\/claude\.ai\/code has the full text; setup output tail: .*Selecting previous/);
});
