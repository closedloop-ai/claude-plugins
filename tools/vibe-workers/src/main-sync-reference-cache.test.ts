import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { committedInputReferences, referenceMatches, type ReferenceScanStats } from "./main-sync-input-references.js";

const fixtures: string[] = [];
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }); });

function checkout(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "vibe-reference-cache-test-"));
  fixtures.push(dir);
  const root = join(dir, "main");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-q");
  for (const [name, text] of Object.entries(files)) {
    const slash = name.lastIndexOf("/");
    if (slash !== -1) mkdirSync(join(root, name.slice(0, slash)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  git("add", ".");
  git("commit", "-qm", "scanner fixture");
  return { root, dir, git, cache: join(root, ".git", "vibe-input-references") };
}

function scan(root: string, candidates: string[], options: { budgetMs?: number; now?: () => number } = {}) {
  let stats: ReferenceScanStats | undefined;
  const matched = committedInputReferences(root, (file, ref) => referenceMatches(root, file, ref, candidates),
    { unparsed: () => false, report: () => {}, ...options, measure: result => { stats = result; } });
  return { matched, hits: stats?.hits, modules: stats?.modules };
}

it("ISS-16247 shares extraction across worktrees, rematches private paths, and discards altered entries", () => {
  const { root, dir, git, cache } = checkout({ "usage.ts": "import './private/new.json';\n" });
  expect(scan(root, ["private/old.json"])).toEqual({ matched: false, hits: 0, modules: 1 });
  const linked = join(dir, "linked");
  git("worktree", "add", "--detach", linked);
  expect(scan(linked, ["private/new.json"])).toEqual({ matched: true, hits: 1, modules: 1 });
  const [name] = readdirSync(cache);
  if (!name) throw new Error("missing cache entry");
  const file = join(cache, name);
  const bytes = readFileSync(file);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  writeFileSync(file, bytes);
  expect(scan(linked, ["private/new.json"])).toEqual({ matched: true, hits: 0, modules: 1 });
  writeFileSync(join(linked, "usage.ts"), "import './private/dirty.json';");
  expect(scan(linked, ["private/dirty.json"])).toEqual({ matched: true, hits: 0, modules: 1 });
});

it("ISS-16247 retains completed extraction when a scan stalls and advances past the cumulative bound", () => {
  const { root } = checkout({ "a.ts": "export const a = 1;", "b.ts": "export const b = 2;", "c.ts": "export const c = 3;" });
  const stalled = [0, 3, 16];
  expect(() => scan(root, [], { budgetMs: 10, now: () => stalled.shift() ?? 16 }))
    .toThrow(/private-input-references stalled.*after 1 of 3 committed modules/);
  let time = 0;
  expect(scan(root, [], { budgetMs: 10, now: () => (time += 6) })).toEqual({ matched: false, hits: 2, modules: 3 });
});

it("ISS-16247 rechecks a collector when its nearest package changes", () => {
  const { root, git } = checkout({ "a.ts": "export const a = 1;", "app/scan.ts": "import { globSync } from 'glob'; globSync('private/*.json');\n" });
  expect(scan(root, ["app/private/new.json"]).matched).toBe(false);
  writeFileSync(join(root, "app/package.json"), "{}");
  // The collector's base depends on filesystem state even when its own blob never changes.
  expect(scan(root, ["app/private/new.json"])).toEqual({ matched: true, hits: 1, modules: 2 });
  git("add", "app/package.json");
  git("commit", "-qm", "add collector package");
  expect(scan(root, []).hits).toBe(1);
});
