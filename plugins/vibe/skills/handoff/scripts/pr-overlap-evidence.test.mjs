import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { sessionChangeLog } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { git, makeCheckout, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { pullRequestFacts } from "./pr-facts.mjs";

test("PR overlap is required in the handoff evidence without adding it to the description", (t) => {
  const fixture = makeHome("overlap-evidence-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "maple-notes");
  makeCheckout({ ...fixture, checkout: worktree, remoteUrl: "https://github.com/acorn-labs/maple-notes.git" });
  const base = git(worktree, ["rev-parse", "HEAD"], fixture.home);
  writeFileSync(path.join(worktree, "README.md"), "Revised notes.\n");
  const body = "## Summary\nClarified the setup notes.";
  const overlap = "Overlap: #48\n";
  const prs = [{ number: 48, title: "Clarify installation", headRefName: "install-notes", files: ["README.md"] }];
  const inspect = (ticketText, overrides) => pullRequestFacts({
    worktree, base, include: new Set(["README.md"]), prs, body, runs: {}, commit: base, ticketText, ...overrides,
  });
  const missingOverlap = (result) => result.prEvidenceProblems.filter(problem => problem.includes("Overlap:"));
  assert.deepEqual(missingOverlap(inspect("Verify wording.", { body: body + "\n" + overlap })), [
    'record "Overlap: #48" in the session change log', 'record "Overlap: #48" in the ticket',
  ]);
  writeFileSync(sessionChangeLog(worktree).file, overlap);
  assert.deepEqual(missingOverlap(inspect("Verify wording.")), ['record "Overlap: #48" in the ticket']);
  const recorded = inspect("Verify wording.\n" + overlap);
  assert.deepEqual(recorded.prBodyProblems, []);
  assert.deepEqual(missingOverlap(recorded), []);
  assert.match(inspect(overlap, { prs: null }).prEvidenceProblems.join(), /overlap is unchecked/);
});
