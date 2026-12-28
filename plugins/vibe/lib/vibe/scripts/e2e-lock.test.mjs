import assert from "node:assert/strict";
import { spawn as rawSpawn, spawnSync as rawSpawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUSY_EXIT, DUPLICATE_EXIT, composeProjectFor, defaultLockDir, readHolder, release,
  runningForeignCompose, sameWorktreeEntry, tryAcquire } from "./e2e-lock.mjs";
import { installOwnedBuildShim, recordBuiltTags } from "./owned-builder.mjs";
import { captureOwnedDockerResources, plannedLocalTags, removeOwnedDockerResources,
  reserveGeneratedE2E } from "./owned-docker.mjs";
import { sourceIdentity } from './tested-head.mjs';
import { readProcessIdentity } from "../../../shared/process-identity.mjs";
import { groupRunning, processRunning } from "./process-group.mjs";
import { unreapedGroup } from "../../../skills/vibe/scripts/process-gone-test-support.mjs";
import "./test-slot-isolation.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "e2e-lock.mjs");
const CHILD_TIMEOUT_MS = 60_000;
const trackedChildren = new Map();

import { commitAt, isolatedArgs } from './fixtures/e2e-lock-args.mjs';

function spawn(command, args, options = {}) {
  const child = rawSpawn(command, isolatedArgs(command, args), options);
  const lockAt = args.indexOf("--lock-dir");
  const lockDir = command === process.execPath && args[0] === SCRIPT && args[1] === "run" && lockAt >= 0
    ? path.resolve(options.cwd ?? process.cwd(), args[lockAt + 1]) : null;
  trackedChildren.set(child, { detached: options.detached === true, lockDir });
  child.once("close", () => trackedChildren.delete(child));
  return child;
}

