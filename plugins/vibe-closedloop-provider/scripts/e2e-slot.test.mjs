import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./e2e-slot.sh", import.meta.url));
const PROVIDER = path.join(path.dirname(SCRIPT), "..");
const BUILT = "skills/fleet-orchestrator/scripts/e2e-slot.sh";
const LIVE = "/tmp/cl-e2e";
const LIMIT = { timeout: 30_000 };
const RUN_LIMIT = 20_000;

/** The script with its lock and queue moved into `dir` and its poll shortened. Nothing here runs the live paths. */
function standIn(dir, poll = 0.1) {
  const source = readFileSync(SCRIPT, "utf8");
  assert.deepEqual(source.match(/\/tmp\/\S+/g), [`${LIVE}.lock`, `${LIVE}.queue`]);
  assert.equal(source.split("sleep 30 &").length, 2);
  const text = source.replaceAll(LIVE, path.join(dir, "slot")).replace("sleep 30 &", `sleep ${poll} &`);
  assert.ok(!text.includes(LIVE));
  return text;
}

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "e2e-slot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const worktree = path.join(dir, "worktree");
  const script = path.join(dir, "e2e-slot.sh");
  for (const folder of [home, worktree]) mkdirSync(folder);
  writeFileSync(script, standIn(dir), { mode: 0o755 });
  const env = { ...process.env, HOME: home, ZDOTDIR: home, GIT_CONFIG_GLOBAL: "/dev/null" };
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "docker"), '#!/bin/sh\nif [ "$1" = ps ]; then cat "' + dir + '/published"; fi\n', { mode: 0o755 });
  writeFileSync(path.join(dir, "published"), "");
  env.PATH = bin + path.delimiter + env.PATH;
  const git = (...args) => {
    const result = spawnSync("git", ["-C", worktree, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (text) => {
    writeFileSync(path.join(worktree, "tracked.txt"), text);
    git("add", "tracked.txt");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const first = commit("first");
  const head = commit("second");
  // Each run is its own group, killed at the limit and after the test: a command still running would keep this
  // process's pipes open.
  const start = (...args) => {
    const child = spawn("zsh", [script, ...args], { cwd: worktree, env, detached: true });
    const job = { pid: child.pid, text: "", stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].on("data", (chunk) => { job[name] += chunk; job.text += chunk; });
    const stop = () => { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { assert.equal(error.code, "ESRCH"); } };
    const timer = setTimeout(stop, RUN_LIMIT);
    job.exited = new Promise((resolve) => child.on("close", (status) => { clearTimeout(timer); resolve(status); }));
    t.after(stop);
    return job;
  };
  const run = async (...args) => {
    const job = start(...args);
    return { status: await job.exited, text: job.text, stdout: job.stdout, stderr: job.stderr };
  };
  return { dir, home, worktree, script, env, first, head, git, commit, run, start,
    lock: path.join(dir, "slot.lock"), queue: path.join(dir, "slot.queue"), file: (name) => path.join(dir, name) };
}

async function until(condition) {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `waited too long for ${condition}`);
    await delay(20);
  }
}

/** Runs a command that prints RAN under the slot and says whether it ran. */
const ran = async (f, head) => {
  const result = await f.run("--head", head, "owner", "echo", "RAN");
  return { ...result, ran: /^RAN$/m.test(result.stdout) };
};

test("reports the compose project and container that hold the slot's ports", LIMIT, async (t) => {
  const f = fixture(t);
  f.env.E2E_POSTGRES_HOST_PORT = "55479";
  writeFileSync(f.file("published"), "kept-api\tkept-stack\t127.0.0.1:3002->3002/tcp\nother-db\t\t[::]:55479->5432/tcp\nrange\t\t0.0.0.0:2999-3001->9000-9002/tcp\ninternal\t\t3000/tcp\n");
  const result = await ran(f, f.head);
  assert.deepEqual([result.status, result.ran], [1, false], result.text);
  assert.match(result.stderr, /3002.*kept-api.*kept-stack/);
  assert.match(result.stderr, /55479.*other-db/);
  assert.match(result.stderr, /3000.*range/);
  assert.doesNotMatch(result.stderr, /internal/);
  assert.equal(existsSync(f.lock), false);
});

test("ignores a linked last-owner file and refuses when Docker cannot report published ports", LIMIT, async (t) => {
  const f = fixture(t);
  const unrelated = f.file("unrelated.txt");
  writeFileSync(unrelated, "unrelated file content\n");
  symlinkSync(unrelated, f.lock + ".last-owner");
  writeFileSync(f.file("published"), "kept-api\tkept-stack\t127.0.0.1:3002->3002/tcp\n");
  const blocked = await ran(f, f.head);
  assert.equal(blocked.status, 1);
  assert.doesNotMatch(blocked.stderr, /unrelated file content/);
  writeFileSync(f.file("bin/docker"), "#!/bin/sh\nexit 1\n");
  const unavailable = await ran(f, f.head);
  assert.deepEqual([unavailable.status, unavailable.ran], [1, false]);
  assert.match(unavailable.stderr, /could not check Docker published ports/);
});

test("a kept stack survives the slot release in its owner record and warns on the next grant attempt", LIMIT, async (t) => {
  const f = fixture(t);
  const keep = f.file("keep.sh");
  writeFileSync(keep, `#!/bin/sh\nprintf 'kept-web\\tkept-stack\\t127.0.0.1:3000->3000/tcp\\n' > '${f.file("published")}'\n`, { mode: 0o755 });
  const retained = await f.run("--head", f.head, "first-owner", keep, "--keep-up");
  assert.equal(retained.status, 0, retained.text);
  assert.match(readFileSync(f.lock + ".last-owner", "utf8"), /first-owner.*--keep-up/);
  const blocked = await ran(f, f.head);
  assert.match(blocked.stderr, /previous owner.*first-owner/);
  assert.equal(blocked.ran, false);
  writeFileSync(f.file("published"), "");
  assert.equal((await ran(f, f.head)).ran, true);
  assert.equal(existsSync(f.lock + ".last-owner"), false);
});

test("runs the command when the named commit is checked out and clean, then frees the slot", LIMIT, async (t) => {
  const f = fixture(t);
  const result = await ran(f, f.head);
  assert.deepEqual([result.status, result.ran], [0, true], result.text);
  assert.match(result.stdout, new RegExp(`^e2e-slot: testing ${f.head}$`, "m"));
  assert.ok(!existsSync(f.lock));
  assert.equal((await f.run("--head", f.head, "owner", "zsh", "-c", "exit 7")).status, 7, "the command's status is the run's");
});

test("a short SHA and an upper-case SHA name the same commit", LIMIT, async (t) => {
  const f = fixture(t);
  for (const name of [f.head.slice(0, 7), f.head.toUpperCase(), f.head.slice(0, 12).toUpperCase()]) {
    assert.equal((await ran(f, name)).ran, true, name);
  }
});

test("a SHA too short, too long or not a SHA is refused", LIMIT, async (t) => {
  const f = fixture(t);
  for (const [name, status] of [[f.head.slice(0, 6), 1], [`${f.head}0`, 1], ["HEAD", 2], ["", 2]]) {
    const result = await ran(f, name);
    assert.deepEqual([result.status, result.ran], [status, false], name);
    assert.match(result.stderr, /SHA/, name);
  }
});

test("a wrong commit, a modified tracked file and a staged file are refused; an untracked file is not", LIMIT, async (t) => {
  const f = fixture(t);
  const wrong = await ran(f, f.first);
  assert.deepEqual([wrong.status, wrong.ran], [1, false]);
  assert.match(wrong.stderr, /^HEAD-MISMATCH/m);
  writeFileSync(path.join(f.worktree, "untracked.txt"), "x");
  assert.equal((await ran(f, f.head)).ran, true, "untracked");
  writeFileSync(path.join(f.worktree, "tracked.txt"), "edited");
  const dirty = await ran(f, f.head);
  assert.deepEqual([dirty.status, dirty.ran], [1, false]);
  assert.match(dirty.stderr, /^DIRTY-WORKTREE[\s\S]*tracked\.txt/m);
  f.git("checkout", "-q", "tracked.txt");
  f.git("add", "untracked.txt");
  const staged = await ran(f, f.head);
  assert.deepEqual([staged.status, staged.ran], [1, false]);
  assert.match(staged.stderr, /^DIRTY-WORKTREE[\s\S]*untracked\.txt/m);
});

test("a second run waits for the first and runs once the first leaves", LIMIT, async (t) => {
  const f = fixture(t);
  const go = f.file("go");
  const first = f.start("--head", f.head, "first-run", "sh", "-c", `until [ -e '${go}' ]; do sleep 0.05; done; echo FIRST-DONE`);
  await until(() => first.text.includes("testing"));
  const second = f.start("--head", f.head, "second-run", "echo", "SECOND");
  await until(() => second.text.includes("waiting"));
  assert.match(second.text, /e2e slot busy: first-run since \d\d:\d\d; queue position 1; waiting/);
  assert.doesNotMatch(second.text, /testing|SECOND/);
  writeFileSync(go, "");
  assert.deepEqual([await first.exited, await second.exited], [0, 0]);
  assert.match(first.text, /FIRST-DONE/);
  assert.match(second.text, /SECOND/);
  assert.ok(!existsSync(f.lock));
});

test("a HEAD that moved, or a file edited, while the run waited refuses the run and frees the slot", LIMIT, async (t) => {
  const f = fixture(t);
  for (const [change, refusal] of [[() => f.commit("third"), "HEAD-MISMATCH"],
    [() => writeFileSync(path.join(f.worktree, "tracked.txt"), "edited"), "DIRTY-WORKTREE"]]) {
    mkdirSync(f.lock);
    writeFileSync(path.join(f.lock, "pid"), `${process.pid}`);
    const job = f.start("--head", f.git("rev-parse", "HEAD"), "owner", "echo", "RAN");
    await until(() => job.text.includes("waiting"));
    change();
    rmSync(f.lock, { recursive: true });
    assert.equal(await job.exited, 1);
    assert.match(job.text, new RegExp(`^${refusal}`, "m"));
    assert.doesNotMatch(job.text, /^RAN$/m);
    assert.ok(!existsSync(f.lock));
  }
});

test("a dead holder's lock and a dead waiter's ticket are taken over", LIMIT, async (t) => {
  const f = fixture(t);
  const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  for (const folder of [f.lock, f.queue]) mkdirSync(folder);
  writeFileSync(path.join(f.lock, "pid"), dead);
  writeFileSync(path.join(f.queue, `0-${dead}`), "gone");
  assert.equal((await ran(f, f.head)).ran, true);
  assert.ok(!existsSync(f.lock));
});

test("AC-66 a lock whose process ID is not written yet is left to its holder", LIMIT, async (t) => {
  const f = fixture(t);
  writeFileSync(f.script, standIn(f.dir, 1));
  for (const empty of [true, false]) {
    mkdirSync(f.lock);
    if (empty) writeFileSync(path.join(f.lock, "pid"), "");
    const job = f.start("--head", f.head, "waiter", "echo", "RAN");
    await until(() => job.text.includes("waiting"));
    writeFileSync(path.join(f.lock, "pid"), `${process.pid}`);
    writeFileSync(path.join(f.lock, "owner"), "slow-writer");
    await until(() => job.text.split("slow-writer").length > 3);
    assert.doesNotMatch(job.text, /^RAN$/m);
    rmSync(f.lock, { recursive: true });
    assert.equal(await job.exited, 0);
  }
});

test("a lock that another program created at the same moment is not shared", LIMIT, async (t) => {
  const f = fixture(t);
  // Rust coreutils' mkdir can exit 0 when another process creates the directory first. It then prints no line for -v.
  writeFileSync(path.join(f.file("bin"), "mkdir"), `#!/bin/sh
for last; do :; done
[ "$last" = '${f.lock}' ] && [ -d "$last" ] && exit 0
exec /bin/mkdir "$@"
`, { mode: 0o755 });
  mkdirSync(f.lock);
  writeFileSync(path.join(f.lock, "pid"), `${process.pid}`);
  writeFileSync(path.join(f.lock, "owner"), "first-holder");
  const job = f.start("--head", f.head, "waiter", "echo", "RAN");
  await until(() => /waiting|RAN/.test(job.text));
  assert.match(job.text, /e2e slot busy: first-holder;/);
  assert.equal(readFileSync(path.join(f.lock, "pid"), "utf8"), `${process.pid}`);
  rmSync(f.lock, { recursive: true });
  assert.equal(await job.exited, 0);
  assert.match(job.text, /^RAN$/m);
});

test("a lock whose process is named only in a lease file is left to that process while it runs", LIMIT, async (t) => {
  const f = fixture(t);
  const owner = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => owner.kill());
  mkdirSync(f.lock);
  // What claimMachineSlot in machine-stack-slot.mjs writes: a lease and an owner record, never a pid file.
  writeFileSync(path.join(f.lock, "vibe-lease.json"), JSON.stringify({ token: "t", pid: owner.pid, lockDir: f.dir }));
  writeFileSync(path.join(f.lock, "owner"), "lease-holder");
  const job = f.start("--head", f.head, "waiter", "echo", "RAN");
  await until(() => job.text.split("busy: lease-holder").length > 5 || /^RAN$/m.test(job.text));
  assert.doesNotMatch(job.text, /^RAN$/m);
  assert.ok(existsSync(path.join(f.lock, "vibe-lease.json")));
  owner.kill();
  assert.equal(await job.exited, 0);
  assert.match(job.text, /^RAN$/m);
});

