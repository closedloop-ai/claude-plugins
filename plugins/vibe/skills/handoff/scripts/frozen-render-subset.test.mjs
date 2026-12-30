import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, fstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { rebuildStatics, writeSubsetConfig } from "./frozen-render.mjs";
import { bindProviderInProcess, makeHome } from "../../vibe/scripts/test-fixtures.mjs";

bindProviderInProcess(after);

const FIRST = "apps/storybook/stories/first.stories.tsx";
const SHARED = "packages/app/shared/components/second.stories.tsx";

/** A worktree whose `.storybook` has a main, a preview and preview HTML, and which holds `stories`. */
function worktree(root, name, stories) {
  const dir = path.join(root, name);
  const config = path.join(dir, "apps", "storybook", ".storybook");
  mkdirSync(config, { recursive: true });
  writeFileSync(path.join(config, "main.ts"), "export default { stories: ['../stories/**/*.stories.tsx'], staticDirs: ['../public'] };\n");
  writeFileSync(path.join(config, "preview.tsx"), "export default {};\n");
  writeFileSync(path.join(config, "preview-head.html"), "<style>body { margin: 0 }</style>\n");
  for (const story of stories) {
    mkdirSync(path.dirname(path.join(dir, story)), { recursive: true });
    writeFileSync(path.join(dir, story), "export default { title: 'X' };\n");
  }
  return dir;
}

const INDEXED = { [FIRST]: "./stories/first.stories.tsx", [SHARED]: "../../packages/app/shared/components/second.stories.tsx" };

/** A Storybook index.json holding one story entry per file, by Storybook's importPath (relative to apps/storybook). */
function writeIndex(staging, files) {
  writeFileSync(path.join(staging, "index.json"), JSON.stringify({ v: 5, entries: Object.fromEntries(files.map((file, n) => [`s--${n}`, { id: `s--${n}`, type: "story", importPath: INDEXED[file] }])) }));
}

const subsetDirs = (dir) => readdirSync(path.join(dir, "apps", "storybook")).filter((name) => name.startsWith(".storybook-frozen-"));

test("a subset config reuses .storybook's main and preview and collects only the named story files (ISS-14395)", (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-subset-");
  t.after(cleanup);
  const dir = worktree(root, "wt", [FIRST, SHARED]);
  const config = writeSubsetConfig(dir, [FIRST, SHARED], "token");
  assert.equal(config, path.join(dir, "apps", "storybook", ".storybook-frozen-token"));
  assert.equal(readFileSync(path.join(config, "main.ts"), "utf8"),
    'import config from "../.storybook/main";\n\nexport default { ...config, stories: ["../stories/first.stories.tsx","../../../packages/app/shared/components/second.stories.tsx"] };\n');
  assert.equal(readFileSync(path.join(config, "preview.tsx"), "utf8"), 'export * from "../.storybook/preview";\nexport { default } from "../.storybook/preview";\n');
  assert.equal(readFileSync(path.join(config, "preview-head.html"), "utf8"), "<style>body { margin: 0 }</style>\n");
  assert.equal(existsSync(path.join(config, "preview-body.html")), false);
  const bare = path.join(root, "bare");
  mkdirSync(path.join(bare, "apps", "storybook", ".storybook"), { recursive: true });
  assert.throws(() => writeSubsetConfig(bare, [FIRST], "t"), /has no main file/);
});

