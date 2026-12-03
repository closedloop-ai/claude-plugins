// Proof lines for a fleet writer's push-ready head, read by board.mjs push-check (proof-receipts.mjs holds the checks).

import { existsSync, readFileSync } from "node:fs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { bodyCommandProblems, pushReadyProofProblems } = await vibeCore("lib/handoff/scripts/proof-receipts.mjs");
const { gatePath } = await vibeCore("lib/handoff/scripts/handoff-gate-check.mjs");
const { e2eGateProblems } = await vibeCore("lib/handoff/scripts/e2e-gate-check.mjs");
const { sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");

/**
 * Proof lines for a writer's head. A vibe row (a readable session record, or a `vibe/` branch) is refused when its
 * receipts are missing or unreadable here, and so is a row with no local tree and no branch, remote or not, whose kind
 * cannot be read; any other row has only its PR body's commands checked and a note for the rest (orchestrator rulings,
 * 2026-11-25 and 2026-11-26). `trustedBase` returns the base a local vibe row's receipts are checked against, and
 * `published` its upstream head: a test case unchanged since that pushed head needs no mutation proof here, though the
 * handoff gate and PR create still ask (proof-scope.mjs). With `prePrChecks` (its pull request was opened at or after
 * the pre-PR gate's ruling, full-ci-check.mjs), a local row is also refused while a required e2e spec has no run
 * receipt, or its PR body (for a vibe row, the one its handoff gate bound when none is given) lists a required e2e lane
 * as not run (e2e-gate-check.mjs); PR create asks every other row. `refuse` lines hold READY; `notes` print after it.
 */
export function pushProofLines(name, row, { head, body, trustedBase, published = () => null, prePrChecks = false }) {
  const local = Boolean(row?.worktree) && row.where !== "remote";
  const session = local ? readSessionRecord(row.worktree) : null;
  if (!session && /^vibe\//.test(row?.branch ?? "")) {
    return { refuse: [`PROOF-UNCHECKED ${name} ${head}: a vibe row's proof receipts are not readable here; run proof-receipts.mjs check on its host; it is not ready`], notes: [] };
  }
  if (!local && !row?.branch) {
    const registered = row?.where === "remote" ? "a remote row registered without --branch" : "a row registered with no --worktree and no --branch";
    return { refuse: [`PROOF-UNCHECKED ${name} ${head}: ${registered} has no readable kind; re-register it with board.mjs writer ${name} --branch <its branch> so the kind can be read; it is not ready`], notes: [] };
  }
  const e2eLines = (bodyFile, binding) => !prePrChecks || !row.worktree ? [] : e2eGateProblems(row.worktree, { base: trustedBase(), head,
    bodyText: bodyFile && existsSync(bodyFile) ? readFileSync(bodyFile, "utf8") : "", binding }).map((problem) => `E2E-NOT-RUN ${name} ${head}: ${problem}`);
  if (session) {
    const pushed = published();
    const witness = gatePath(row.worktree);
    const boundBody = existsSync(witness) ? JSON.parse(readFileSync(witness, "utf8")).evidence?.body?.path : null;
    return { refuse: [...pushReadyProofProblems(row.worktree, { base: trustedBase(), head, bodyFile: body, witness, pushed: pushed ? [pushed] : [] })
      .map((problem) => `PROOF-MISSING ${name} ${head}: ${problem}`), ...e2eLines(body ?? boundBody, sessionBinding(row.worktree))], notes: [] };
  }
  const notes = [`PROOF-UNCHECKED ${name} ${head}: not a vibe row; reproduction, mutation proofs and ticket commands are not checked`];
  if (!body) return { refuse: local ? e2eLines(null, null) : [], notes };
  if (!local) return { refuse: [], notes: [...notes, `PROOF-UNCHECKED ${name} ${head}: no local receipt to check the PR body's commands against`] };
  return { refuse: [...bodyCommandProblems(row.worktree, { head, bodyText: readFileSync(body, "utf8") }).map((problem) => `PROOF-MISSING ${name} ${head}: ${problem}`),
    ...e2eLines(body, null)], notes };
}