test("AC-66 a lock left without a process ID is cleared after the grace period", LIMIT, async (t) => {
  const f = fixture(t);
  for (const empty of [true, false]) {
    mkdirSync(f.lock);
    if (empty) writeFileSync(path.join(f.lock, "pid"), "");
    const result = await ran(f, f.head);
    assert.equal(result.ran, true, result.text);
    assert.equal(result.stdout.split("no holder recorded yet").length - 1, 2, "it waited two polls first");
    assert.ok(!existsSync(f.lock));
  }
});

test("AC-66 two waiters that both see a dead holder never both take its lock", LIMIT, async (t) => {
  const f = fixture(t);
  const [bin, paused, go, inside] = ["bin", "paused", "go", "inside"].map(f.file);
  // The first clearing of the lock stops halfway, and the second run's ticket sorts first, so both are next in line.
  writeFileSync(path.join(bin, "rm"), `#!/bin/sh
if [ "$*" = "-rf ${f.lock}" ] && mkdir '${paused}' 2>/dev/null; then until [ -e '${go}' ]; do sleep 0.02; done; fi
exec /bin/rm "$@"
`, { mode: 0o755 });
  mkdirSync(f.lock);
  writeFileSync(path.join(f.lock, "pid"), spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim());
  const command = ["sh", "-c", `mkdir '${inside}' || echo OVERLAP; sleep 1; rmdir '${inside}'`];
  const first = f.start("--head", f.head, "first", ...command);
  await until(() => existsSync(paused));
  writeFileSync(path.join(bin, "date"), '#!/bin/sh\ncase "$1" in +%s*) echo 1 ;; *) exec /bin/date "$@" ;; esac\n', { mode: 0o755 });
  const second = f.start("--head", f.head, "second", ...command);
  await Promise.race([until(() => /testing/.test(second.text)), delay(1500)]);
  writeFileSync(go, "");
  assert.deepEqual([await first.exited, await second.exited], [0, 0], first.text + second.text);
  assert.doesNotMatch(first.text + second.text, /OVERLAP/);
  assert.ok(!existsSync(f.lock));
});

