import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const check = fileURLToPath(new URL("../vibe-core-pr-check.mjs", import.meta.url));

it("requires both PR disclosures for every vibe-core diff and rejects a version-only core bump", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vibe-core-change-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path: string, text: string) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const manifest = (version: string) => {
    for (const runner of ["claude", "codex"]) write(`plugins/vibe-core/.${runner}-plugin/plugin.json`, JSON.stringify({ version, name: "vibe-core" }));
  };
  const commit = (name: string) => {
    git("add", "--all");
    git("commit", "-m", name);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    git("config", "user.name", "Test Fixture");
    git("config", "user.email", "test@example.test");
    git("config", "commit.gpgsign", "false");
    manifest("1.0.0");
    const base = commit("base");
    const run = (head: string, body: string) => {
      const event = join(cwd, ".git", "pull-request.json");
      writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head }, body } }));
      return spawnSync(process.execPath, [check, event], { cwd, encoding: "utf8" });
    };
    write("plugins/vibe/hooks/behavior.mjs", "// new behavior\n");
    const vibeOnly = commit("vibe-only behavior");
    const clean = run(vibeOnly, "");
    expect(clean.status, clean.stderr).toBe(0);
    manifest("1.0.1");
    const versionOnly = commit("accidental bump");
    const reason = "## Why vibe-core changed\n\nRegister the Stop event so it can reach the existing runtime.";
    const note = "## Codex hook re-approval\n\nOperators may need to re-approve Codex hooks.";
    const full = `${reason}\n\n${note}`;
    expect(run(versionOnly, full).stderr).toContain("version-only");
    write("plugins/vibe-core/hooks/stop.mjs", "// stable delegate\n");
    const real = commit("needed delegate");
    expect(run(real, "").stderr).toContain("Why vibe-core changed");
    expect(run(real, reason).stderr).toContain("Codex hook re-approval");
    expect(run(real, `<!--\n${full}\n-->\n`).status).toBe(1);
    const disclosed = run(real, full);
    expect(disclosed.status, disclosed.stderr).toBe(0);
    expect(disclosed.stdout).toContain("plugins/vibe-core/hooks/stop.mjs");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