function stopTestChild(child) {
  const owned = trackedChildren.get(child);
  if (owned?.lockDir?.startsWith(`${root}${path.sep}`)) {
    const holder = readHolder(owned.lockDir);
    if (holder?.pid === child.pid) {
      try {
        const record = JSON.parse(readFileSync(path.join(path.dirname(owned.lockDir), `e2e-cleanup-${holder.token}.json`), 'utf8'));
        const gate = record.child;
        if (record.owner?.pid === child.pid && gate?.pgid === gate?.pid && gate.pgid > 1 && gate.identity === readProcessIdentity(gate.pid)) {
          process.kill(-gate.pgid, "SIGKILL");
        }
      } catch { /* No live child group owned by this fixture. */ }
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { if (owned?.detached && child.pid > 1) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
  catch { /* Already exited. */ }
}

function spawnSync(command, args, options = {}) {
  const boundedArgs = command === process.execPath && args?.[0] === SCRIPT && args?.[1] === "run" && !args.includes("--wait-seconds")
    ? [...args.slice(0, 2), "--wait-seconds", "5", ...args.slice(2)] : args;
  return rawSpawnSync(command, isolatedArgs(command, boundedArgs), { ...options, timeout: options.timeout ?? CHILD_TIMEOUT_MS });
}

async function waitForClose(child, step, timeoutMs = 30_000) {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stopTestChild(child);
      reject(new Error(`${step} did not close within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
}

afterEach(async () => {
  const children = [...trackedChildren.keys()];
  for (const child of children) stopTestChild(child);
  await Promise.allSettled(children.map((child) => waitForClose(child, "test child cleanup", 2_000)));
});
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-e2e-lock-")));
after(() => rmSync(root, { recursive: true, force: true }));
// `run` tests a named commit of a clean worktree, so every run happens in a repository at a known HEAD.
const defaultWorktree = path.join(root, "default-worktree");
mkdirSync(defaultWorktree);
const SHA = commitAt(defaultWorktree);
process.chdir(defaultWorktree);

const owner = (pid, token) => ({ pid, token, cwd: root, command: "e2e", startedAt: "2026-10-19T00:00:00.000Z" });
// A pid that cannot exist: above the macOS and Linux pid ceilings.
const DEAD_PID = 99_999_999;
const FULL_CONTAINER_ID = "a".repeat(64);
const FULL_NETWORK_ID = "c".repeat(64);

async function waitUntil(predicate, timeoutMs = 15_000, step = "fixture state") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${step}`);
}

test("e2e lock and fleet helpers share the raw process identity primitive", () => {
  const e2e = readFileSync(SCRIPT, "utf8");
  const helpers = readFileSync(path.resolve(path.dirname(SCRIPT), "../../fleet-orchestrator/scripts/helpers.mjs"), "utf8");
  const session = readFileSync(path.resolve(path.dirname(SCRIPT), "../../../../vibe/skills/vibe/scripts/session-processes.mjs"), "utf8");
  const shared = readFileSync(path.resolve(path.dirname(SCRIPT), "../../../shared/process-identity.mjs"), "utf8");
  assert.match(shared, /export function readProcessIdentity\(/);
  assert.match(e2e, /import \{ readProcessIdentity \} from "\.\.\/\.\.\/\.\.\/shared\/process-identity\.mjs"/);
  assert.doesNotMatch(e2e, /function (?:processIdentity|readProcessIdentity)\(/);
  assert.match(helpers, /import \{ readProcessIdentity \} from "\.\.\/\.\.\/\.\.\/shared\/process-identity\.mjs"/);
  assert.match(helpers, /export const readIdentity = readProcessIdentity/);
  assert.doesNotMatch(helpers, /function readIdentity\(/);
  assert.match(session, /\nfunction processIdentity\(/);
  assert.doesNotMatch(session, /export function processIdentity\(/);
});


test("Docker inspect read failures retain an owned resource; only exact absence counts gone", () => {
  const record = { project: null, containers: [{ id: FULL_CONTAINER_ID, created: "2026-10-29T00:00:00Z", project: "qa-owned" }], volumes: [], networks: [] };
  let removed = false;
  const refused = ([, action]) => action === "inspect"
    ? { status: 1, stderr: "permission denied while connecting to daemon" }
    : (removed = true, { status: 0 });
  assert.throws(() => removeOwnedDockerResources(record, { run: refused }), /Docker .*inspect failed/);
  assert.equal(removed, false);
  const absent = ([, action]) => action === "inspect"
    ? { status: 1, stdout: "[]\n", stderr: `Error response from daemon: No such container: ${FULL_CONTAINER_ID}` }
    : (removed = true, { status: 0 });
  assert.deepEqual(removeOwnedDockerResources(record, { run: absent }).removed, []);
  assert.equal(removed, false);
});

test("Docker project capture requests full network IDs before comparing inspect identity", () => {
  const project = "vibe-e2e-test";
  const fullNetworkId = "b".repeat(64);
  const shortNetworkId = fullNetworkId.slice(0, 12);
  const lists = [];
  const run = ([kind, action, ...args]) => {
    if (action === "ls") {
      lists.push([kind, ...args]);
      if (kind !== "network") return { status: 0, stdout: "" };
      return { status: 0, stdout: args.includes("--no-trunc") ? fullNetworkId : shortNetworkId };
    }
    if (kind === "network" && action === "inspect") {
      return { status: 0, stdout: JSON.stringify([{ Id: fullNetworkId, Created: "2026-10-29T00:00:00Z",
        Labels: { "com.docker.compose.project": project } }]) };
    }
    throw new Error(`unexpected Docker action ${kind} ${action}`);
  };
  const record = captureOwnedDockerResources({ project }, { run });
  assert.deepEqual(record.networks.map((entry) => entry.id), [fullNetworkId]);
  assert.ok(lists.find(([kind]) => kind === "container").includes("--no-trunc"));
  assert.ok(lists.find(([kind]) => kind === "network").includes("--no-trunc"));
  assert.ok(!lists.find(([kind]) => kind === "volume").includes("--no-trunc"), "Docker volume ls has no no-trunc option");
});

test("Docker 29 volume and network not-found replies prove exact absence", () => {
  const record = {
    project: null,
    containers: [],
    volumes: [{ id: "owned-volume", created: "2026-10-29T00:00:00Z", project: "qa-owned" }],
    networks: [{ id: FULL_NETWORK_ID, created: "2026-10-29T00:00:01Z", project: "qa-owned" }],
  };
  const absent = ([kind, action, id]) => {
    assert.equal(action, "inspect");
    if (kind === "volume") return { status: 1, stdout: "[]\n",
      stderr: `Error response from daemon: get ${id}: no such volume` };
    if (kind === "network") return { status: 1, stdout: "[]\n",
      stderr: `Error response from daemon: network ${id} not found` };
    throw new Error(`unexpected Docker kind ${kind}`);
  };
  assert.deepEqual(removeOwnedDockerResources(record, { run: absent }).removed, []);
  assert.throws(() => removeOwnedDockerResources(record, { run: ([kind, action, id]) => ({ status: 1,
    stderr: kind === "volume" ? `Error response from daemon: get other: no such volume`
      : `Error response from daemon: network ${id} permission denied` }) }), /Docker .*inspect failed/);
});

test("Docker capture refuses container prefixes, resolved ID mismatch, missing ownership and invalid birth", () => {
  const inspect = (value) => ([, action]) => action === "inspect"
    ? { status: 0, stdout: JSON.stringify([value]) } : { status: 0, stdout: "" };
  const value = { Id: FULL_CONTAINER_ID, Created: "2026-10-29T00:00:00Z",
    Config: { Labels: { "com.docker.compose.project": "qa-owned" } } };
  const capture = (id, body) => captureOwnedDockerResources({ containers: [id], volumes: [], networks: [] }, { run: inspect(body) });
  assert.throws(() => capture(FULL_CONTAINER_ID.slice(0, 12), value), /full container ID/);
  assert.throws(() => capture("b".repeat(64), value), /changed identity|resolved ID/);
  assert.throws(() => capture(FULL_CONTAINER_ID, { ...value, Config: { Labels: {} } }), /project ownership/);
  assert.throws(() => capture(FULL_CONTAINER_ID, { ...value, Created: "not-a-date" }), /creation witness/);
});

test("recorded Docker resources are removed with stopped containers, volumes and networks", () => {
  const project = "vibe-e2e-test";
  const resources = new Map([
    [`container:${FULL_CONTAINER_ID}`, { Id: FULL_CONTAINER_ID, Created: "2026-10-29T00:00:00Z", Config: { Labels: { "com.docker.compose.project": project } } }],
    ["volume:v1", { Name: "v1", CreatedAt: "2026-10-29T00:00:01Z", Labels: { "com.docker.compose.project": project } }],
    [`network:${FULL_NETWORK_ID}`, { Id: FULL_NETWORK_ID, Created: "2026-10-29T00:00:02Z", Labels: { "com.docker.compose.project": project } }],
  ]);
  const removed = [];
  const run = ([kind, action, ...args]) => {
    if (action === "ls") return { status: 0, stdout: [...resources.keys()].filter((key) => key.startsWith(`${kind}:`)).map((key) => key.split(":")[1]).join("\n") };
    const id = args.at(-1);
    if (action === "inspect") {
      if (resources.has(`${kind}:${id}`)) return { status: 0, stdout: JSON.stringify([resources.get(`${kind}:${id}`)]) };
      const stderr = kind === "container" ? `Error response from daemon: No such container: ${id}`
        : kind === "volume" ? `Error response from daemon: get ${id}: no such volume`
          : `Error response from daemon: network ${id} not found`;
      return { status: 1, stdout: "[]\n", stderr };
    }
    if (action === "rm") {
      removed.push(`${kind}:${id}`);
      resources.delete(`${kind}:${id}`);
      return { status: 0, stdout: "" };
    }
    throw new Error(`unexpected Docker action ${kind} ${action}`);
  };
  const record = captureOwnedDockerResources({ project }, { run });
  assert.deepEqual(record.containers.map((entry) => entry.id), [FULL_CONTAINER_ID]);
  assert.deepEqual(removeOwnedDockerResources(record, { run }).removed.map((entry) => entry.id), [FULL_CONTAINER_ID, "v1", FULL_NETWORK_ID]);
  assert.deepEqual(removed, [`container:${FULL_CONTAINER_ID}`, "volume:v1", `network:${FULL_NETWORK_ID}`]);
});

test("a changed Docker creation witness or foreign label refuses all removal", () => {
  const project = "vibe-e2e-test";
  const resource = { Id: FULL_CONTAINER_ID, Created: "2026-10-29T00:00:00Z", Config: { Labels: { "com.docker.compose.project": project } } };
  let calls = 0;
  const run = ([kind, action]) => {
    if (action === "inspect") return { status: 0, stdout: JSON.stringify([resource]) };
    if (action === "rm") calls += 1;
    return { status: 0, stdout: "" };
  };
  const record = captureOwnedDockerResources({ project, containers: [FULL_CONTAINER_ID], volumes: [], networks: [] }, { run });
  resource.Created = "2026-10-29T00:00:01Z";
  assert.throws(() => removeOwnedDockerResources(record, { run }), /changed identity/);
  assert.equal(calls, 0);
  resource.Created = "2026-10-29T00:00:00Z";
  resource.Config.Labels["com.docker.compose.project"] = "foreign";
  assert.throws(() => removeOwnedDockerResources(record, { run }), /changed identity/);
  assert.equal(calls, 0);
});

test("a new unrecorded resource in an owned project is left for an owner to inspect", () => {
  let removals = 0;
  const project = "vibe-e2e-test";
  const run = ([kind, action]) => {
    if (action === "ls") return { status: 0, stdout: kind === "container" ? FULL_CONTAINER_ID : "" };
    if (action === "inspect") return { status: 0, stdout: JSON.stringify([{ Id: FULL_CONTAINER_ID, Created: "2026-10-29T00:00:00Z",
      Config: { Labels: { "com.docker.compose.project": project } } }]) };
    if (action === "rm") removals += 1;
    return { status: 0, stdout: "" };
  };
  assert.throws(() => removeOwnedDockerResources({ project, containers: [], volumes: [], networks: [] }, { run }), /not recorded/);
  assert.equal(removals, 0);
});

test("a run removes its fake Docker project even when the command fails", () => {
  const dir = path.join(root, "owned-docker-fixture");
  mkdirSync(dir);
  const docker = path.join(dir, "docker");
  writeFileSync(docker, `#!/bin/sh
dir=${JSON.stringify(dir)}
for arg in "$@"; do last="$arg"; done
case "$1 $2" in
  "version ") exit 0 ;;
  "container ls") [ -f "$dir/container" ] && echo ${FULL_CONTAINER_ID}; exit 0 ;;
  "volume ls") [ -f "$dir/volume" ] && echo v1; exit 0 ;;
  "network ls") [ -f "$dir/network" ] && echo ${FULL_NETWORK_ID}; exit 0 ;;
  "image ls") exit 0 ;;
  "container inspect") [ -f "$dir/container" ] || { printf 'Error response from daemon: No such container: %s\n' "$last" >&2; exit 1; }; printf '[{"Id":"${FULL_CONTAINER_ID}","Created":"2099-10-29T00:00:00Z","State":{"Running":false},"Config":{"Labels":{"com.docker.compose.project":"%s"}}}]\n' "$(cat "$dir/project")"; exit 0 ;;
  "volume inspect") [ -f "$dir/volume" ] || { printf 'Error response from daemon: get %s: no such volume\n' "$last" >&2; exit 1; }; printf '[{"Name":"v1","CreatedAt":"2099-10-29T00:00:00Z","Labels":{"com.docker.compose.project":"%s"}}]\n' "$(cat "$dir/project")"; exit 0 ;;
  "network inspect") [ -f "$dir/network" ] || { printf 'Error response from daemon: network %s not found\n' "$last" >&2; exit 1; }; printf '[{"Id":"${FULL_NETWORK_ID}","Created":"2099-10-29T00:00:00Z","Labels":{"com.docker.compose.project":"%s"}}]\n' "$(cat "$dir/project")"; exit 0 ;;
  "container rm") rm "$dir/container"; exit 0 ;;
  "volume rm") rm "$dir/volume"; exit 0 ;;
  "network rm") rm "$dir/network"; exit 0 ;;
esac
exit 9
`);
  chmodSync(docker, 0o700);
  const create = `const fs=require('node:fs');const d=${JSON.stringify(dir)};fs.writeFileSync(d+'/project',process.env.COMPOSE_PROJECT_NAME);for(const x of ['container','volume','network'])fs.writeFileSync(d+'/'+x,'created');const p=fs.readdirSync(d).find(x=>x.startsWith('e2e-cleanup-'));fs.writeFileSync(d+'/owner.json',JSON.stringify(JSON.parse(fs.readFileSync(d+'/'+p)).owner));process.exit(7)`;
  const env = { ...process.env, VIBE_E2E_DOCKER: docker };
  Reflect.deleteProperty(env, "COMPOSE_PROJECT_NAME");
  Reflect.deleteProperty(env, "VIBE_E2E_FOREIGN_COMPOSE");
  const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--owner", "writer-a", "--ticket", "ticket-one",
    "--lock-dir", path.join(dir, "lock"), process.execPath, "-e", create],
    { encoding: "utf8", env });
  assert.equal(result.status, 7, result.stderr);
  const savedOwner = JSON.parse(readFileSync(path.join(dir, "owner.json"), "utf8"));
  assert.equal(savedOwner.name, "writer-a");
  assert.equal(savedOwner.ticket, "ticket-one");
  for (const kind of ["container", "volume", "network"]) assert.equal(existsSync(path.join(dir, kind)), false, kind);
});

test('cleanup refusal preserves the command exit and writes its receipt for the later sweep', () => {
  const dir = path.join(root, 'cleanup-refusal-receipt');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const marker = path.join(dir, 'project');
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),kind=args[0],action=args[1],id='a'.repeat(64),marker=${JSON.stringify(marker)};
if(kind==='version')process.exit(0);
if(action==='ls'){if(kind==='container'&&fs.existsSync(marker))process.stdout.write(id+'\\n');process.exit(0)}
if(kind==='container'&&action==='inspect'){process.stdout.write(JSON.stringify([{Id:id,Created:'2099-01-01T00:00:00Z',Config:{Labels:{'com.docker.compose.project':fs.readFileSync(marker,'utf8')}},State:{Running:true}}]));process.exit(0)}
process.stderr.write('unexpected '+args.join(' '));process.exit(9);
`, { mode: 0o700 });
  const command = `require('node:fs').writeFileSync(${JSON.stringify(marker)},process.env.COMPOSE_PROJECT_NAME)`;
  const result = spawnSync(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', path.join(dir, 'lock'),
    process.execPath, '-e', command], { cwd: repo, encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /LEFTOVER vibe-e2e-.*container is running/);
  const gitDir = spawnSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
  const receipts = readdirSync(path.join(gitDir, 'vibe-e2e-results'));
  assert.equal(receipts.length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(gitDir, 'vibe-e2e-results', receipts[0]), 'utf8')).exitCode, 0);
});

test('a run with no ticket label warns, records the advisory and still runs its command', () => {
  const dir = path.join(root, 'unticketed-run');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const marker = path.join(dir, 'ran');
  // The shared CLI fixture adds a ticket, so call the CLI directly with the same private machine slot it uses.
  const args = ['run', '--head', head, '--lock-dir', path.join(dir, 'lock'),
    process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const direct = `import { e2eLockCli } from ${JSON.stringify(SCRIPT)}; await e2eLockCli(${JSON.stringify(args)}, ${JSON.stringify(path.join(dir, 'lock.machine-slot'))});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', direct],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(marker, 'utf8'), 'ran');
  assert.match(result.stderr, /Warning \[E2E_SLOT_UNTICKETED\]: E2E slot .* has no ticket label/);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY .*"code":"E2E_SLOT_UNTICKETED"/m);
  const gitDir = spawnSync('git', ['-C', repo, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(JSON.parse(readFileSync(path.join(gitDir, 'vibe-policy-advisories.jsonl'), 'utf8')).code, 'E2E_SLOT_UNTICKETED');
});

test('SIGHUP reaches the detached command and the lock stays held until its group exits', async () => {
  const dir = path.join(root, 'sighup-forwarding');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\n[ "$1" = version ] && exit 0\ncase "$2" in ls) exit 0;; esac\nexit 9\n', { mode: 0o700 });
  const marker = path.join(dir, 'hup');
  const ready = path.join(dir, 'ready');
  const lock = path.join(dir, 'lock');
  const program = `const fs=require('node:fs');let done=false;process.on('SIGHUP',()=>{if(done)return;done=true;fs.writeFileSync(${JSON.stringify(marker)},'hup');process.exit(129)});fs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', lock, process.execPath, '-e', program],
  { cwd: repo, env: { ...process.env, VIBE_E2E_DOCKER: docker }, stdio: 'ignore' });
  await waitUntil(() => existsSync(ready));
  child.kill('SIGHUP');
  const code = await waitForClose(child, 'SIGHUP wrapper');
  assert.equal(code, 129);
  assert.equal(readFileSync(marker, 'utf8').trim(), 'hup');
  assert.equal(existsSync(lock), false);
});

test('SIGINT waits for a bounded command-group drain and preserves exit 130', async () => {
  const dir = path.join(root, 'sigint-drain');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\n[ "$1" = version ] && exit 0\ncase "$2" in ls) exit 0;; esac\nexit 9\n', { mode: 0o700 });
  const marker = path.join(dir, 'int');
  const ready = path.join(dir, 'ready');
  const lock = path.join(dir, 'lock');
  const program = `const fs=require('node:fs');let count=0;process.on('SIGINT',()=>{count+=1;setTimeout(()=>{fs.writeFileSync(${JSON.stringify(marker)},String(count));process.exit(130)},300)});fs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', lock, process.execPath, '-e', program],
  { cwd: repo, env: { ...process.env, VIBE_E2E_DOCKER: docker }, stdio: 'ignore' });
  await waitUntil(() => existsSync(ready));
  const signalledAt = Date.now();
  child.kill('SIGINT');
  const code = await waitForClose(child, 'SIGINT drain wrapper');
  assert.equal(code, 130);
  assert.ok(Date.now() - signalledAt >= 250, 'wrapper waits for the child trap');
  assert.equal(readFileSync(marker, 'utf8').trim(), '1', 'the child gate does not re-forward the group signal');
  assert.equal(existsSync(lock), false);
});

test('one SIGINT allows the repository teardown budget to finish without forced escalation', async () => {
  const dir = path.join(root, 'sigint-slow-drain');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\n[ "$1" = version ] && exit 0\ncase "$2" in ls) exit 0;; esac\nexit 9\n', { mode: 0o700 });
  const marker = path.join(dir, 'slow-int');
  const ready = path.join(dir, 'ready');
  const lock = path.join(dir, 'lock');
  const program = `const fs=require('node:fs');process.on('SIGINT',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(marker)},'finished');process.exit(130)},15000));fs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', lock, process.execPath, '-e', program],
    { cwd: repo, env: { ...process.env, VIBE_E2E_DOCKER: docker }, stdio: 'ignore' });
  await waitUntil(() => existsSync(ready));
  const signalledAt = Date.now();
  child.kill('SIGINT');
  const code = await waitForClose(child, 'slow SIGINT drain wrapper', 30_000);
  assert.equal(code, 130);
  assert.ok(Date.now() - signalledAt >= 14_500, 'single signal does not force-kill teardown at ten seconds');
  assert.equal(readFileSync(marker, 'utf8'), 'finished');
});

test('a second signal explicitly escalates a stuck command group', async () => {
  const dir = path.join(root, 'sigint-second-signal');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\n[ "$1" = version ] && exit 0\ncase "$2" in ls) exit 0;; esac\nexit 9\n', { mode: 0o700 });
  const ready = path.join(dir, 'ready');
  const child = spawn(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', path.join(dir, 'lock'),
    process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');process.on('SIGINT',()=>{});setInterval(()=>{},1000)`],
  { cwd: repo, env: { ...process.env, VIBE_E2E_DOCKER: docker }, stdio: 'ignore' });
  await waitUntil(() => existsSync(ready));
  const started = Date.now();
  child.kill('SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 100));
  child.kill('SIGINT');
  const code = await waitForClose(child, 'second-signal wrapper');
  assert.equal(code, 137);
  assert.ok(Date.now() - started < 2_000, 'second signal escalates immediately');
});

test('AC-020 a signal crossing the child-gate launch window stops the owned command', { timeout: 18_000 }, async (t) => {
  const dir = path.join(root, 'signal-during-child-gate-launch');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const head = commitAt(repo);
  const pending = path.join(dir, 'gate-pending');
  const forwarded = path.join(dir, 'parent-forwarded');
  const releaseGate = path.join(dir, 'release');
  const lock = path.join(dir, 'lock');
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\n[ "$1" = version ] && exit 0\ncase "$2" in ls) exit 0;; esac\nexit 9\n', { mode: 0o700 });
  const preload = path.join(dir, 'barrier.mjs');
  writeFileSync(preload, `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
if (process.argv[2] === 'child-gate') {
  // Keep SIGINT queued in Node while the fixture holds the gate just before it starts the command.
  process.on('SIGINT', () => {});
  const spawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    writeFileSync(${JSON.stringify(pending)}, String(process.pid));
    const until = Date.now() + 7000;
    const idle = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(${JSON.stringify(releaseGate)}) && Date.now() < until) Atomics.wait(idle, 0, 0, 10);
    if (!existsSync(${JSON.stringify(releaseGate)})) throw new Error('fixture never released child gate');
    return spawn(...args);
  };
  syncBuiltinESMExports();
} else if (process.argv[2] === 'run') {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    const result = kill(pid, signal);
    if (signal === 'SIGINT') writeFileSync(${JSON.stringify(forwarded)}, String(pid));
    return result;
  };
  const send = childProcess.ChildProcess.prototype.kill;
  childProcess.ChildProcess.prototype.kill = function (signal) {
    const result = send.call(this, signal);
    if (signal === 'SIGINT') writeFileSync(${JSON.stringify(forwarded)}, String(this.pid));
    return result;
  };
}
`);
  let gatePid;
  let gateIdentity;
  t.after(() => {
    if (gatePid > 1 && gateIdentity && readProcessIdentity(gatePid) === gateIdentity) {
      try { process.kill(-gatePid, 'SIGKILL'); } catch { /* Test-owned gate already drained. */ }
    }
  });
  const child = spawn(process.execPath, [SCRIPT, 'run', '--head', head, '--lock-dir', lock, process.execPath, '-e',
    'setTimeout(() => process.exit(91), 8000)'], { cwd: repo, stdio: 'ignore', env: { ...process.env,
    NODE_OPTIONS: `--import=${preload}`, VIBE_E2E_DOCKER: docker } });
  await waitUntil(() => existsSync(pending) && readFileSync(pending, 'utf8').trim(), 5000, 'launch barrier');
  gatePid = Number(readFileSync(pending, 'utf8'));
  assert.ok(gatePid > 1);
  gateIdentity = readProcessIdentity(gatePid);
  assert.ok(gateIdentity);
  child.kill('SIGINT');
  await waitUntil(() => existsSync(forwarded), 3500, 'initial signal forwarding');
  writeFileSync(releaseGate, 'go');
  assert.equal(await waitForClose(child, 'signal during child-gate launch', 3500), 130);
  assert.equal(existsSync(lock), false);
});

test("generated runner removes its locally built Compose tag after a successful command", () => {
  const dir = path.join(root, "owned-local-image-fixture");
  mkdirSync(dir);
  const imageFile = path.join(dir, "image-tag");
  const builderFile = path.join(dir, "builder-name");
  const docker = path.join(dir, "docker");
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs');
const file=${JSON.stringify(imageFile)};
const builderFile=${JSON.stringify(builderFile)};
const args=process.argv.slice(2);
const [kind,action]=args;
if(kind==='version') process.exit(0);
if(kind==='info'){process.stdout.write(${JSON.stringify(dir)});process.exit(0)}
if(kind==='context'){process.stdout.write('unix:///var/run/docker.sock');process.exit(0)}
if(kind==='buildx' && action==='version') { process.stdout.write('github.com/docker/buildx v0.14.1'); process.exit(0); }
if(kind==='compose' && action==='build' && args.includes('--help')) { process.stdout.write('--builder'); process.exit(0); }
if(kind==='buildx' && action==='create') {
  const name=args[args.indexOf('--name')+1]; fs.writeFileSync(builderFile,name);
  fs.writeFileSync(builderFile+'-opts',JSON.stringify(args.filter((arg)=>arg.startsWith('env.')).map((arg)=>arg.slice(4))));
  process.stdout.write(name); process.exit(0);
}
if(kind==='buildx' && action==='prune') process.exit(0);
if(kind==='compose' && args.includes('build') && !args.includes('--help')) {
  const index=args.indexOf('build'); const builder=fs.readFileSync(builderFile,'utf8');
  if(args[index+1]!=='--builder' || args[index+2]!==builder || process.env.BUILDX_BUILDER!==builder) process.exit(8);
  fs.writeFileSync(file,process.env.COMPOSE_PROJECT_NAME+'-api'); process.exit(0);
}
if(kind==='compose' && args.includes('config')) {
  process.stdout.write(JSON.stringify({services:{api:{build:{context:'.'}},
   storybook:{build:{context:'.'},profiles:['storybook']},
   prototypes:{build:{context:'.'},profiles:['prototypes']},
   'e2e-runner':{build:{context:'.'},profiles:['runner']}}})); process.exit(0);
}
if(kind==='image' && action==='ls') { if(fs.existsSync(file))process.stdout.write(fs.readFileSync(file,'utf8')+':latest\\n'); process.exit(0); }
if(['container','volume','network'].includes(kind) && action==='ls') process.exit(0);
if(['container','volume'].includes(kind) && action==='inspect') {
  const name=args.at(-1); const builder=fs.existsSync(builderFile)?fs.readFileSync(builderFile,'utf8'):null;
  const expected=builder?'buildx_buildkit_'+builder+'0':null;
  if(expected && name===(kind==='container'?expected:expected+'_state')) {
    const opts=fs.existsSync(builderFile+'-opts')?JSON.parse(fs.readFileSync(builderFile+'-opts','utf8')):[];
    const value=kind==='container'?{Name:'/'+expected,Id:'e'.repeat(64),Created:'2099-11-03T00:00:00Z',Config:{Labels:{},Env:opts}}:{Name:name,CreatedAt:'2099-11-03T00:00:00Z'};
    process.stdout.write(JSON.stringify([value])); process.exit(0);
  }
  process.stderr.write(kind==='container'?'Error response from daemon: No such container: '+name+'\\n'
    :'Error response from daemon: get '+name+': no such volume\\n'); process.exit(1);
}
if(kind==='image' && action==='inspect') {
  const tag=args.at(-1);
  if(!fs.existsSync(file) || fs.readFileSync(file,'utf8')!==tag) { process.stderr.write('Error response from daemon: No such image: '+tag+'\\n'); process.exit(1); }
  process.stdout.write(JSON.stringify([{Id:'sha256:'+'d'.repeat(64),Created:'2099-11-03T00:00:00Z',RepoTags:[tag+':latest']}]));
  process.exit(0);
}
if(kind==='image' && action==='rm') { fs.rmSync(file); process.exit(0); }
process.stderr.write('unexpected fake Docker call '+args.join(' ')); process.exit(9);
`, { mode: 0o700 });
  const runner = path.join(dir, "run-containerized.sh");
  writeFileSync(runner, `#!${process.execPath}
if(process.env.BUILDX_BUILDER!=='vibe-build' || process.env.TURBO_CACHE_DIR) process.exit(5);
const result=require('node:child_process').spawnSync('docker',['compose','-f','fixture.yml','build','api'],{stdio:'inherit',env:process.env});
if(result.status!==0) process.exit(result.status||6);
`, { mode: 0o700 });
  writeFileSync(path.join(dir, "df"), "#!/bin/sh\nprintf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/disk 100000000 1 62500000 1% /'\n", { mode: 0o700 });
  const env = { ...process.env, VIBE_E2E_DOCKER: docker, PATH: dir + path.delimiter + process.env.PATH };
  delete env.COMPOSE_PROJECT_NAME;
  // The runner refuses any image builder but vibe's. The second run is the same build as a fleet slot starts it: behind the head check, the slot's payload runner and the display harness.
  const fleet = path.join(path.dirname(SCRIPT), "../../../skills/fleet-orchestrator/scripts");
  const slot = ["sh", "-c", 'shift; exec "$@"', "fleet-verify-head", SHA, "bash", path.join(fleet, "slot-lock.sh"), "--run-payload",
    process.execPath, path.join(fleet, "heavy-payload.mjs")];
  // The last one names its Compose file under a folder nobody can read from the command: it still runs, judged by its wrapper.
  const unreadable = 'cd "$(pwd)" && test ! -f missing || docker compose -f e2e/compose.yml up --build';
  for (const [index, command] of [[runner], [...slot, "env", "SEED=", runner], [...slot, unreadable]].entries()) {
    const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", path.join(dir, `lock-${index}`), ...command],
      { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(imageFile), false, "the exact generated tag is removed");
  }
});

test('generated projects discover images from direct scripts, pnpm wrappers, and node wrappers', () => {
  const dir = path.join(root, 'all-wrapper-image-discovery');
  mkdirSync(dir);
  const imageFile = path.join(dir, 'image');
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),kind=args[0],action=args[1],file=${JSON.stringify(imageFile)};
if(kind==='version')process.exit(0);
if(kind==='image'&&action==='ls'){if(fs.existsSync(file))process.stdout.write(fs.readFileSync(file,'utf8')+':latest\\n');process.exit(0)}
if(kind==='image'&&action==='inspect'){const tag=args.at(-1);if(!fs.existsSync(file)||fs.readFileSync(file,'utf8')!==tag){process.stderr.write('Error response from daemon: No such image: '+tag+'\\n');process.exit(1)}process.stdout.write(JSON.stringify([{Id:'sha256:'+'a'.repeat(64),Created:'2099-01-01T00:00:00Z',RepoTags:[tag+':latest']}]));process.exit(0)}
if(kind==='image'&&action==='rm'){fs.rmSync(file);process.exit(0)}
if(['container','volume','network'].includes(kind)&&action==='ls')process.exit(0);
process.stderr.write('unexpected '+args.join(' '));process.exit(9);
`, { mode: 0o700 });
  const writer = `require('node:fs').writeFileSync(${JSON.stringify(imageFile)},process.env.COMPOSE_PROJECT_NAME+'-wrapped')`;
  const script = path.join(dir, 'script.sh');
  const pnpm = path.join(dir, 'pnpm');
  for (const executable of [script, pnpm]) writeFileSync(executable, `#!${process.execPath}\n${writer}\n`, { mode: 0o700 });
  const commands = [[script], [pnpm, 'wrapped'], [process.execPath, '-e', writer]];
  for (const [index, command] of commands.entries()) {
    const result = spawnSync(process.execPath, [SCRIPT, 'run', '--head', SHA, '--lock-dir', path.join(dir, `lock-${index}`), ...command],
      { encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(imageFile), false, command[0]);
  }
});

test("E2E lock records a low-disk warning and runs the Dagger e-2-e build", () => {
  const dir = path.join(root, "e2e-low-disk");
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const marker = path.join(dir, "built");
  const docker = path.join(bin, "docker");
  writeFileSync(docker, `#!/bin/sh
case "$1 $2" in
 "version ") exit 0 ;;
 "info --format") printf '%s\\n' "${dir}"; exit 0 ;;
 "context inspect") printf '%s\\n' 'unix:///var/run/docker.sock'; exit 0 ;;
 "container ls"|"volume ls"|"network ls") exit 0 ;;
esac
exit 9
`, { mode: 0o700 });
  writeFileSync(path.join(bin, "df"), `#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk 100000000 1 62499999 1%% /${dir}\\n'
`, { mode: 0o700 });
  const dagger = path.join(bin, "dagger");
  writeFileSync(dagger, `#!/bin/sh
printf ran > "${marker}"
`, { mode: 0o700 });
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, VIBE_E2E_DOCKER: docker };
  delete env.COMPOSE_PROJECT_NAME;
  const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", path.join(dir, "lock"),
    dagger, "call", "e-2-e"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning \[DOCKER_DISK_LOW\]: Docker has 63999998976 bytes free; recommended headroom is 64000000000 bytes/);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY .*"code":"DOCKER_DISK_LOW".*"recorded":true/m);
  assert.equal(readFileSync(marker, "utf8"), "ran");
  assert.equal(existsSync(path.join(dir, "lock")), false, "the completed build releases the E2E lock");
});