test("an outside config restores the Vite root and early stylesheet search", async (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-vite-root-");
  t.after(cleanup);
  const dir = worktree(root, "wt", [FIRST]);
  const storybook = path.join(dir, "apps", "storybook");
  const original = path.join(storybook, ".storybook", "main.ts");
  writeFileSync(original, `export default {
    framework: { name: "@storybook/react-vite", options: { builder: { viteConfigPath: null, configLoader: "runner" } } },
    core: { builder: { name: "@storybook/builder-vite", options: { viteConfigPath: "unused.vite.config.ts" } } },
    async viteFinal(config, { configType }) {
      return { ...config, originalRoot: config.root, configType, root: "/different" };
    },
  };\n`);
  const configDir = writeSubsetConfig(dir, [FIRST], null, path.join(root, "outside"));
  const { default: main } = await import(pathToFileURL(path.join(configDir, "main.ts")).href);
  assert.deepEqual(await main.viteFinal({ root: root, base: "./" }, { configType: "PRODUCTION" }),
    { root: storybook, originalRoot: storybook, configType: "PRODUCTION", base: "./" });
  const { builder: options } = main.framework.options;
  assert.equal(options.configLoader, "runner");
  const { default: earlyConfig } = await import(pathToFileURL(options.viteConfigPath).href);
  assert.deepEqual(await earlyConfig({ command: "build", mode: "production" }),
    { publicDir: path.join(storybook, "public"), css: { postcss: storybook } });
});

test("both checkouts build at once in one heavy slot, each from its own subset config, removed afterwards (ISS-14395)", async (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-subset-build-");
  t.after(cleanup);
  // The base lacks the shared story file, so its subset holds only the first.
  const base = worktree(root, "base", [FIRST]);
  const head = worktree(root, "head", [FIRST, SHARED]);
  const calls = [];
  const stagingPaths = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    const slot = args.findIndex((arg) => path.basename(arg) === "slot-lock.sh");
    assert.deepEqual(args.slice(slot + 1, slot + 7), ["--slots", "1", "--wait-seconds", "1800", "heavy", "frozen-render base head"]);
    const script = args.indexOf("-c");
    assert.ok(script > slot && args[script - 1] === "bash", "one bash runs both builds inside the one slot");
    // After -c come the script, its $0, node and run-bounded, then one `<cwd> <count> <args...>` group per checkout.
    assert.equal(path.basename(args[script + 4]), "run-bounded.mjs");
    let rest = args.slice(script + 5);
    for (const dir of [base, head]) {
      const [cwd, count, ...more] = rest;
      const buildArgs = more.slice(0, Number(count));
      rest = more.slice(Number(count));
      assert.equal(cwd, path.join(dir, "apps", "storybook"));
      const configDir = buildArgs[buildArgs.indexOf("--config-dir") + 1];
      assert.ok(!configDir.startsWith(dir + path.sep));
      const main = readFileSync(path.join(configDir, "main.ts"), "utf8");
      assert.equal(main.includes("second.stories.tsx"), dir === head, "a story file a checkout lacks is left out of its subset");
      const staging = buildArgs.at(-1);
      assert.ok(!staging.startsWith(dir + path.sep));
      stagingPaths.push(staging);
      mkdirSync(staging, { recursive: true });
      writeFileSync(path.join(staging, "index.html"), `built ${path.basename(dir)}`);
      writeIndex(staging, dir === head ? [FIRST, SHARED] : [FIRST]);
    }
    assert.deepEqual(rest, []);
    return { status: 0, stdout: "", stderr: "" };
  };
  await rebuildStatics([base, head], { run, env: {}, storyFiles: [FIRST, SHARED] });
  assert.equal(calls.length, 1);
  assert.ok(stagingPaths.every(staging => !existsSync(path.dirname(staging))));
  for (const dir of [base, head]) {
    assert.equal(readFileSync(path.join(dir, "apps", "storybook", "storybook-static", "index.html"), "utf8"), `built ${path.basename(dir)}`);
    assert.deepEqual(subsetDirs(dir), [], "the subset config is removed after the build");
  }
  const failing = () => ({ status: 1, stdout: "", stderr: "build failed" });
  await assert.rejects(rebuildStatics([base, head], { run: failing, env: {}, storyFiles: [FIRST] }), /Storybook static build failed/);
  for (const dir of [base, head]) {
    assert.deepEqual(subsetDirs(dir), [], "and after a failed one");
    assert.deepEqual(readdirSync(path.join(dir, "apps", "storybook")).filter((name) => name.includes(".vibe-build-")), []);
    assert.equal(readFileSync(path.join(dir, "apps", "storybook", "storybook-static", "index.html"), "utf8"), `built ${path.basename(dir)}`);
  }
});

