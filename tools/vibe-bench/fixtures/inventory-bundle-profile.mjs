// Run in a validation lane: node tools/vibe-bench/fixtures/inventory-bundle-profile.mjs <baseline commit>.
// Both revisions see the same on-disk Git worktree and the same diff.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const base = process.argv[2];
if (!/^[a-f0-9]{40}$/.test(base ?? "")) throw new Error("Supply the baseline commit SHA.");
const scratch = mkdtempSync(path.join(tmpdir(), "inventory-profile-"));
const fixture = path.join(scratch, "fixture");
const baseline = path.join(scratch, "baseline");
const stems = ["index", "types", "service"];
const changed = Array.from({ length: 40 }, (_, i) => `packages/unit-${i}/src/${stems[i % stems.length]}.ts`);
const testCount = 11_000;
const hostCount = 21_000;

function command(binary, args, cwd) {
  return execFileSync(binary, args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 90_000 });
}

function git(cwd, ...args) {
  return command("git", args, cwd).trimEnd();
}

function write(file, contents) {
  const target = path.join(fixture, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function makeFixture() {
  mkdirSync(fixture);
  git(fixture, "init", "--quiet", "--template=");
  git(fixture, "config", "user.name", "Inventory Profile");
  git(fixture, "config", "user.email", "inventory-profile@example.invalid");
  for (const [i, file] of changed.entries()) {
    write(file, "export const value = 0;\n");
    const name = stems[i % stems.length];
    write(file.replace(/\.ts$/, ".test.ts"), `import { value } from "./${name}";\nvoid value;\n`);
    write(file.replace(/\.ts$/, ".stories.ts"), `import { value } from "./${name}";\nexport default { title: "Example/${i}" };\nexport const Default = { args: { value } };\n`);
  }
  for (let i = 0; i < hostCount; i++) {
    const source = changed[i % changed.length];
    const directory = `packages/host-${i % 250}/src`;
    const specifier = path.posix.relative(directory, source).replace(/\.ts$/, "");
    // The broad stem matches are mostly incidental. A small fraction also
    // exercise bare-specifier resolution, which used to reread the provider binding and contract.
    const bare = i % 400 === 0 ? `import { value as aliased } from "@repo/${source.split("/")[1]}";\n` : "";
    const incidental = `export const names = ["index", "types", "service"];\n`;
    write(`${directory}/host-${i}.ts`, bare + incidental + `export { value } from "${specifier}";\n`);
  }
  for (let i = changed.length; i < testCount; i++) {
    const file = changed[i % changed.length];
    const directory = `packages/host-${i % 250}/tests`;
    const specifier = path.posix.relative(directory, file).replace(/\.ts$/, "");
    const reader = i % 20 === 0 ? `// @vibe-test-reads ${file}\n` : "";
    write(`${directory}/host-${i}.test.ts`, reader + `import { value } from "${specifier}";\nconst index = value;\nvoid index;\n`);
  }
  git(fixture, "add", ".");
  git(fixture, "commit", "--quiet", "-m", "Create inventory profile fixture");
  for (const file of changed) write(file, "export const value = 1;\n");
  const tracked = git(fixture, "ls-files").split("\n").length;
  process.stderr.write(`Inventory fixture: ${tracked} tracked files, ${testCount} tests, ${changed.length} changed sources\n`);
  return git(fixture, "diff", "HEAD", "--");
}

const hotspotNames = {
  importers: ["importers", "collectImporters"],
  providerLookup: ["workspaceAlias", "sessionBinding"],
  siblingLookup: ["siblingTests", "siblingStories", "trackedByDirectory"],
  fileReaderTests: ["fileReaderTests"],
};

function sampledTimes(profile) {
  const frames = new Map(profile.nodes.map(node => [node.id, node.callFrame.functionName]));
  const parents = new Map(profile.nodes.flatMap(({ id, children = [] }) => children.map(child => [child, id])));
  const totals = Object.fromEntries(Object.keys(hotspotNames).map(name => [name, 0]));
  for (const [i, sample] of profile.samples.entries()) {
    const stack = new Set();
    for (let frame = sample; frame !== undefined; frame = parents.get(frame)) stack.add(frames.get(frame));
    for (const [stage, names] of Object.entries(hotspotNames)) {
      if (names.some(name => stack.has(name))) totals[stage] += profile.timeDeltas[i] / 1000;
    }
  }
  return Object.fromEntries(Object.entries(totals).map(([stage, ms]) => [stage, Math.round(ms)]));
}

async function profileBundle(revision, checkout, diffText) {
  const vibe = path.join(checkout, "plugins/vibe");
  const load = name => import(pathToFileURL(path.join(vibe, name)).href);
  const { buildInventoryBundle } = await load("skills/handoff/scripts/inventory-bundle.mjs");
  const { createGraphPack } = await load("skills/vibe/scripts/graph-pack.mjs");
  const { execCommand } = await load("skills/vibe/scripts/ws3-exec.mjs");
  const { useSessionWorktree } = await load("lib/vibe/scripts/provider.mjs");
  write(".git/vibe-session.json", JSON.stringify({ provider: {
    state: "bound",
    name: "vibe-closedloop-provider",
    root: path.join(checkout, "plugins/vibe-closedloop-provider"),
    capabilities: ["recipes", "graph"],
  } }));
  useSessionWorktree(fixture);
  let reads = 0;
  let grepCalls = 0;
  let grepMs = 0;
  const read = file => {
    reads++;
    return readFileSync(file, "utf8");
  };
  const pack = createGraphPack({ read, run(binary, args, options) {
    if (args[2] !== "grep") return execCommand(binary, args, options);
    grepCalls++;
    const start = performance.now();
    const result = execCommand(binary, args, options);
    grepMs += performance.now() - start;
    return result;
  } });
  const sampler = new Session();
  sampler.connect();
  let bundle;
  try {
    await sampler.post("Profiler.enable");
    await sampler.post("Profiler.setSamplingInterval", { interval: 1000 });
    await sampler.post("Profiler.start");
    const start = performance.now();
    bundle = await buildInventoryBundle({
      worktree: fixture, diffText, backendFiles: [], record: null,
      readHead: file => read(path.join(fixture, file)), pack,
    });
    const wallMs = Math.round(performance.now() - start);
    const { profile } = await sampler.post("Profiler.stop");
    const timings = { revision, wallMs, sampledMs: sampledTimes(profile), grepCalls, grepMs: Math.round(grepMs), reads };
    process.stderr.write(`INVENTORY_PROFILE ${JSON.stringify(timings)}\n`);
  } finally {
    sampler.disconnect();
  }
  assert.equal(bundle.unavailable, undefined);
  assert.equal(bundle.skipped, undefined);
  assert.equal(bundle.blastBundle.files.length, changed.length);
  return bundle;
}

process.stderr.write("INVENTORY_PROFILE_BEGIN\n");
try {
  mkdirSync(baseline);
  const archive = path.join(scratch, "baseline.tar");
  try {
    git(root, "cat-file", "-e", base + "^{commit}");
  } catch {
    git(root, "fetch", "--no-tags", "origin", base);
  }
  git(root, "archive", "--output", archive, base, "plugins/vibe", "plugins/vibe-closedloop-provider");
  command("tar", ["-xf", archive, "-C", baseline], root);
  const diff = makeFixture();
  const before = await profileBundle("before", baseline, diff);
  const after = await profileBundle("after", root, diff);
  assert.deepEqual(after, before);
  process.stderr.write("INVENTORY_PROFILE_END\n");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