test("mixed GHCR overlay still requires its one local build tag while cleanup retains the persistent builder", () => {
  const dir = path.join(root, "mixed-ghcr-local-fixture");
  mkdirSync(dir);
  const builderFile = path.join(dir, "builder-name");
  const callsFile = path.join(dir, "docker-calls");
  const fallbackFile = path.join(dir, "local-fallback-tag");
  const upOverlayFile = path.join(dir, "up-overlay.json");
  const docker = path.join(dir, "docker");
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs');
const builderFile=${JSON.stringify(builderFile)};
const callsFile=${JSON.stringify(callsFile)};
const fallbackFile=${JSON.stringify(fallbackFile)};
const upOverlayFile=${JSON.stringify(upOverlayFile)};
const args=process.argv.slice(2), [kind,action]=args, name=args.at(-1);
fs.appendFileSync(callsFile,args.join(' ')+'\\n');
if(kind==='version') process.exit(0);
if(kind==='info'){process.stdout.write(${JSON.stringify(dir)});process.exit(0)}
if(kind==='context'){process.stdout.write('unix:///var/run/docker.sock');process.exit(0)}
if(kind==='buildx' && action==='version'){process.stdout.write('github.com/docker/buildx v0.14.1');process.exit(0)}
if(kind==='compose' && action==='build' && args.includes('--help')){process.stdout.write('--builder');process.exit(0)}
if(kind==='compose' && args.includes('build')){
 if(process.env.MOCK_BUILD_FALLBACK==='1' && args.includes('api'))fs.writeFileSync(fallbackFile,process.env.COMPOSE_PROJECT_NAME+'-api');
 process.exit(0);
}
if(kind==='compose' && args.includes('up')){
 fs.copyFileSync(args[args.lastIndexOf('-f')+1],upOverlayFile);process.exit(0)
}
if(kind==='compose' && args.includes('config')){
 process.stdout.write(JSON.stringify({services:{api:{build:{context:'.'},
  image:process.env.E2E_CONTENT_IMAGE_API||'cl-e2e-api-local'},
  realtime:{build:{context:'.'}},app:{image:'ghcr.io/shared/app:sha'}}}));process.exit(0)
}
if(kind==='image' && action==='ls'){
 if(fs.existsSync(fallbackFile))process.stdout.write(fs.readFileSync(fallbackFile,'utf8')+':latest\\n');
 process.exit(0)
}
if(kind==='buildx' && action==='create'){const builder=args[args.indexOf('--name')+1];fs.writeFileSync(builderFile,builder);
 fs.writeFileSync(builderFile+'-opts',JSON.stringify(args.filter((arg)=>arg.startsWith('env.')).map((arg)=>arg.slice(4))));
 process.stdout.write(builder);process.exit(0)}
if(kind==='buildx' && action==='prune')process.exit(0)
if(['container','volume','network'].includes(kind) && action==='ls')process.exit(0);
if(['container','volume'].includes(kind) && action==='inspect'){
 const builder=fs.existsSync(builderFile)?fs.readFileSync(builderFile,'utf8'):null;
 const expected=builder?'buildx_buildkit_'+builder+'0':null;
 if(expected && name===(kind==='container'?expected:expected+'_state')){
  const opts=fs.existsSync(builderFile+'-opts')?JSON.parse(fs.readFileSync(builderFile+'-opts','utf8')):[];
  process.stdout.write(JSON.stringify([kind==='container'?{Name:'/'+expected,Id:'e'.repeat(64),Created:'2099-11-03T00:00:00Z',Config:{Labels:{},Env:opts}}:
   {Name:name,CreatedAt:'2099-11-03T00:00:00Z'}]));process.exit(0)
 }
 process.stderr.write(kind==='container'?'Error response from daemon: No such container: '+name+'\\n':
  'Error response from daemon: get '+name+': no such volume\\n');process.exit(1)
}
if(kind==='image' && action==='inspect'){
 if(name==='ghcr.io/shared/api:sha'){process.stdout.write(JSON.stringify([{Id:'sha256:'+'f'.repeat(64),
   Created:'2026-10-01T00:00:00Z',RepoTags:[name]}]));process.exit(0)}
 if(fs.existsSync(fallbackFile) && name===fs.readFileSync(fallbackFile,'utf8')){
  process.stdout.write(JSON.stringify([{Id:'sha256:'+'d'.repeat(64),Created:'2099-11-03T00:00:00Z',RepoTags:[name+':latest']}]));
  process.exit(0)
 }
 process.stderr.write('Error response from daemon: No such image: '+name+'\\n');process.exit(1)
}
if(kind==='image' && action==='rm' && fs.existsSync(fallbackFile) && name===fs.readFileSync(fallbackFile,'utf8')){fs.rmSync(fallbackFile);process.exit(0)}
process.stderr.write('unexpected fake Docker call '+args.join(' '));process.exit(9);
`, { mode: 0o700 });
  const runner = path.join(dir, "run-containerized.sh");
  writeFileSync(runner, `#!${process.execPath}
if(!process.env.BUILDX_BUILDER)process.exit(5);
const service=process.env.MOCK_BUILD_FALLBACK==='1'?'api':'realtime';
if(service==='api')process.env.E2E_CONTENT_IMAGE_API='';
const result=require('node:child_process').spawnSync('docker',['compose','-f','fixture.yml','build',service],{stdio:'inherit',env:process.env});
if(result.status!==0)process.exit(result.status??1);
if(service==='api'){
 const up=require('node:child_process').spawnSync('docker',['compose','-f','fixture.yml','up','-d'],{stdio:'inherit',env:process.env});
 process.exit(up.status??1);
}
`, { mode: 0o700 });
  writeFileSync(path.join(dir, "df"), "#!/bin/sh\nprintf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/disk 100000000 1 62500000 1% /'\n", { mode: 0o700 });
  const env = { ...process.env, VIBE_E2E_DOCKER: docker, E2E_GHCR_CONTENT_IMAGES: "1",
    E2E_CONTENT_IMAGE_API: 'ghcr.io/shared/api:sha',
    PATH: dir + path.delimiter + process.env.PATH };
  delete env.COMPOSE_PROJECT_NAME;
  const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", path.join(dir, "lock"), runner],
    { encoding: "utf8", env });
  assert.equal(result.status, 127, "the build shim refuses a successful wave that loaded no local tag");
  assert.equal(existsSync(builderFile), true, "the persistent vibe builder remains available for the next run");
  assert.doesNotMatch(readFileSync(callsFile, "utf8"), /image rm ghcr\.io\/shared\/api:sha/);
  const fallback = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", path.join(dir, "lock"), runner],
    { encoding: "utf8", env: { ...env, MOCK_BUILD_FALLBACK: '1' } });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(existsSync(fallbackFile), false, 'witnessed private fallback tag is removed');
  const overlay = JSON.parse(readFileSync(upOverlayFile, 'utf8'));
  assert.match(overlay.services.api.image, /^vibe-e2e-[a-f0-9]{32}-api$/);
  assert.equal(overlay.services.app, undefined, 'GHCR content service keeps its shared image');
  assert.doesNotMatch(readFileSync(callsFile, "utf8"), /image rm ghcr\.io\/shared\/api:sha/);
});

test("real GHCR overlay reserves private candidate tags while content images stay outside cleanup", () => {
  const dir = path.join(root, 'ghcr-fallback-tags');
  mkdirSync(dir);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, `#!${process.execPath}
const api=process.env.E2E_CONTENT_IMAGE_API||'cl-e2e-api-local';
const local=process.env.E2E_CONTENT_IMAGE_API||'cl-e2e-api-local-local';
process.stdout.write(JSON.stringify({services:{api:{build:{context:'.'},image:api},
 'api-local':{build:{context:'.'},image:local},realtime:{build:{context:'.'}},
 postgres:{image:'postgres:16'}}}));
`, { mode: 0o700 });
  const project = 'vibe-e2e-' + 'c'.repeat(32);
  const tags = plannedLocalTags(docker, project, defaultWorktree, 'e2e/run-containerized.sh', [],
    { ...process.env, E2E_GHCR_CONTENT_IMAGES: '1', E2E_CONTENT_IMAGE_API: 'ghcr.io/shared/api:sha' });
  assert.deepEqual(tags, [project + '-api', project + '-api-local', project + '-realtime']);
  assert.equal(tags.includes('ghcr.io/shared/api:sha'), false);
});

test('all-profile reservation permits profiled builds but requires only the selected wave', () => {
  const dir = path.join(root, 'profiled-build-tags');
  mkdirSync(dir);
  const docker = path.join(dir, 'docker');
  const builtFile = path.join(dir, 'built-tag');
  const token = 'c'.repeat(32);
  const project = 'vibe-e2e-' + token;
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
const project=${JSON.stringify(project)};
const builtFile=${JSON.stringify(builtFile)};
if(args[0]==='compose' && args.includes('config')){
 const services={api:{build:{context:'.'}}};
 if(args.includes('--profile') && args[args.indexOf('--profile')+1]==='*'){
  for(const name of ['e2e-runner','storybook','prototypes'])services[name]={build:{context:'.'},profiles:[name]};
 }
 process.stdout.write(JSON.stringify({services}));process.exit(0);
}
if(args[0]==='compose' && args.includes('build')){
 const overlay=JSON.parse(fs.readFileSync(args[args.lastIndexOf('-f')+1],'utf8'));
 if(overlay.services['e2e-runner']?.image!==project+'-e2e-runner')process.exit(9);
 fs.writeFileSync(builtFile,project+'-e2e-runner');process.exit(0);
}
if(args[0]==='image' && args[1]==='inspect'){
 const tag=args[2];
 if(fs.existsSync(builtFile) && fs.readFileSync(builtFile,'utf8')===tag){
  process.stdout.write(JSON.stringify([{Id:'sha256:'+'d'.repeat(64),Created:'2099-11-03T00:00:00Z',RepoTags:[tag+':latest']}]));process.exit(0);
 }
 process.stderr.write('Error response from daemon: No such image: '+tag);process.exit(1);
}
process.exit(9);
`, { mode: 0o700 });
  const defaults = JSON.parse(spawnSync(docker, ['compose', 'config', '--format', 'json'], { encoding: 'utf8' }).stdout).services;
  assert.deepEqual(Object.keys(defaults), ['api'], 'default Compose config omits profiled services');
  const tags = plannedLocalTags(docker, project, defaultWorktree, 'e2e/run-containerized.sh');
  assert.deepEqual(tags, ['api', 'e2e-runner', 'storybook', 'prototypes'].map((name) => project + '-' + name));
  const file = path.join(dir, 'reservation.json');
  const run = (args) => args[0] === 'image'
    ? { status: 1, stderr: 'Error response from daemon: No such image: ' + args[2] + ':latest' }
    : { status: 0, stdout: '' };
  const record = reserveGeneratedE2E({ token, project, owner: { pid: 99_999_999, identity: 'dead', token },
    startedAt: '2026-11-03T00:00:00Z', plannedTags: tags, file }, { run });
  assert.deepEqual(record.requiredBuiltTags ?? [], [], 'profile candidates are not required at reservation');
  const state = path.join(dir, 'run-state');
  mkdirSync(path.join(state, 'turbo-cache'), { recursive: true });
  record.runState = { path: state };
  record.cache = { path: path.join(state, 'turbo-cache') };
  record.builder = { name: 'fixture-builder', container: { id: 'owned' } };
  const shim = path.join(installOwnedBuildShim(record, docker), 'docker');
  const program = readFileSync(shim, "utf8");
  assert.match(program, /capturedJson\(config\.stdout\)/);
  assert.match(program, /capturedJson\(inspected\.stdout\)/);
  const built = spawnSync(shim, ['compose', '-f', 'fixture.yml', 'build', 'e2e-runner'],
    { encoding: 'utf8', env: { ...process.env, COMPOSE_PROJECT_NAME: project } });
  assert.equal(built.status, 0, built.stderr);
  recordBuiltTags(record);
  assert.deepEqual(record.requiredBuiltTags, [project + '-e2e-runner']);
  assert.equal(record.requiredBuiltTags.includes(project + '-storybook'), false);
  assert.equal(record.requiredBuiltTags.includes(project + '-prototypes'), false);
});

