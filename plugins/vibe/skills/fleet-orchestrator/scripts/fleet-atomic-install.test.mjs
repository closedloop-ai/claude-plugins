import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const INSTALL = fileURLToPath(new URL("./fleet-atomic-install.sh", import.meta.url));
const RELATIVES = [
  "plugins/vibe/skills/vibe/scripts/owned-state.mjs",
  "plugins/vibe/lib/vibe/scripts/owned-state-helper.mjs",
];

function staged(root, token) {
  const stage = path.join(root, `stage-${Math.random().toString(16).slice(2)}`);
  for (const [index, relative] of RELATIVES.entries()) {
    mkdirSync(path.dirname(path.join(stage, relative)), { recursive: true });
    writeFileSync(path.join(stage, relative), `${token}:${index}:${token.repeat(100_000)}\n`);
  }
  writeFileSync(path.join(stage, "files"), `${RELATIVES.join("\n")}\n`);
  return stage;
}

function install(stage, target) {
  const result = spawnSync("bash", [INSTALL, stage, target], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const generation = result.stdout.trim();
  assert.equal(realpathSync(`${target}.current`), realpathSync(generation));
  return generation;
}

function pair(generation) {
  return RELATIVES.map((relative) => readFileSync(path.join(generation, relative), "utf8").slice(0, 3));
}

test("atomic fleet install publishes one pinned multi-file generation and skips identical trees", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-atomic-install-"));
  try {
    const target = path.join(root, "target");
    const firstGeneration = install(staged(root, "A"), target);
    const before = RELATIVES.map((relative) => statSync(path.join(firstGeneration, relative)));

    const sameGeneration = install(staged(root, "A"), target);
    assert.equal(sameGeneration, firstGeneration, "an identical shipment keeps the same generation pointer");
    const after = RELATIVES.map((relative) => statSync(path.join(sameGeneration, relative)));
    assert.deepEqual(after.map(({ ino, mtimeMs }) => [ino, mtimeMs]), before.map(({ ino, mtimeMs }) => [ino, mtimeMs]));

    const pinnedReaders = [];
    for (const token of ["B", "C", "D", "E"]) {
      const pinned = realpathSync(`${target}.current`);
      const nextGeneration = install(staged(root, token), target);
      pinnedReaders.push(pair(pinned));
      assert.deepEqual(pair(nextGeneration), [`${token}:0`, `${token}:1`]);
    }
    assert.deepEqual(pinnedReaders, [["A:0", "A:1"], ["B:0", "B:1"], ["C:0", "C:1"], ["D:0", "D:1"]],
      "a reader pinned before each switch sees one complete old generation");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an incomplete staged generation cannot replace the current pointer", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-atomic-install-incomplete-"));
  try {
    const target = path.join(root, "target");
    const generation = install(staged(root, "A"), target);
    const pointer = readlinkSync(`${target}.current`);
    const incomplete = staged(root, "B");
    rmSync(path.join(incomplete, RELATIVES[1]));
    const result = spawnSync("bash", [INSTALL, incomplete, target], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /staged file is missing/);
    assert.equal(readlinkSync(`${target}.current`), pointer);
    assert.deepEqual(pair(generation), ["A:0", "A:1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("simultaneous remote shipments never fail with File exists or publish a mixed tree", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-atomic-install-concurrent-"));
  try {
    const target = path.join(root, "target");
    install(staged(root, "A"), target);
    const run = (token) => new Promise((resolve) => {
      const child = spawn("bash", [INSTALL, staged(root, token), target]);
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("close", (code) => resolve({ code, stderr }));
    });
    const results = await Promise.all([run("B"), run("C")]);
    assert.deepEqual(results.map(({ code }) => code), [0, 0]);
    assert.ok(results.every(({ stderr }) => !/File exists/i.test(stderr)), JSON.stringify(results));
    const current = pair(realpathSync(`${target}.current`));
    assert.ok(JSON.stringify(current) === JSON.stringify(["B:0", "B:1"])
      || JSON.stringify(current) === JSON.stringify(["C:0", "C:1"]), `complete generation: ${current}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted lock waiter leaves no ownerless ship lock", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fleet-atomic-install-lock-"));
  let holder;
  try {
    const target = path.join(root, "target");
    const initial = install(staged(root, "A"), target);
    const lock = `${target}.ship-lock`;
    const hasFlock = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).status === 0;
    holder = hasFlock
      ? spawn("flock", ["-x", lock, "sleep", "30"], { detached: true })
      : spawn("lockf", ["-k", "-t", "0", lock, "sleep", "30"], { detached: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const child = spawn("bash", [INSTALL, staged(root, "B"), target]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(child.exitCode, null, "the live owner's lock keeps the waiter queued");
    assert.deepEqual(pair(initial), ["A:0", "A:1"]);
    assert.equal(realpathSync(`${target}.current`), realpathSync(initial));
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("close", resolve));
    assert.ok(holder.pid > 1, "only the test-owned lock process group is signalled");
    process.kill(-holder.pid, "SIGTERM");
    await new Promise((resolve) => holder.once("close", resolve));
    install(staged(root, "C"), target);
  } finally {
    if (holder?.pid > 1 && holder.exitCode === null) {
      try { process.kill(-holder.pid, "SIGTERM"); } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

let made = 0;
/** A target whose generations were created `ages` seconds ago, oldest first, the last one current. */
function copies(t, ages) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "fleet-atomic-cleanup-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+rwx", root]);
    rmSync(root, { recursive: true, force: true });
  });
  const target = path.join(root, "target");
  const folder = `${target}.generations`;
  // A name is used once: a process of another run or test that still names an equal one would keep this copy in use.
  const names = ages.map((age) => `generation-${now() - age}-${process.pid * 10_000 + made++}`);
  for (const [index, name] of names.entries()) {
    const file = path.join(folder, name, RELATIVES[0]);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `copy ${index}\n`);
  }
  symlinkSync(path.join(folder, names.at(-1)), `${target}.current`);
  const run = (token, searchPath = process.env.PATH) => {
    const result = spawnSync("bash", [INSTALL, staged(root, token), target], { encoding: "utf8", env: { ...process.env, PATH: searchPath } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), readlinkSync(`${target}.current`), "stdout names only the installed copy");
    return result;
  };
  const kept = () => readdirSync(folder).filter((name) => name.startsWith("generation-")).sort();
  const waiting = () => (existsSync(path.join(folder, ".removed")) ? readdirSync(path.join(folder, ".removed")).sort() : []);
  return { root, target, folder, names, run, kept, waiting };
}

test("tests that start in the same second share no copy name", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const names = [copies(t, [DAY]), copies(t, [DAY])].flatMap((f) => f.names);
  assert.notEqual(names[0], names[1]);
});

/** Eight copies weeks old. An install adds one, so the four oldest are past both the newest few and the minimum age. */
const OLD = [30, 29, 28, 27, 26, 25, 24, 23].map((days) => days * DAY);

test("an install moves unused old copies aside, the next one deletes them, and the current and newest copies stay", (t) => {
  const f = copies(t, OLD);
  f.run("A");
  assert.deepEqual(f.kept().slice(0, 4), f.names.slice(4), "the new copy and the four before it stay");
  assert.equal(f.kept().length, 5);
  assert.deepEqual(f.waiting(), f.names.slice(0, 4), "nothing is deleted while the lock is held");
  f.run("A");
  assert.deepEqual(f.waiting(), [], "an install of the same tree also deletes them");
  assert.equal(f.kept().length, 5);
});

test("a copy stays for a day after a newer one replaced it, however long ago it was made", (t) => {
  // The second copy was current for weeks and was replaced an hour ago by the first of six quick ones.
  const f = copies(t, [40 * DAY, 39 * DAY, 3600, 3500, 3400, 3300, 3200, 3100]);
  f.run("A");
  assert.deepEqual(f.waiting(), [f.names[0]]);
  assert.ok(f.kept().includes(f.names[1]), "a command that read the pointer just before the switch keeps its copy");
});

test("old copies a running command or a session record names stay", async (t) => {
  const f = copies(t, OLD);
  writeFileSync(path.join(f.folder, f.names[0], "wait.sh"), "read -r _\n");
  // It runs until its input closes.
  const user = spawn("bash", [path.join(f.folder, f.names[0], "wait.sh")], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => user.stdin.end());
  await new Promise((resolve) => user.once("spawn", resolve));
  writeFileSync(path.join(f.root, "writer.json"), JSON.stringify({ promptFile: path.join(f.folder, f.names[1], "brief.md") }));
  f.run("A");
  assert.deepEqual(f.waiting(), f.names.slice(2, 4));
  assert.ok(f.kept().includes(f.names[0]) && f.kept().includes(f.names[1]));
});

test("a damaged session record still protects the copy it names", (t) => {
  const f = copies(t, OLD);
  const names = (index) => Buffer.from(path.join(f.folder, f.names[index], "brief.md"));
  writeFileSync(path.join(f.root, "zero.json"), Buffer.concat([Buffer.from([0]), names(0)]));
  writeFileSync(path.join(f.root, "invalid.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), names(1)]));
  f.run("A");
  assert.deepEqual(f.waiting(), f.names.slice(2, 4));
});

test("copies in use cost no process each, so many of them never hold the lock for long", (t) => {
  const f = copies(t, Array.from({ length: 80 }, (_, index) => (90 - index) * DAY));
  writeFileSync(path.join(f.root, "writer.json"), JSON.stringify(f.names.slice(0, 70)));
  const bin = path.join(f.root, "bin");
  const calls = path.join(f.root, "calls");
  mkdirSync(bin);
  for (const tool of ["grep", "awk", "sed"]) {
    const real = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(path.join(bin, tool), `#!/bin/sh\necho ${tool} >>"${calls}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  }
  f.run("A", `${bin}${path.delimiter}${process.env.PATH}`);
  assert.deepEqual(f.waiting(), f.names.slice(70, 76), "the copies behind the ones in use are reached");
  const started = readFileSync(calls, "utf8").trim().split("\n").length;
  assert.ok(started < 20, `${started} tools started for 70 copies in use`);
});

for (const [what, script] of [["fails", "exit 1"], ["is empty", "exit 0"], ["leaves out this very process", "echo '    1 init'"]]) {
  test(`every old copy stays, with one line, when the process list ${what}`, (t) => {
    const f = copies(t, OLD);
    const bin = path.join(f.root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "ps"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const result = f.run("A", `${bin}${path.delimiter}${process.env.PATH}`);
    assert.equal(f.kept().length, OLD.length + 1);
    assert.match(result.stderr, /^fleet atomic install: old copies were kept: the process list could not be read[^\n]*\n$/);
  });
}

test("every old copy stays, with one line, when a session record cannot be read", (t) => {
  const f = copies(t, OLD);
  mkdirSync(path.join(f.root, "writer.json"));
  const result = f.run("A");
  assert.equal(f.kept().length, OLD.length + 1);
  assert.match(result.stderr, /^fleet atomic install: old copies were kept: a session record could not be read[^\n]*\n$/);
});

test("a cleanup that fails leaves one line and the install succeeds", (t) => {
  const f = copies(t, OLD);
  writeFileSync(path.join(f.folder, ".removed"), "in the way");
  assert.match(f.run("A").stderr, /^fleet atomic install: old copies were kept: they could not be moved aside[^\n]*\n$/);
  assert.equal(f.kept().length, OLD.length + 1);
  rmSync(path.join(f.folder, ".removed"));
  const { stderr } = f.run("A");
  assert.deepEqual({ stderr, waiting: f.waiting() }, { stderr: "", waiting: f.names.slice(0, 4) });
  if (process.getuid?.() === 0) return; // root can delete from a read-only folder
  chmodSync(path.join(f.folder, ".removed", f.names[0], path.dirname(RELATIVES[0])), 0o555);
  assert.match(f.run("A").stderr, /^fleet atomic install: 1 old copies could not be deleted[^\n]*\n$/);
  assert.deepEqual(f.waiting(), [f.names[0]], "the others are deleted");
});

test("one install moves a limited number of copies, oldest first, and later ones do the rest", (t) => {
  const f = copies(t, Array.from({ length: 50 }, (_, index) => (90 - index) * DAY));
  f.run("A");
  assert.deepEqual(f.waiting(), f.names.slice(0, 20));
  f.run("A");
  assert.deepEqual(f.waiting(), f.names.slice(20, 40));
  f.run("A");
  f.run("A");
  assert.deepEqual(f.waiting(), []);
  assert.deepEqual(f.kept().slice(0, 4), f.names.slice(46));
});

test("symlinks and names the installer does not create are never touched", (t) => {
  const f = copies(t, OLD);
  const outside = path.join(f.root, "outside");
  const link = `generation-${now() - 50 * DAY}-1`;
  mkdirSync(path.join(f.folder, ".removed", "notes"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, "keep"), "");
  symlinkSync(outside, path.join(f.folder, link));
  symlinkSync(outside, path.join(f.folder, ".removed", "generation-1-1"));
  for (const name of ["generation-1-2.bak", "generation-old-3", "notes"]) mkdirSync(path.join(f.folder, name));
  f.run("A");
  f.run("A");
  assert.equal(existsSync(path.join(f.folder, f.names[0])), false, "the cleanup did run");
  for (const name of [link, "generation-1-2.bak", "generation-old-3", "notes", ".removed/notes", ".removed/generation-1-1/keep"]) {
    assert.ok(existsSync(path.join(f.folder, name)), name);
  }

  // A folder of copies that is itself a link leads somewhere this installer does not own.
  const linked = copies(t, OLD);
  spawnSync("mv", [linked.folder, `${linked.root}/elsewhere`]);
  symlinkSync(`${linked.root}/elsewhere`, linked.folder);
  assert.match(linked.run("A").stderr, /their folder is a symlink/);
  assert.equal(linked.kept().length, OLD.length + 1);
});

test("a staging folder whose shell is gone is removed; a live, recent or differently named one stays", (t) => {
  const f = copies(t, [2 * DAY]);
  const gone = spawnSync("true").pid;
  const stage = (suffix, minutes) => {
    const dir = `${f.target}.ship.${suffix}`;
    mkdirSync(dir);
    utimesSync(dir, now() - minutes * 60, now() - minutes * 60);
    return dir;
  };
  const abandoned = stage(gone, 90);
  const others = [stage(process.pid, 90), stage(`0${gone}`, 5), stage(`${gone}.notes`, 90)];
  f.run("A");
  assert.equal(existsSync(abandoned), false);
  assert.deepEqual(others.map((dir) => existsSync(dir)), [true, true, true]);
  f.run("A");
  assert.deepEqual(f.waiting(), []);

  // The folder that holds the target may itself be reached through a link.
  mkdirSync(abandoned);
  utimesSync(abandoned, now() - 5400, now() - 5400);
  symlinkSync(f.root, path.join(f.root, "linked"));
  const result = spawnSync("bash", [INSTALL, staged(f.root, "B"), path.join(f.root, "linked", "target")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(abandoned), false);
});

test("two installs at once both succeed while old copies are cleared", async (t) => {
  const f = copies(t, Array.from({ length: 30 }, (_, index) => (90 - index) * DAY));
  f.run("A");
  const start = (token) => new Promise((resolve) => {
    const child = spawn("bash", [INSTALL, staged(f.root, token), f.target], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (code) => resolve({ code, stderr }));
  });
  assert.deepEqual((await Promise.all([start("B"), start("C")])).map(({ code }) => code), [0, 0]);
  f.run("D");
  f.run("D");
  assert.deepEqual(f.waiting(), []);
  assert.deepEqual(f.kept().filter((name) => f.names.includes(name)), f.names.slice(29), "the four installs and the copy before them");
});
