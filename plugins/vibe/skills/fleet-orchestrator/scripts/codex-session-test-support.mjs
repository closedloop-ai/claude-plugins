import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { isolatedVibeEnvironment, makeHome } from '../../vibe/scripts/test-fixtures.mjs';

export function isolateSessionTests() {
  const suite = makeHome('codex-session-suite-');
  const originalCwd = process.cwd();
  const fixtureEnv = isolatedVibeEnvironment(suite.home, {});
  const originalEnv = Object.fromEntries(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
  before(() => {
    Object.assign(process.env, fixtureEnv);
    process.chdir(suite.root);
  });
  after(() => {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    suite.cleanup();
  });
}

/** Records each request and answers from `replies[method]` (a value or a function of params). */
export function stubClient(replies) {
  const calls = [];
  return {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      const reply = replies[method];
      if (reply === undefined && (method === 'thread/turns/list' || method === 'thread/items/list')) {
        throw new Error(`method not found: ${method}`);
      }
      if (reply === undefined) throw new Error(`unexpected ${method}`);
      return typeof reply === 'function' ? reply(params) : reply;
    },
  };
}

export function workDir() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-'));
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, '$vibe resume the session for the ticket.\nProvider: none\n');
  return { dir, promptFile };
}

export function endClient(status, extra = {}) {
  return stubClient({
    'thread/read': { thread: { id: 'T1', status: { type: status === 'inProgress' ? 'active' : 'idle' } } },
    'thread/turns/list': { data: [{ id: 'U1', status }] },
    ...extra,
  });
}