test("a build keeps an image name that already carries this run's project, so its harness can retag that image", () => {
  const dir = path.join(root, 'harness-image-names');
  const state = path.join(dir, 'run-state');
  mkdirSync(state, { recursive: true });
  const docker = path.join(dir, 'docker');
  const loadedFile = path.join(dir, 'loaded.json');
  const project = 'vibe-e2e-' + 'e'.repeat(32);
  // Loads each built image under the name the merged Compose files give it, as Compose does; api's name is shared.
  writeFileSync(docker, `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
const project=process.env.COMPOSE_PROJECT_NAME;
const loadedFile=${JSON.stringify(loadedFile)};
const loaded=()=>fs.existsSync(loadedFile)?JSON.parse(fs.readFileSync(loadedFile,'utf8')):[];
const services={migrate:{build:{context:'.'},image:'cl-e2e-local/migrate:building-'+project},api:{build:{context:'.'},image:'shared/api:local'}};
if(args[0]==='compose' && args.includes('config')){process.stdout.write(JSON.stringify({services}));process.exit(0)}
if(args[0]==='compose' && args.includes('build')){
 if(args[args.indexOf('--builder')+1]!=='vibe-build')process.exit(8);
 const overlay=JSON.parse(fs.readFileSync(args[args.lastIndexOf('-f')+1],'utf8'));
 const names=args.slice(args.indexOf('--builder')+2).map(name=>overlay.services[name]?.image??services[name].image);
 fs.writeFileSync(loadedFile,JSON.stringify([...loaded(),...names]));process.exit(0);
}
if(args[0]==='image' && args[1]==='inspect' && loaded().includes(args[2])){
 process.stdout.write(JSON.stringify([{Id:'sha256:'+'d'.repeat(64),Created:'2099-11-03T00:00:00Z',RepoTags:[args[2]]}]));process.exit(0);
}
process.stderr.write('Error response from daemon: No such image: '+args[2]);process.exit(1);
`, { mode: 0o700 });
  const record = { project, plannedTags: ['migrate', 'api'].map((name) => project + '-' + name), runState: { path: state },
    builder: { name: 'vibe-build', container: { id: 'owned' } } };
  const shim = path.join(installOwnedBuildShim(record, docker), 'docker');
  const built = spawnSync(shim, ['compose', '-f', 'e2e/compose.yml', 'build', 'migrate', 'api'],
    { encoding: 'utf8', env: { ...process.env, COMPOSE_PROJECT_NAME: project } });
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(JSON.parse(readFileSync(loadedFile, 'utf8')), ['cl-e2e-local/migrate:building-' + project, project + '-api'],
    'the shared name is still replaced by a private one');
  recordBuiltTags(record);
  assert.deepEqual(record.requiredBuiltTags, [project + '-api'], "cleanup never owns the harness's image");
});

