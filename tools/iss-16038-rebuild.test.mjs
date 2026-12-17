import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import test from "node:test";

test("rebuild the generated edition and worker dist", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "iss-16038-build-"));
  const checkout = path.join(scratch, "tree");
  const git = (...args) => execFileSync("git", args, { maxBuffer: 48 * 1024 * 1024 });
  const outputs = ["plugins/vibe-closedloop", "plugins/vibe/skills/vibe/scripts/dist", "plugins/vibe/lib/vibe/scripts"];
  let patch;
  try {
    git("worktree", "add", "--detach", checkout, "HEAD");
    for (const tool of ["vibe-workers", "vibe-closedloop-build"]) {
      for (const args of [["ci"], ["run", "build"]]) {
        execFileSync("npm", args, { cwd: path.join(checkout, "tools", tool), stdio: "inherit" });
      }
    }
    git("-C", checkout, "add", "-N", "--", ...outputs);
    patch = git("-C", checkout, "diff", "--binary", "HEAD", "--", ...outputs);
    assert.ok(patch.length > 0);
  } finally {
    git("worktree", "remove", "--force", checkout);
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync("iss-16038-rebuild.json", JSON.stringify({
    commit: git("rev-parse", "HEAD").toString().trim(),
    patchGzipBase64: gzipSync(patch).toString("base64"),
  }) + "\n");
});