test("AC-66 a stopped run removes its lock once, so a lock taken right after it stays", LIMIT, async (t) => {
  const f = fixture(t);
  const removals = f.file("removals");
  writeFileSync(path.join(f.file("bin"), "rm"), `#!/bin/sh
[ "$*" = "-rf ${f.lock}" ] && echo removed >> '${removals}'
exec /bin/rm "$@"
`, { mode: 0o755 });
  const job = f.start("--head", f.head, "stopped", "sh", "-c", "echo RUNNING; sleep 1");
  await until(() => job.text.includes("RUNNING"));
  process.kill(job.pid, "SIGTERM");
  assert.equal(await job.exited, 143, job.text);
  assert.equal(readFileSync(removals, "utf8"), "removed\n");
  assert.ok(!existsSync(f.lock));
});

/** Puts `text` in the stand-in home as the script of release `version` installed for `runtime`. */
function release(f, runtime, version, text) {
  const file = path.join(f.home, runtime, "plugins/cache/closedloop-ai/vibe", version, BUILT);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o755 });
  return file;
}

test("one line says this copy differs from the newest installed release, and its command updates it by rename", LIMIT, async (t) => {
  const f = fixture(t);
  const text = readFileSync(f.script, "utf8");
  assert.doesNotMatch((await ran(f, f.head)).text, /differs/, "no release installed");
  release(f, ".claude", "1.1.9", `${text}# older\n`);
  assert.match((await ran(f, f.head)).text, /differs/, "a release installed for one runtime only");
  rmSync(release(f, ".codex", "1.1.10", `${text}# older\n`));
  release(f, ".codex", "1.1.8", `${text}# older\n`);
  const newest = release(f, ".codex", "1.1.116", text);
  assert.doesNotMatch((await ran(f, f.head)).text, /differs/, "1.1.116 is newer than 1.1.9");
  writeFileSync(newest, `${text}# newer\n`);
  const result = await ran(f, f.head);
  assert.equal(result.ran, true, "still runs");
  const lines = result.text.split("\n").filter((line) => line.includes("differs"));
  assert.equal(lines.length, 1);
  const command = lines[0].split("update it: ")[1];
  assert.match(command, /^install -m 755 \S+ \S+\.new && mv -f \S+\.new \S+$/);
  chmodSync(newest, 0o644);
  const inode = statSync(f.script).ino;
  assert.equal(spawnSync("zsh", ["-c", command], { env: f.env }).status, 0);
  assert.equal(readFileSync(f.script, "utf8"), readFileSync(newest, "utf8"));
  assert.notEqual(statSync(f.script).ino, inode, "a new file took the name");
  assert.equal(statSync(f.script).mode & 0o777, 0o755);
  assert.doesNotMatch((await ran(f, f.head)).text, /differs/);
});