test('child gate starts no command until the durable launch handshake is released', async () => {
  const dir = path.join(root, 'child-gate');
  mkdirSync(dir);
  const token = 'a'.repeat(32);
  const gate = path.join(dir, `e2e-gate-${token}.ready`);
  const marker = path.join(dir, 'ran');
  const command = path.join(dir, 'mark.cjs');
  writeFileSync(command, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
  const child = spawn(process.execPath, [SCRIPT, 'child-gate', gate, process.execPath, command],
    { stdio: 'ignore', detached: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(marker), false, 'the real command has not begun before acknowledgement');
  writeFileSync(gate, token, { mode: 0o600, flag: 'wx' });
  assert.equal(await waitForClose(child, 'child-gate handshake'), 0);
  assert.equal(readFileSync(marker, 'utf8'), 'ran');
});

test("the lock is one folder per machine, under the vibe home", () => {
  assert.equal(defaultLockDir("/home/someone"), path.join("/home/someone", ".codex", "vibe", "locks", "e2e-stack"));
});

test("a second session cannot take the stack while the first holder is alive", () => {
  const lockDir = path.join(root, "held");
  assert.equal(tryAcquire(lockDir, owner(process.pid, "first")).acquired, true);
  const second = tryAcquire(lockDir, owner(process.pid, "second"));
  assert.equal(second.acquired, false);
  assert.equal(second.holder.token, "first");
  release(lockDir, owner(process.pid, "second"));
  assert.equal(readHolder(lockDir).token, "first", "a non-holder cannot release");
  release(lockDir, owner(process.pid, "first"));
  assert.equal(existsSync(lockDir), false);
});

test("a lock left by a process that no longer exists is taken over", () => {
  const lockDir = path.join(root, "stale");
  assert.equal(tryAcquire(lockDir, owner(DEAD_PID, "crashed")).acquired, true);
  const next = tryAcquire(lockDir, owner(process.pid, "next"));
  assert.equal(next.acquired, true);
  assert.equal(readHolder(lockDir).token, "next");
});

test('a dead wrapper cannot yield the lock while its recorded command group is alive', async (t) => {
  const dir = path.join(root, 'live-child-lock');
  const lockDir = path.join(dir, 'e2e-stack');
  mkdirSync(lockDir, { recursive: true });
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => {
    const group = child.pid;
    if (group > 1) { try { process.kill(-group, 'SIGKILL'); } catch { /* Group already exited. */ } }
  });
  const token = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: zombie.pid, token, worktree: dir }));
  writeFileSync(path.join(dir, `e2e-cleanup-${token}.json`), JSON.stringify({ owner: { token }, child: { pgid: child.pid } }));
  const attempt = tryAcquire(lockDir, owner(process.pid, 'new-owner'));
  assert.equal(attempt.acquired, false);
  assert.equal(readHolder(lockDir).token, token);
  assert.equal(sameWorktreeEntry(lockDir, dir)?.token, token, "the live command still counts as this worktree's run");
});

