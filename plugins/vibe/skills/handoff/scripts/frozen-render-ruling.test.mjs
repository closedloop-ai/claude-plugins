import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, runNode } from "../../vibe/scripts/test-fixtures.mjs";
import { INVENTORY, setup } from "./handoff-inventory-test-support.mjs";

test("ISS-14387 frozen render can be left not run on a scoped, ruled follow-up to an open PR", (t) => {
  const component = "packages/design-system/components/cell.tsx";
  const story = "apps/storybook/stories/cell.stories.tsx";
  const { root, worktree, home } = setup(t, "ruled-frozen", {
    [component]: "export const Cell = () => 'old';\n",
    [story]: `import { Cell } from "../../../${component}";
export default { title: "Composites/Cell", tags: ["v1.0"], component: Cell };
export const Default = {};
`,
  });
  const command = (...args) => git(worktree, args, home).trim();
  const write = (file, value) => writeFileSync(path.join(worktree, file), value);
  write("README.md", "Original published change.\n");
  command("commit", "-qam", "initial PR");
  const published = command("rev-parse", "HEAD");
  const branch = command("branch", "--show-current");
  const sessionPath = path.join(command("rev-parse", "--absolute-git-dir"), "vibe-session.json");
  const session = JSON.parse(readFileSync(sessionPath, "utf8"));
  writeFileSync(sessionPath, JSON.stringify({ ...session, pullRequest: { repo: "closedloop-ai/symphony-alpha", number: 17, head: published } }));
  write(component, "export const Cell = () => 'new';\n");
  command("commit", "-qam", "follow-up");
  const commit = command("rev-parse", "HEAD");
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const reply = (state) => {
    const fixture = JSON.stringify({ number: 17, state, headRefName: branch, headRefOid: commit, baseRefName: "main", isCrossRepository: false });
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh
case "$1 $2 $3" in
  "pr view 17") printf '%s\n' '${fixture}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  };
  reply("OPEN");
  const evidenceFile = (name, content) => {
    const file = path.join(root, name);
    writeFileSync(file, content);
    return file;
  };
  const reason = "Run targeted tests on the follow-up";
  const body = evidenceFile("body.md", `Frozen render: not run under R-TARGETED-TESTS (${reason}).\n`);
  const ruling = evidenceFile("rulings.md", "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n\nFrozen render: not run.\n");
  const prs = evidenceFile("prs.json", "[]");
  const row = { status: "not-run", commit, ruling: "R-TARGETED-TESTS", reason, storyFiles: [story] };
  const inventory = (frozenRender) => {
    const runs = evidenceFile("runs.json", JSON.stringify({ frozenRender, targetedTestsRuling: { id: row.ruling, source: "rulings" } }));
    return runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--body", body,
      "--runs", runs, "--commit", commit, "--prs-json", prs, "--rulings", ruling], home,
    { PATH: `${bin}${path.delimiter}${process.env.PATH}` }).json.diffRules;
  };

  const scoped = inventory(row);
  assert.ok(!scoped.blocking.some(({ rule }) => rule === "frozen-render"), JSON.stringify(scoped));
  assert.deepEqual(scoped.frozenRenderDisposition, {
    status: "not-run", commit, ruling: row.ruling, storyFiles: [story],
    disclosure: `Frozen render: not run under ${row.ruling} (${reason}).`,
  });
  const stale = inventory({ ...row, commit: published });
  assert.ok(stale.blocking.some(({ rule }) => rule === "frozen-render"));
  assert.match(stale.frozenRenderDisposition.problem, /clean published commit/);
  const wrongScope = inventory({ ...row, storyFiles: [component] });
  assert.match(wrongScope.frozenRenderDisposition.problem, /exact affected story files/);
  writeFileSync(ruling, "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n");
  const silentRuling = inventory(row);
  assert.match(silentRuling.frozenRenderDisposition.problem, /does not explicitly state/);
  writeFileSync(ruling, "## R-TARGETED-TESTS (Operator, 2026-12-11)\nUse targeted tests.\n\nFrozen render: not run.\n");
  reply("CLOSED");
  const closed = inventory(row);
  assert.ok(closed.blocking.some(({ rule }) => rule === "frozen-render"));
  assert.match(closed.frozenRenderDisposition.problem, /open PR/);
});