test("single and parallel builds stream noisy output to private logs and keep bounded failure tails", async (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-subset-parallel-");
  t.after(cleanup);
  const base = worktree(root, "base", [FIRST]);
  const head = worktree(root, "head", [FIRST]);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // Each fake build waits until both have started, so builds run one after another would time out.
  const marks = path.join(root, "marks");
  mkdirSync(marks);
  const fakePnpm = path.join(bin, "pnpm");
  writeFileSync(fakePnpm, `#!/bin/sh
out=
for arg in "$@"; do out="$arg"; done
touch "${marks}/$(basename "$(dirname "$(dirname "$PWD")")")"
# A real Storybook build prints well over spawnSync's default 1 MB buffer.
printf "discard this leading output\\n"
head -c 2000000 /dev/zero | tr '\\0' x
if [ -f "${root}/parallel" ]; then
for i in $(seq 1 100); do [ "$(ls "${marks}" | wc -l)" -ge 2 ] && break; sleep 0.05; done
[ "$(ls "${marks}" | wc -l)" -ge 2 ] || { echo builds-not-parallel >&2; exit 44; }
fi
[ -f "$FAIL_IN/$(basename "$(dirname "$(dirname "$PWD")")")" ] && { printf "last stdout line\\n"; printf "last stderr line\\n" >&2; exit 45; }
mkdir -p "$out"
printf fresh >"$out/index.html"
printf '{"v":5,"entries":{"s--0":{"type":"story","importPath":"./stories/first.stories.tsx"}}}' >"$out/index.json"
`);
  chmodSync(fakePnpm, 0o700);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SLOT_LOCK_DIR: path.join(root, "locks"), SLOT_LOCK_POLL_SECONDS: "0.01", FAIL_IN: path.join(root, "fail") };
  const run = (command, args, options) => {
    for (const fd of options.stdio.slice(1)) assert.equal(fstatSync(fd).mode & 0o777, 0o600);
    // A tight capture budget would kill a build if stdout/stderr were connected to pipes again.
    return spawnSync(command, args, { ...options, maxBuffer: 1024 });
  };
  for (const dirs of [[head], [base, head]]) {
    for (const name of readdirSync(marks)) rmSync(path.join(marks, name));
    if (dirs.length > 1) writeFileSync(path.join(root, "parallel"), "");
    const options = { run, env, storyFiles: [FIRST] };
    await rebuildStatics(dirs, options);
    for (const dir of dirs) {
      assert.equal(readFileSync(path.join(dir, "apps", "storybook", "storybook-static", "index.html"), "utf8"), "fresh");
    }
  }
  mkdirSync(path.join(root, "fail"));
  writeFileSync(path.join(root, "fail", "head"), "");
  for (const dirs of [[head], [base, head]]) {
    for (const name of readdirSync(marks)) rmSync(path.join(marks, name));
    if (dirs.length > 1) writeFileSync(path.join(root, "parallel"), "");
    else rmSync(path.join(root, "parallel"), { force: true });
    await assert.rejects(rebuildStatics(dirs, { run, env, storyFiles: [FIRST] }),
      (error) => /last stdout line.*last stderr line/s.test(error.message) &&
        !error.message.includes("discard this leading output") && error.message.length < 4_200);
  }
  assert.equal(readFileSync(path.join(base, "apps", "storybook", "storybook-static", "index.html"), "utf8"), "fresh", "no output is replaced when either build fails");
});