test("an invisible command group keeps the lock after an EPERM probe", () => {
  const signal = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); };
  const run = () => ({ status: 0, stdout: "112 S\n" });
  assert.equal(groupRunning(113, { signal, run }), true);
});

test("an unreadable process or command group retains ownership", () => {
  const signal = () => {};
  for (const run of [() => ({ status: 1 }), () => ({ status: 0, stdout: "" })]) {
    assert.equal(processRunning(113, { signal, run }), true);
    assert.equal(groupRunning(113, { signal, run }), true);
  }
});

test("an unreaped wrapper no longer holds the stack lock", async (t) => {
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  const lockDir = path.join(root, "zombie-wrapper-lock");
  assert.equal(tryAcquire(lockDir, owner(zombie.pid, "ended-owner")).acquired, true);
  assert.equal(tryAcquire(lockDir, owner(process.pid, "live-owner")).acquired, true);
  assert.equal(readHolder(lockDir).token, "live-owner");
  assert.equal(tryAcquire(lockDir, owner(process.pid, "other-owner")).acquired, false);
});

test("a zombie-only command group releases the dead wrapper's lock", async (t) => {
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  const dir = path.join(root, 'zombie-child-lock');
  const lockDir = path.join(dir, 'e2e-stack');
  const token = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  assert.equal(tryAcquire(lockDir, owner(DEAD_PID, token)).acquired, true);
  writeFileSync(path.join(dir, `e2e-cleanup-${token}.json`), JSON.stringify({ owner: { token }, child: { pgid: zombie.pid } }));
  assert.equal(tryAcquire(lockDir, owner(process.pid, 'new-owner')).acquired, true);
});

