import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Capability, TRACKER_SERVICE } from "./contracts.js";
import { formatReviewContext } from "../../../plugins/vibe/lib/handoff/scripts/review-context.mjs";

/** Include the fixture tracker's original read on review launches; other roles keep their original input. */
export function withReviewCriteria(input: Record<string, unknown>, directory: string): Record<string, unknown> {
  if (typeof input.input !== "string" || !/^vibe-(?:.*-reviewer|verify-worker)$/.test(String(input.agentName))) return input;
  const slug = "TASK-71";
  const read = { slug, latestVersion: 2, version: { version: 2, content: "## Acceptance criteria\n- [ ] Preserve the original label." } };
  const ruling = "- Ruling 2026-01-03 (ticket: original): TASK-71 keeps the label on mobile.";
  const snapshot = join(directory, "review-ticket.json");
  writeFileSync(snapshot, JSON.stringify(read));
  const program = join(directory, "rulings.md");
  writeFileSync(program, ruling);
  return { ...input, input: input.input + "\n\n" + formatReviewContext(slug, snapshot, program) };
}

export const graph: Capability[] = [{ name: "mcp__custom_graph__sync_status", service: "graph", operation: "sync_status", access: "read" }];
export const liveReads: Capability[] = ["get_document", "get_me"].map((operation) => ({
  name: `mcp__live_workspace__${operation}`, service: TRACKER_SERVICE, operation, access: "read" }));
/** The graph read 123c0d90 (ISS-14116) made bindable and the change-worker prompt mandatory. */
export const testsForChanges: Capability = { name: "mcp__custom_graph__code_tests_for_changes", service: "graph",
  operation: "code_tests_for_changes", access: "read" };
/** A record write the provider offers but no change-worker action declares. */
export const updateDocument: Capability = { name: "mcp__live_workspace__update_document", service: TRACKER_SERVICE,
  operation: "update_document", access: "write" };
export const recordWrite: Capability = { name: "mcp__live_workspace__create_document_version", service: TRACKER_SERVICE, operation: "create_document_version", access: "write" };
export const bundleDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins/vibe/skills/vibe/scripts/dist");

/** Owns a session repository's Git identity so later commits never depend on the host's configuration. */
/** The ClosedLoop provider bound, as in the repository these fixtures model (its plans stay in `.closedloop-ai/`). */
export const PROVIDER_BINDING = { state: "bound", name: "vibe-closedloop-provider",
  root: resolve(import.meta.dirname, "../../../plugins/vibe-closedloop-provider"),
  capabilities: ["tickets", "plans", "graph", "memory", "recipes"] };