test("a native Desktop run needs no Liveblocks secret or API env file, and passes none on", LIMIT, async (t) => {
  const f = fixture(t);
  f.env.CLOSEDLOOP_API_KEY = "from-the-shell";
  delete f.env.LIVEBLOCKS_SECRET;
  const result = await f.run("--head", f.head, "--native-desktop", "owner", "zsh", "-c", 'echo "RAN[${LIVEBLOCKS_SECRET-unset}][${CLOSEDLOOP_API_KEY-unset}]"');
  assert.equal(result.status, 0, result.text);
  assert.match(result.stdout, /^RAN\[unset\]\[unset\]$/m);
});

test("a call with no --head is refused before the queue, so a wrapper named through a variable cannot skip the head check", LIMIT, async (t) => {
  const f = fixture(t);
  for (const args of [["owner", "echo", "RAN"], ["--native-desktop", "owner", "echo", "RAN"]]) {
    const result = await f.run(...args);
    assert.equal(result.status, 2, result.text);
    assert.doesNotMatch(result.stdout, /^RAN$/m);
    assert.match(result.stderr, /--head <sha> is required/);
    assert.ok(!existsSync(f.queue) || readdirSync(f.queue).length === 0, "refused before taking a queue ticket");
  }
  const viaVariable = spawnSync("zsh", ["-c", 'slot_wrapper=$1; sha=$2; "$slot_wrapper" --head "$sha" owner echo RAN', "x", f.script, f.first],
    { cwd: f.worktree, env: f.env, encoding: "utf8", timeout: RUN_LIMIT });
  assert.equal(viaVariable.status, 1, viaVariable.stderr);
  assert.match(viaVariable.stderr, /^HEAD-MISMATCH/m, "a variable --head is still compared with the worktree HEAD");
});