test("a lock folder whose owner is still writing its record is not taken; an old ownerless one is", () => {
  const lockDir = path.join(root, "ownerless");
  mkdirSync(lockDir, { recursive: true });
  assert.equal(tryAcquire(lockDir, owner(process.pid, "eager")).acquired, false);
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(lockDir, old, old);
  assert.equal(tryAcquire(lockDir, owner(process.pid, "eager")).acquired, true);
});

test("run serializes two commands on one stack and releases the lock after each", async () => {
  const lockDir = path.join(root, "serial");
  const marks = path.join(root, "marks.log");
  const step = (name) => [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, process.execPath, "-e",
    `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(marks)},"${name}-start\\n");` +
    `setTimeout(()=>{fs.appendFileSync(${JSON.stringify(marks)},"${name}-end\\n")},1500)`];
  const first = spawn(process.execPath, step("a"), { stdio: "ignore" });
  const firstStarted = await waitFor(() => existsSync(marks));
  assert.ok(firstStarted);
  const otherWorktree = path.join(root, "wt-serial");
  mkdirSync(otherWorktree);
  assert.equal(commitAt(otherWorktree), SHA);
  const second = spawnSync(process.execPath, step("b"), { encoding: "utf8", timeout: 60_000, cwd: otherWorktree });
  assert.equal(second.status, 0, second.stderr);
  await waitForClose(first, "first serialized E2E run");
  assert.deepEqual(readFileSync(marks, "utf8").trim().split("\n"), ["a-start", "a-end", "b-start", "b-end"]);
  assert.equal(existsSync(lockDir), false);
});

test("run keeps the command's exit code and runs nothing when the stack stays busy", () => {
  const lockDir = path.join(root, "busy");
  const code = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, process.execPath, "-e", "process.exit(4)"]);
  assert.equal(code.status, 4);
  assert.equal(tryAcquire(lockDir, { ...owner(process.pid, "holder"), worktree: path.join(root, "another-worktree") }).acquired, true);
  const marker = path.join(root, "should-not-exist");
  const busy = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir,
    process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`], { encoding: "utf8" });
  assert.equal(busy.status, BUSY_EXIT);
  assert.equal(JSON.parse(busy.stdout).holder.token, "holder");
  assert.equal(existsSync(marker), false);
  const status = spawnSync(process.execPath, [SCRIPT, "status", "--lock-dir", lockDir], { encoding: "utf8" });
  assert.equal(JSON.parse(status.stdout).status, "held");
});

test("ISS-14184 a live stuck lock holder reaches the explicit five-second wait deadline", { timeout: 12_000 }, () => {
  const lockDir = path.join(root, "bounded-busy");
  assert.equal(tryAcquire(lockDir, { ...owner(process.pid, "stuck-holder"), worktree: path.join(root, "foreign") }).acquired, true);
  const started = Date.now();
  try {
    const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir,
      process.execPath, "-e", "process.exit(0)"], { encoding: "utf8" });
    const elapsed = Date.now() - started;
    assert.equal(result.status, BUSY_EXIT, result.stderr);
    assert.ok(elapsed >= 4_000 && elapsed < 9_000, `bounded holder wait took ${elapsed}ms`);
  } finally {
    release(lockDir, owner(process.pid, "stuck-holder"));
  }
});

test("one session takes one entry: a second run from the same worktree is refused while the first holds or waits", () => {
  const lockDir = path.join(root, "per-head");
  mkdirSync(path.join(root, "wt-a"), { recursive: true });
  const worktree = realpathSync(path.join(root, "wt-a"));
  assert.equal(commitAt(worktree), SHA);
  assert.equal(tryAcquire(lockDir, { ...owner(process.pid, "first"), worktree }).acquired, true);
  assert.equal(sameWorktreeEntry(lockDir, worktree).token, "first");
  assert.equal(sameWorktreeEntry(lockDir, path.join(root, "wt-b")), null);
  const marker = path.join(root, "per-spec-ran");
  const second = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir,
    process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`], { encoding: "utf8", cwd: worktree });
  assert.equal(second.status, DUPLICATE_EXIT);
  assert.match(JSON.parse(second.stdout).reason, /one run per head/);
  assert.equal(existsSync(marker), false);
  release(lockDir, { ...owner(process.pid, "first"), worktree });
  mkdirSync(`${lockDir}.waiters`, { recursive: true });
  writeFileSync(path.join(`${lockDir}.waiters`, "w.json"), JSON.stringify({ ...owner(process.pid, "waiting"), worktree }));
  assert.equal(sameWorktreeEntry(lockDir, worktree).token, "waiting");
  writeFileSync(path.join(`${lockDir}.waiters`, "w.json"), JSON.stringify({ ...owner(DEAD_PID, "waiting"), worktree }));
  assert.equal(sameWorktreeEntry(lockDir, worktree), null);
});