test("a subset build whose index lacks a story file it was given fails, leaving both prior outputs in place (ISS-14395)", async (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-subset-index-");
  t.after(cleanup);
  const base = worktree(root, "base", [FIRST, SHARED]);
  const head = worktree(root, "head", [FIRST, SHARED]);
  for (const dir of [base, head]) {
    mkdirSync(path.join(dir, "apps", "storybook", "storybook-static"), { recursive: true });
    writeFileSync(path.join(dir, "apps", "storybook", "storybook-static", "index.html"), "prior");
  }
  const run = (_command, args) => {
    let rest = args.slice(args.indexOf("-c") + 5);
    for (const dir of [base, head]) {
      const [, count, ...more] = rest;
      const staging = more.slice(0, Number(count)).at(-1);
      rest = more.slice(Number(count));
      mkdirSync(staging, { recursive: true });
      writeFileSync(path.join(staging, "index.html"), "new");
      // The head's build matched only the first story file, as a glob that cannot match the other would.
      writeIndex(staging, dir === head ? [FIRST] : [FIRST, SHARED]);
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(rebuildStatics([base, head], { run, env: {}, storyFiles: [FIRST, SHARED] }),
    new RegExp(`did not index ${SHARED.replaceAll(".", "\\.")} \\(head\\)`));
  for (const dir of [base, head]) {
    assert.equal(readFileSync(path.join(dir, "apps", "storybook", "storybook-static", "index.html"), "utf8"), "prior");
    assert.deepEqual(readdirSync(path.join(dir, "apps", "storybook")).filter((name) => name.includes(".vibe-build-") || name.startsWith(".storybook-frozen-")), []);
  }
});

test("ISS-13900: single and parallel static build timeouts name the deadline and retry", async (t) => {
  const { root, cleanup } = makeHome("vibe-frozen-build-timeout-");
  t.after(cleanup);
  const base = worktree(root, "base", [FIRST]);
  const head = worktree(root, "head", [FIRST]);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // Emulate the bounded runner's timeout exit without waiting ten minutes.
  writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\ncase \"$PWD\" in */head/*) exit 124;; *) exit 1;; esac\n", { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SLOT_LOCK_DIR: path.join(root, "locks") };
  for (const dirs of [[head], [base, head], [head, base]]) {
    await assert.rejects(rebuildStatics(dirs, { env }),
      /Storybook static build timed out after 600 s\. Retry the same frozen-render command\./);
  }
});

test("a heavy-slot admission timeout is reported as busy, and a failed build names both of its output streams", async (t) => {
  const { FrozenSlotBusy } = await import("./frozen-render.mjs");
  const home = makeHome("vibe-frozen-busy-");
  t.after(home.cleanup);
  const dir = worktree(home.root, "head", [FIRST]);
  const calls = [];
  const busy = (command, args, options) => {
    calls.push([command, ...args]);
    writeFileSync(options.stdio[2], "slot-lock: admission deadline exceeded for heavy after 900 s\n");
    return { status: 75 };
  };
  await assert.rejects(rebuildStatics([dir], { run: busy, env: {} }), (error) => error instanceof FrozenSlotBusy && /waiting for a heavy slot/.test(error.message));
  // The build's own 600 s bound starts inside the admitted command, so time spent waiting for a slot never shortens it.
  const [argv] = calls;
  const admitted = argv.indexOf("heavy") + 2;
  assert.ok(argv[1].endsWith("slot-lock.sh") && argv.indexOf("heavy") > 0, argv.join(" "));
  assert.deepEqual([argv[admitted + 1].endsWith("run-bounded.mjs"), argv[admitted + 2], argv[admitted + 3]], [true, "600", "pnpm"], argv.join(" "));
  const other75 = () => ({ status: 75, stdout: "", stderr: "a different temporary failure" });
  await assert.rejects(rebuildStatics([dir], { run: other75, env: {} }), (error) => !(error instanceof FrozenSlotBusy) && /Storybook static build failed/.test(error.message));
  const failed = (_command, _args, options) => {
    writeFileSync(options.stdio[1], "vite built 3 chunks\nlast stdout line");
    writeFileSync(options.stdio[2], "Error: cannot resolve ./missing\nlast stderr line");
    return { status: 1 };
  };
  await assert.rejects(rebuildStatics([dir], { run: failed, env: {} }),
    (error) => /stdout: [^|]*last stdout line \| stderr: [^|]*last stderr line$/.test(error.message));
});