export function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workers-test-")));
  const worktree = join(base, "session");
  mkdirSync(worktree);
  execFileSync("git", ["init", "-b", "vibe/test"], { cwd: worktree, stdio: "ignore" });
  const metadata = join(worktree, ".git");
  // Apply the fixture identity and foreground maintenance policy in a single write.
  writeFileSync(join(metadata, "config"), "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n" +
    "[maintenance]\n\tautoDetach = false\n[gc]\n\tautoDetach = false\n", { flag: "a" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "Fixture initial state"], { cwd: worktree, stdio: "ignore" });
  writeFileSync(join(metadata, "vibe-session.json"), JSON.stringify({ worktree, branch: "vibe/test", provider: PROVIDER_BINDING, flagKeys: { surfaces: [] } }));
  const agentRoot = join(base, "vibe");
  mkdirSync(join(agentRoot, "agents"), { recursive: true });
  mkdirSync(join(agentRoot, ".claude-plugin"));
  mkdirSync(join(agentRoot, ".codex-plugin"));
  const version = JSON.parse(readFileSync(resolve(bundleDirectory, "../../../..", ".codex-plugin/plugin.json"), "utf8")).version;
  writeFileSync(join(agentRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version }));
  writeFileSync(join(agentRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version }));
  writeAgent(agentRoot, "vibe-change-worker", "Read, Write, Edit, Grep, Glob, Bash, Skill, SendMessage, Agent");
  writeAgent(agentRoot, "vibe-guardrails-reviewer", "Read, Grep, Glob, Bash, Skill");
  writeAgent(agentRoot, "vibe-prototype-worker", "Read, Write, Grep, Glob, Bash, Skill");
  writeAgent(agentRoot, "vibe-requirements-worker", "Read, Grep, Glob, Bash");
  writeAgent(agentRoot, "vibe-setup-worker", "Read, Write, Edit, Grep, Glob, Bash");
  writeAgent(agentRoot, "vibe-ticket-worker", "Read, Write, Edit, Grep, Glob, Bash");
  writeAgent(agentRoot, "vibe-environment-worker", "Read, Write, Edit, Grep, Glob, Bash");
  mkdirSync(join(agentRoot, "skills/vibe/scripts"), { recursive: true });
  for (const script of ["tested-head.mjs", "preview-capabilities.mjs"]) {
    symlinkSync(resolve(bundleDirectory, "..", script), join(agentRoot, "skills/vibe/scripts", script));
  }
  const bin = join(base, "bin");
  mkdirSync(bin);
  // The launcher calls these cheap preflights on every turn. Reserve the Node fixture for real turns.
  writeFileSync(join(bin, "claude"), String.raw`#!/bin/bash
if [[ "$1" == auth && "$2" == status ]]; then
  if [[ "$FAKE_CLAUDE_SIGNED_OUT" == 1 ]]; then printf '%s\n' '{"loggedIn":false}'; exit 1; fi
  printf '%s\n' '{"loggedIn":true}'
  exit 0
fi
if [[ "$1" == --version ]]; then printf '%s\n' '2.1.316 (Claude Code)'; exit 0; fi
IFS= read -r -d '' fixture_body <<'VIBE_CLAUDE_FIXTURE'
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const option = key => args[args.indexOf(key) + 1];
const id = option(args.includes('--resume') ? '--resume' : '--session-id');
const dropped = (process.env.FAKE_CLAUDE_DROP_SERVER || '').split(',').filter(Boolean);
const startsFile = path.join(process.cwd(), '.git', 'fake-mcp-starts.jsonl');
const pendingUnlessWaited = process.env.FAKE_CLAUDE_PENDING_UNLESS_WAITED === '1';
const mcpWait = process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS;
// FAKE_CLAUDE_PENDING_TIMES=<n>: the connection stays pending for the first n starts, then connects.
const pendingTimes = Number(process.env.FAKE_CLAUDE_PENDING_TIMES || 0);
const trackStartup = process.env.FAKE_CLAUDE_PENDING_FOREVER === '1' || pendingUnlessWaited || pendingTimes > 0
  || ['1', 'stall-retry'].includes(process.env.FAKE_CLAUDE_PENDING_ONCE) || process.env.FAKE_CLAUDE_FAILED_SERVER === '1';
const starts = trackStartup && fs.existsSync(startsFile)
  ? fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
// Models a connection that is slower than Claude's default startup hold but within a held wait (ISS-14394).
const pending = process.env.FAKE_CLAUDE_PENDING_FOREVER === '1'
  || (['1', 'stall-retry'].includes(process.env.FAKE_CLAUDE_PENDING_ONCE) && starts === 0)
  || starts < pendingTimes
  || (pendingUnlessWaited && !(Number(mcpWait) >= 30000));
const failedServer = process.env.FAKE_CLAUDE_FAILED_SERVER === '1';
if (trackStartup) fs.appendFileSync(startsFile, JSON.stringify({ id, pending, failedServer, mcpWait }) + '\n');
let initTools = (option('--tools') || '').split(',').filter(tool =>
  !(pending || failedServer || dropped.includes('custom_graph')) || !tool.startsWith('mcp__custom_graph__'));
if (process.env.FAKE_CLAUDE_HYPHENATE_MCP === '1') {
  initTools = [...new Set(initTools.map(tool => tool.startsWith('mcp__')
    ? tool.slice(0, tool.lastIndexOf('__') + 2) + tool.slice(tool.lastIndexOf('__') + 2).replaceAll('_', '-')
    : tool))];
}
if (process.env.FAKE_CLAUDE_NORMALIZE_MCP === '1') {
  initTools = [...new Set(initTools.map(tool => tool.startsWith('mcp__') ? tool.replaceAll('-', '_') : tool))];
}
if (process.env.FAKE_CLAUDE_PENDING_ONCE === 'stall-retry' && args.includes('--resume')) {
  setInterval(() => {}, 1000);
  return;
}
const mcpStatus = pending ? 'pending' : failedServer ? 'failed' : dropped.includes('custom_graph') ? null : 'connected';
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, tools: initTools,
  mcp_servers: mcpStatus ? [{ name: 'custom_graph', status: mcpStatus }] : [] }) + '\n');
if (pending || failedServer) { setInterval(() => {}, 1000); return; }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const payload = JSON.parse(input);
  const definition = JSON.parse(fs.readFileSync(option('--agents'), 'utf8'));
  const proof = { args, payload, definition, pid: process.pid, launchedAgent: process.env.VIBE_LAUNCHED_AGENT ?? null };
  fs.appendFileSync(path.join(process.cwd(), '.git', 'fake-proof.jsonl'), JSON.stringify(proof) + '\n');
  if (payload.input === 'PUBLISHER_FOOTER_CONTROL'
    && definition[option('--agent')].prompt.includes('Never start another implementation writer, commit, or push.')) {
    process.stdout.write(JSON.stringify({ type: 'result', session_id: id, is_error: false,
      result: JSON.stringify({ status: 'BLOCKED', summary: 'Publisher is still forbidden to push' }) }) + '\n');
    return;
  }
  let discardReceipt;
  if (payload.input === 'DISCARD_OWNED_FIXTURE') {
    const target = payload.discardTarget.worktree;
    const cp = require('node:child_process');
    const metadata = cp.execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: target, encoding: 'utf8' }).trim();
    if (!fs.existsSync(path.join(metadata, 'vibe-record-turn.lock'))
      || !fs.existsSync(path.join(process.cwd(), '.git', 'vibe-record-turn.lock'))) process.exit(2);
    discardReceipt = JSON.parse(cp.execFileSync(process.execPath,
      [${JSON.stringify(resolve(bundleDirectory, "../vibe-sessions.mjs"))}, 'discard', '--worktree', target, '--confirm'],
      { cwd: process.cwd(), encoding: 'utf8' }));
  }
  if (payload.input.includes('STARTUP_FAILURE')) process.exit(2);
  if (payload.input.includes('AUTH_EXPIRED')) {
    process.stderr.write('Failed to authenticate: OAuth session expired and could not be refreshed\n');
    process.exit(1);
  }
  if (payload.input.includes('WAIT_FOR_CANCEL')) { setInterval(() => {}, 1000); return; }
  if (payload.input.includes('STDERR_EXIT')) {
    process.stderr.write('starting\nline two\nline three\nline four\nline five\nError: hook refused the write (refusal R-31)\n');
    process.exit(3);
  }
  // TOOL_WAIT_<ms>x<count>: that many tool calls, one after another, each running <ms>.
  const toolWait = /TOOL_WAIT_(\d+)(?:x(\d+))?/.exec(payload.input);
  for (let call = 0; toolWait && call < Number(toolWait[2] ?? 1); call += 1) {
    fs.writeSync(1, JSON.stringify({ type: 'assistant', session_id: id,
      message: { content: [{ type: 'tool_use', id: 'toolu_fixture_' + call, name: 'Bash', input: {} }] } }) + '\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(toolWait[1]));
    fs.writeSync(1, JSON.stringify({ type: 'user', session_id: id,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture_' + call, content: 'ok' }] } }) + '\n');
  }
  // LOAD_GATE_<ms>x<count>: that many tool calls, each polling the real load gate at load 75 on 8 cores for up to <ms>.
  // The last call finds the machine idle when the count is over one.
  const gate = /LOAD_GATE_(\d+)x(\d+)/.exec(payload.input);
  for (let call = 1; gate && call <= Number(gate[2]); call += 1) {
    const load = call > 1 && call === Number(gate[2]) ? 1 : 75;
    fs.writeSync(1, JSON.stringify({ type: 'assistant', session_id: id,
      message: { content: [{ type: 'tool_use', id: 'toolu_gate_' + call, name: 'Bash', input: {} }] } }) + '\n');
    const waited = require('node:child_process').spawnSync('bash', ['-c',
      'echo $$ >> .git/gate-pids; (sh -c "echo \\\\$PPID" >> .git/gate-pids; until bash "$1" --evaluate "$3" 8 >/dev/null 2>&1; do '
        + '[ "$2" -gt 0 ] || exit 4; set -- "$1" $(($2 - 1)) "$3"; sleep 0.2; done); code=$?; exit $code',
      'gate', ${JSON.stringify(resolve(bundleDirectory, "../../../fleet-orchestrator/scripts/load-check.sh"))}, String(Number(gate[1]) / 200), String(load)]);
    fs.appendFileSync(path.join(process.cwd(), '.git', 'gate-exits'), waited.status + '\n');
    fs.writeSync(1, JSON.stringify({ type: 'user', session_id: id,
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_gate_' + call, content: String(waited.status) }] } }) + '\n');
  }
  if (payload.input.includes('USAGE_')) {
    const overage = payload.input.includes('USAGE_OVERAGE');
    const rejected = payload.input.includes('USAGE_REJECTED');
    fs.writeSync(1, JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: rejected ? 'rejected' : 'allowed',
      rateLimitType: 'seven_day', resetsAt: 1793044800, isUsingOverage: overage } }) + '\n');
    if (overage || rejected) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  }
  if (payload.input.includes('INVALID_OUTPUT')) { process.stdout.write('invalid\n'); process.exit(0); }
  if (payload.input.includes('STRUCTURED_RETRY_AFTER_WRITE')) {
    fs.writeFileSync(path.join(process.cwd(), '.git', 'fake-external-write'), 'written');
    process.stdout.write(JSON.stringify({ type: 'result', session_id: id, is_error: true,
      terminal_reason: 'structured_output_retry_exhausted' }) + '\n');
    return;
  }
  let status = 'DONE';
  if (payload.input.includes('PERSON_FIRST')) status = 'NEEDS_PERSON';
  if (payload.input.includes('PLAN_FIRST')) status = 'PLAN';
  if (payload.input.includes('STORIES_FIRST')) status = 'STORIES_READY';
  if (payload.input.includes('PLACEMENT_FIRST')) status = 'NEEDS_STORYBOOK';
  let mainSyncResult;
  if (payload.input.startsWith('MAIN_SYNC_')) {
    const cp = require('node:child_process');
    const action = payload.input.slice('MAIN_SYNC_'.length).toLowerCase();
    const script = action === 'prepare' ? ${JSON.stringify(resolve(bundleDirectory, "../commit-worktree.mjs"))}
      : ${JSON.stringify(resolve(bundleDirectory, "../vibe-sessions.mjs"))};
    const command = action === 'prepare' ? ['--prepare-main-sync', '--worktree', process.cwd()]
      : action === 'request' ? ['dispatch-inputs', '--worktree', process.cwd(), '--out', path.join(process.cwd(), '.git', 'sdk-request.json')]
      : ['main-sync-' + action, '--worktree', process.cwd()];
    const response = cp.spawnSync(process.execPath, [script, ...command], {
      cwd: process.cwd(), encoding: 'utf8', input: JSON.stringify({context:payload.operationContext}) });
    mainSyncResult = JSON.parse(response.stdout);
    status = response.status === 0 ? (mainSyncResult.mainSync?.status || 'DONE') : 'BLOCKED';
  }
  const reportedId = payload.input.includes('WRONG_ID') ? '11111111-1111-4111-8111-111111111111' : id;
  const compact = { status, summary: 'fixture result', data: { inputSeen: true } };
  if (option('--agent') === 'vibe:vibe-environment-worker' && status === 'DONE') {
    const cp = require('node:child_process');
    const crypto = require('node:crypto');
    const proofPath = path.join(process.cwd(), '.git', 'preview-probe.txt');
    fs.writeFileSync(proofPath, 'provider measured app preview');
    const evidence = { path: proofPath, sha256: crypto.createHash('sha256').update(fs.readFileSync(proofPath)).digest('hex') };
    const source = JSON.parse(cp.execFileSync(process.execPath,
      [${JSON.stringify(resolve(bundleDirectory, "..", "tested-head.mjs"))}, 'source', process.cwd()], { encoding: 'utf8' }));
    const receiptPath = path.join(process.cwd(), '.git', 'preview-receipt.json');
    fs.writeFileSync(receiptPath, JSON.stringify({ schema: 1, producer: 'runtime-provider', environmentId: 'fixture-preview',
      requestId: payload.requestId, source, probes: { 'app-preview': { status: 'available', producer: 'runtime-provider', evidence } } }));
    compact.data.previewReceipt = receiptPath;
    compact.data.environmentId = 'fixture-preview';
  }
  if (payload.input.includes('LONG_SUMMARY')) compact.summary = 'x'.repeat(5000);
  if (payload.input.includes('LARGE_DATA')) compact.data = { blob: 'y'.repeat(20 * 1024) };
  const declaredSchema = args.includes('--json-schema') ? JSON.parse(option('--json-schema')) : null;
  const declaredSummaryLimit = declaredSchema?.properties?.summary?.maxLength;
  if (typeof declaredSummaryLimit === 'number' && compact.summary.length > declaredSummaryLimit) {
    process.stdout.write(JSON.stringify({ type: 'result', session_id: id, is_error: true,
      terminal_reason: 'structured_output_retry_exhausted' }) + '\n');
    return;
  }
  if (payload.input.includes('REVIEW_RECEIPT')) {
    const graphTool = option('--tools').split(',').find(tool => tool.startsWith('mcp__custom_graph__'));
    process.stdout.write(JSON.stringify({ type: 'assistant', session_id: id,
      message: { content: [{ type: 'tool_use', name: graphTool }] } }) + '\n');
    compact.data.findings = [];
    if (payload.input.includes("REVIEW_CONFLICT")) compact.data.findings.push({
      contradicts: "Preserve the original label.", question: "Should the label change?", blocking: true, id: "one", evidence: "Label differs." });
    if (payload.input.includes("REVIEW_PARAPHRASE")) compact.data.questions = [{ kind: "QUESTION",
      contradicts: "a paraphrase of the label ruling", question: "Should the label change?" }];
  }
  if (mainSyncResult) compact.data.mainSyncResult = mainSyncResult;
  if (discardReceipt) compact.data.discardReceipt = discardReceipt;
  const result = { type: 'result', session_id: reportedId, is_error: false,
    result: JSON.stringify(compact) };
  if (payload.input.includes('PERMISSION_DENIAL')) {
    result.subtype = 'success';
    result.terminal_reason = 'completed';
    result.structured_output = compact;
    result.permission_denials = [{ tool_name: 'Bash', tool_input: 'private denial input' }];
  }
  if (payload.input.includes('TOOL_USE_STOP')) result.stop_reason = 'tool_use';
  if (payload.input.includes('REVIEW_SOURCE_CHANGE')) {
    const cp = require('node:child_process');
    fs.writeFileSync(path.join(process.cwd(), 'review-source-change.txt'), 'changed during review\n');
    cp.execFileSync('git', ['add', 'review-source-change.txt'], { cwd: process.cwd() });
    cp.execFileSync('git', ['commit', '-m', 'Change during review'], { cwd: process.cwd(), stdio: 'ignore' });
  }
  const schemaTool = definition[option('--agent')].tools.includes('StructuredOutput')
    && option('--tools').split(',').includes('StructuredOutput')
    && option('--allowedTools').split(',').includes('StructuredOutput');
  if (payload.input.includes('FENCED_RESULT')) {
    result.result = '\x60\x60\x60json\n' + JSON.stringify(compact) + '\n\x60\x60\x60';
    if (schemaTool && args.includes('--json-schema')) result.structured_output = compact;
  }
  if (payload.input.includes('INVALID_STRUCTURED')) result.structured_output = { status: 'DONE' };
  if (payload.input.includes('INVALID_REPORT_STATUS')) {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use',
      name: 'StructuredOutput', input: { status: 'Research report: the first branch contains the needed source history.' } }] } }) + '\n');
    result.is_error = true;
    result.terminal_reason = 'structured_output_retry_exhausted';
    delete result.result;
  }
  process.stdout.write(JSON.stringify(result) + '\n');
});
VIBE_CLAUDE_FIXTURE
exec node -e "$fixture_body" -- claude-fixture "$@"
`, { mode: 0o700 });
  chmodSync(join(bin, "claude"), 0o700);
  return { base, worktree, metadata, agentRoot, bin, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export function writeAgent(root: string, name: string, tools: string) {
  writeFileSync(join(root, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Fixture role\nmodel: sonnet\ntools: ${tools}\nskills: closedloop-core:plan-structure\n---\nCanonical fixture prompt for ${name}.\n`);
}

export function readProof(metadata: string) {
  const lines = readFileSync(join(metadata, "fake-proof.jsonl"), "utf8").split("\n");
  // The fixture appends the newline with each record. A stop can cut off only the unfinished suffix.
  lines.pop();
  return lines.map((line) => JSON.parse(line) as { args: string[]; payload: { input: string; mode: string;
      authority: { testAuthoringAuthorized: boolean; testRepairAuthorized: boolean } }; pid: number; launchedAgent: string | null;
      definition: Record<string, { model: string; tools: string[]; prompt: string }> });
}

/**
 * Maintenance must finish with its Git command before synchronous fixture teardown. A recent Git (2.56 measured)
 * passes maintenance.autoDetach to the automatic maintenance child as `--no-detach`; an older one (2.39 measured, as
 * a cloud lane's host may run) passes neither flag and `git gc --auto` decides from gc.autoDetach, so both are off.
 */
export function keepFixtureMaintenanceForeground(directory: string): void {
  for (const key of ["maintenance.autoDetach", "gc.autoDetach"]) {
    execFileSync("git", ["config", key, "false"], { cwd: directory, stdio: "ignore" });
  }
}

/** One production Claude launcher run on `value`'s fixture, through the bundled entry, with the fake `claude` first on PATH. */
export function runClaudeWorker(value: ReturnType<typeof fixture>, input: Record<string, unknown>, entry = join(bundleDirectory, "claude-worker.mjs"),
  extraEnv: Record<string, string> = {}, includeReviewCriteria = true) {
  return spawnSync(process.execPath, [entry], {
    input: JSON.stringify(claudeWorkerRequest(value, input, includeReviewCriteria)),
    encoding: "utf8", env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}`, ...extraEnv }, timeout: 10000,
  });
}