test("options after the command belong to the command, not the lock", () => {
  const lockDir = path.join(root, "passthrough");
  const echo = path.join(root, "echo-args.cjs");
  writeFileSync(echo, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
  const result = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, process.execPath, echo,
    "--lock-dir", "theirs", "--wait-seconds", "9"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["--lock-dir", "theirs", "--wait-seconds", "9"]);
  assert.equal(existsSync(lockDir), false);
});

test("ISS-15294 a run with no --head is refused instead of testing whatever HEAD is checked out", () => {
  const lockDir = path.join(root, "no-head");
  const ran = path.join(root, "no-head-ran");
  const result = spawnSync(process.execPath, [SCRIPT, "run", "--lock-dir", lockDir, process.execPath, "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran")`], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /run needs --head <sha>/);
  assert.equal(existsSync(ran), false);
});

test("a missing command is refused with usage", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "run"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage/);
});

test("each run gets its own compose project unless the caller set one", () => {
  const lockDir = path.join(root, "compose-own");
  const print = [process.execPath, "-e", "process.stdout.write(process.env.COMPOSE_PROJECT_NAME)"];
  const env = { ...process.env };
  Reflect.deleteProperty(env, "COMPOSE_PROJECT_NAME");
  Reflect.deleteProperty(env, "VIBE_E2E_FOREIGN_COMPOSE");
  const first = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, ...print], { encoding: "utf8", env });
  const second = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, ...print], { encoding: "utf8", env });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^vibe-e2e-[0-9a-f]{32}$/);
  assert.notEqual(first.stdout, second.stdout, "two runs never share a project, so one teardown cannot remove the other's stack");
  assert.match(first.stderr, new RegExp(`compose project ${first.stdout}`));
  const kept = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--lock-dir", lockDir, ...print], { encoding: "utf8", env: { ...env, COMPOSE_PROJECT_NAME: "callers-own" } });
  assert.equal(kept.stdout, "callers-own");
  assert.equal(composeProjectFor({}, "0123abcd-ef45-6789-abcd-0123456789ab"), "vibe-e2e-0123abcdef456789abcd0123456789ab");
});

test("a stack started outside the lock on a named compose project keeps the stack busy; no Docker checks nothing", () => {
  const lockDir = path.join(root, "compose-foreign");
  const listing = path.join(root, "compose-ls.json");
  const docker = path.join(root, "fake-docker");
  writeFileSync(docker, `#!/bin/sh\n[ "$1 $2 $3 $4" = "compose ls --format json" ] || exit 9\ncat "${listing}"\n`);
  chmodSync(docker, 0o755);
  writeFileSync(listing, JSON.stringify([{ Name: "fixed-e2e", Status: "running(5)" }, { Name: "other", Status: "exited(1)" }]));
  assert.equal(runningForeignCompose(["other", "fixed-e2e"], docker), "fixed-e2e");
  assert.equal(runningForeignCompose(["other"], docker), null, "an exited project is not a running stack");
  assert.equal(runningForeignCompose(["fixed-e2e"], path.join(root, "no-docker")), null);
  const marker = path.join(root, "foreign-ran");
  const env = { ...process.env, VIBE_E2E_DOCKER: docker };
  Reflect.deleteProperty(env, "VIBE_E2E_FOREIGN_COMPOSE");
  const command = [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`];
  const busy = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir, "--foreign-compose", "fixed-e2e", ...command], { encoding: "utf8", env });
  assert.equal(busy.status, BUSY_EXIT, busy.stderr);
  assert.deepEqual(JSON.parse(busy.stdout).holder, { composeProject: "fixed-e2e" });
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(lockDir), false, "the lock is released while the foreign stack runs");
  const fromEnv = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir, ...command], { encoding: "utf8", env: { ...env, VIBE_E2E_FOREIGN_COMPOSE: "x, fixed-e2e" } });
  assert.equal(fromEnv.status, BUSY_EXIT);
  writeFileSync(listing, "[]");
  const free = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir, "--foreign-compose", "fixed-e2e", ...command], { encoding: "utf8", env });
  assert.equal(free.status, 0, free.stderr);
  assert.equal(existsSync(marker), true);
  rmSync(marker);
  const noDocker = spawnSync(process.execPath, [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir, "--foreign-compose", "fixed-e2e", ...command],
    { encoding: "utf8", env: { ...env, VIBE_E2E_DOCKER: path.join(root, "no-docker") } });
  assert.equal(noDocker.status, 0, noDocker.stderr);
  assert.equal(existsSync(marker), true);
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("run names the commit it actually tests and warns when it is not the named one (23/23 reported for an untested PR)", () => {
  const lockDir = path.join(root, "tested-head");
  const wt = path.join(root, "wt-head");
  mkdirSync(wt);
  commitAt(wt);
  writeFileSync(path.join(wt, "tracked.txt"), "one\n");
  spawnSync("git", ["-C", wt, "add", "tracked.txt"]);
  spawnSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "pr head"]);
  const head = spawnSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const run = (sha, ...command) => spawnSync(process.execPath, [SCRIPT, "run", "--head", sha, "--lock-dir", lockDir, ...command], { encoding: "utf8", cwd: wt });
  const ok = [process.execPath, "-e", "0"];
  const stale = run(SHA, ...ok);
  assert.equal(stale.status, 0, stale.stderr);
  assert.match(stale.stderr, new RegExp(`^Warning \\[HEAD_MISMATCH\\]: asked to test ${SHA} but the worktree is at ${head.slice(0, 12)}; what is tested and recorded: head ${head}, tree [a-f0-9]{64}`, "m"));
  assert.match(stale.stderr, new RegExp(`^e2e-lock: testing ${head}$`, "m"), "the run names the commit it actually tested, never the one asked for");
  writeFileSync(path.join(wt, "tracked.txt"), "leftover\n");
  const dirty = run(head, ...ok);
  assert.equal(dirty.status, 0, dirty.stderr);
  assert.match(dirty.stderr, /diffSha256.*[a-f0-9]{64}/);
  const mutation = run(head, process.execPath, '-e', "require('fs').writeFileSync('tracked.txt','edited during run')");
  assert.equal(mutation.status, 1, mutation.stderr);
  assert.match(mutation.stderr, /SOURCE-MOVED/);
  spawnSync("git", ["-C", wt, "checkout", "--quiet", "--", "tracked.txt"]);
  const clean = run(head.slice(0, 8), ...ok);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stderr, new RegExp(`^e2e-lock: testing ${head}$`, "m"));
  const moved = run(head, "git", "checkout", "--quiet", SHA);
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /^HEAD-MOVED /m);
});

test('dirty headless-harness boundary carries a source hash even when prepush emits only HEAD', () => {
  const wt = path.join(root, 'dirty-harness-boundary');
  mkdirSync(wt);
  const head = commitAt(wt);
  writeFileSync(path.join(wt, 'candidate.txt'), 'uncommitted candidate');
  const source = sourceIdentity(wt);
  const lock = path.join(root, 'dirty-harness-lock');
  // Model only prepush's evidence boundary, never its Docker/Playwright/Electron execution.
  const command = [process.execPath, '-e', "process.stdout.write(require('child_process').execFileSync('git',['rev-parse','HEAD']))"];
  const run = hash => spawnSync(process.execPath, [SCRIPT, 'run', '--head', head, '--source-hash', hash, '--lock-dir', lock, ...command], {
    cwd: wt, encoding: 'utf8', env: { ...process.env, COMPOSE_PROJECT_NAME: 'fixture-source-identity' },
  });
  const accepted = run(source.treeSha256);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout.trim(), head, 'the legacy producer still emits only HEAD');
  const receipts = readdirSync(path.join(wt, '.git/vibe-e2e-results'));
  assert.equal(receipts.length, 1);
  const receipt = JSON.parse(readFileSync(path.join(wt, '.git/vibe-e2e-results', receipts[0]), 'utf8'));
  assert.deepEqual(receipt.source, source, 'the owner receipt identifies the dirty inputs that really ran');
  assert.equal(receipt.exitCode, 0);
  const stale = run('0'.repeat(64));
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /SOURCE-HASH-MISMATCH/);
});
