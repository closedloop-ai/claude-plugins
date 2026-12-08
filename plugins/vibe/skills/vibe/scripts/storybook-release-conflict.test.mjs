import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeHome, runNode } from "./test-fixtures.mjs";

const script = fileURLToPath(new URL("./storybook-version-merge.mjs", import.meta.url));
const versionFile = "package.json";
const historyFile = "history.ts";

function stageReleaseMerge(t, conflictingDependency) {
  const home = makeHome("vibe-release-conflict-");
  t.after(home.cleanup);
  const wt = path.join(home.root, "repo");
  git(home.root, ["init", "-q", "-b", "main", wt], home.home);
  const run = args => git(wt, args, home.home);
  const put = (file, text) => writeFileSync(path.join(wt, file), text);
  const pkg = (version, dependencies) => JSON.stringify({ version, dependencies }) + "\n";
  const history = (...releases) => ["export const versions = [", ...releases.map(([version, summary]) => `  { version: "${version}", summary: "${summary}" },`), "];", ""].join("\n");
  const base = ["1.0.0", "base"];
  mkdirSync(path.join(wt, ".vibe"));
  put(".vibe/storybook-rules.json", JSON.stringify({ release: { versionFile, historyFiles: [historyFile] } }));
  put(versionFile, pkg(base[0], { common: "1" }));
  put(historyFile, history(base));
  run(["add", "."]);
  run(["commit", "-qm", "Base"]);
  run(["switch", "-qc", "vibe/session"]);
  put(versionFile, pkg("1.1.0", { common: conflictingDependency ? "2" : "1", "@tanstack/react-query": "^5.90.20" }));
  put(historyFile, history(["1.1.0", "session"], base));
  run(["commit", "-qam", "Session release"]);
  run(["switch", "-q", "main"]);
  put(versionFile, pkg("1.0.1", { common: conflictingDependency ? "3" : "1", upstream: "4" }));
  put(historyFile, history(["1.0.1", "upstream"], base));
  run(["commit", "-qam", "Upstream release"]);
  run(["switch", "-q", "vibe/session"]);
  assert.throws(() => run(["merge", "--no-commit", "main"]), /Command failed/);
  return { wt, run, result: () => runNode(script, ["--worktree", wt], home.home) };
}

test("resolving the version preserves both sides' independent dependency and history edits", t => {
  const { wt, result } = stageReleaseMerge(t, false);
  const response = result();
  assert.equal(response.status, 0, response.stdout);
  const manifest = JSON.parse(readFileSync(path.join(wt, versionFile), "utf8"));
  assert.deepEqual(manifest, { version: "1.1.0", dependencies: { common: "1", "@tanstack/react-query": "^5.90.20", upstream: "4" } });
  assert.match(readFileSync(path.join(wt, historyFile), "utf8"), /"1.1.0", summary: "session"[\s\S]*"1.0.1", summary: "upstream"/);
});

test("conflicting dependency edits are named and neither release file is staged", t => {
  const { run, result } = stageReleaseMerge(t, true);
  const response = result();
  assert.equal(response.status, 2, response.stdout);
  assert.match(response.json.reason, /package\.json.*dependencies\.common/);
  assert.deepEqual(run(["diff", "--name-only", "--diff-filter=U"]).split("\n").sort(), [historyFile, versionFile]);
});