test("the head check runs without Node or an installed plugin and before Docker preflight", LIMIT, async (t) => {
  const f = fixture(t);
  const bin = f.file("bin");
  for (const tool of ["node", "npm", "npx"]) writeFileSync(path.join(bin, tool), "#!/bin/sh\necho called >> \"$CALLS\"\nexit 1\n", { mode: 0o755 });
  f.env.CALLS = f.file("calls");
  assert.equal((await ran(f, f.head)).ran, true);
  writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n");
  assert.match((await ran(f, f.first)).stderr, /^HEAD-MISMATCH/m);
  assert.ok(!existsSync(f.env.CALLS));
});

test("the provider's slot command is the copy this script installs, and the README's one command installs it", () => {
  const { slotCommand } = JSON.parse(readFileSync(path.join(PROVIDER, "provider.json"), "utf8")).data.recipes.e2e;
  assert.equal(path.basename(slotCommand), path.basename(SCRIPT));
  const build = JSON.parse(readFileSync(path.join(PROVIDER, "build.json"), "utf8"));
  assert.equal(build.scripts["scripts/e2e-slot.sh"], BUILT);
  const command = `install -m 755 <vibe plugin>/${BUILT} ${slotCommand}.new && mv -f ${slotCommand}.new ${slotCommand}`;
  assert.ok(readFileSync(path.join(PROVIDER, "README.md"), "utf8").includes(command));
});