function claudeWorkerRequest(value: ReturnType<typeof fixture>, input: Record<string, unknown>, includeReviewCriteria = true) {
  return { worktree: value.worktree, agentRoot: value.agentRoot,
    agentName: "vibe-change-worker", capabilities: graph, mode: "request", requestId: "first",
    ...(includeReviewCriteria ? withReviewCriteria(input, value.base) : input) };
}

/** Run successful fixture turns in sequence with one startup of the bundled launcher. */
export function runClaudeWorkerTurns(value: ReturnType<typeof fixture>, turns: Array<Record<string, unknown>>, env = {}) {
  const driver = `import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { runWorker } = await import(pathToFileURL(process.argv[2]).href);
const results = [];
for (const request of JSON.parse(readFileSync(0, "utf8"))) {
  const result = await runWorker(request);
  if (result.status === "BLOCKED" || result.status === "FAILED") throw new Error(JSON.stringify(result));
  results.push(result);
}
process.stdout.write(JSON.stringify(results));`;
  const script = join(value.base, "fixture-turns.mjs");
  writeFileSync(script, driver);
  const child = spawnSync(process.execPath, [script, join(bundleDirectory, "claude-worker.mjs")], {
    input: JSON.stringify(turns.map(turn => claudeWorkerRequest(value, turn))),
    encoding: "utf8", env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}`, ...env }, timeout: 10000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr || child.stdout);
  return JSON.parse(child.stdout) as Array<{ sessionId: string }>;
}

/** The model of the last launch: the `--model` argument and the model in the definition handed to `--agents`. */
export function launchedModel(value: ReturnType<typeof fixture>, agent = "vibe:vibe-change-worker") {
  const proof = readProof(value.metadata).at(-1);
  return { flag: proof?.args[(proof?.args.indexOf("--model") ?? -1) + 1], definition: proof?.definition[agent]?.model };
}
