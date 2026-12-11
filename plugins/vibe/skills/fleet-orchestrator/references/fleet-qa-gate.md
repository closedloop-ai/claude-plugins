# fleet-orchestrator: quality gates and QA

<!-- provider-rule -->
Lines that start `> Provider` stand for an optional provider's text. With no provider bound, follow the generic text.
<!-- end provider-rule -->

Moved out of `../SKILL.md`, which says when to read it; later edits to that text land here. Markdown links are relative to this file; other paths stay relative to the skill folder.

> Read `../vibe/references/quality-loop-visual-qa.md` (block `when-to-capture`) before any screenshot capture or visual QA pass, in the loop or at handoff.

<!-- block: qa-gate-rules -->
- Give a visual critic the ticket's original criteria and the applicable operator rulings with the review brief. If a proposed fix contradicts either, return a QUESTION citing the conflict and keep it out of defect dispositions.
- QA happens before merge; never call a PR ready to enqueue before its QA is done.
- Use `board.mjs <program> hold-pr <writer> --reason <why>` to keep a fleet-owned PR draft while held. `merge-list-add <writer>` admits its verified ready head and marks it ready.
> Provider `tickets` (block `unit-review` of `fleet/fleet-qa-gate.md`)
- Each PR moves through independent review, fixes, verification, visual review where needed, one feature-complete QA pass, operator QA, one main merge, then enqueue.
<!-- generic: qa-impact -->
- QA evidence records screen, host, state and flag arm. Later diffs use handoff's `qa-impact.mjs` with importers and lanes. Obey its scope; `None` runs no local lane, screenshot, audit or critic. CI is per push. This also governs the final main merge before `shepherd.mjs`.
<!-- end generic: qa-impact -->
> Provider `recipes` (block `qa-impact` of `fleet/fleet-qa-gate.md`)

- Off by default and an open owner decision: with `FLEET_REVIEW_HANDOFF_ONLY=1`, `node scripts/review-chain.mjs --pr-head <sha> --handoff-reviewed-head <sha the writer's handoff review reports covering>` prints `verify-fixes-only` when that review covered the PR's exact head, and the orchestrator then runs only the verification of the fixes in place of its own independent review. Any other output, an unset variable or a head that moved after the handoff review keeps the full chain above.
- Before an audit, reconcile operator chat and AskUserQuestion answers plus guide-session and QA records into `<orchDir>/rulings.md`, then run `node ../handoff/scripts/rulings-check.mjs --program <orchDir>/rulings.md --record <transcript-or-record> ...`; audit the acceptance criteria together with those rulings.
- Before showing `<orchDir>/review.md`, run `node scripts/review-page-check.mjs <orchDir>/review.md`.
- The QA plan is a two-way trace between that list and the diff: each checkpoint cites one criterion ID, a diff change mapping to no criterion is a finding, and a criterion with no change and no coverage is a gap. Regression checks on neighboring surfaces are labeled separately; a regression failure is a bug, never a new requirement.
- Agent-first QA has zero human checkpoints by default: an agent uses the repository's run-and-drive skill from Roles when available for each screen it can drive, leaving only real-device feel, assistive tech, undrivable flows or unresolved product calls to the operator. Initial lanes use `pre-pr-lanes.mjs check --report`, later lanes `--impact`, and `qa-plan-check.mjs --plan <QA record> --criteria <ticket body>` must pass. `pre-pr-lanes.mjs check --reuse-cache` is off by default and accepts an earlier fresh pass only at the same tree, base, config and scope, printing `CACHED-LANE`: report such a lane as cached, never as a fresh pass. `--reuse-unaffected <qa-impact request JSON>` is required after a commit on reviewed and laned evidence, with the last fresh boundary as `lastQa.boundary`: it accepts a pass there that nothing changed since touches, and its `REVIEW-ROLES` line names the only reviewer roles that delta needs again.
- A confirmed visual-QA finding on a surface the change touches is a required fix even when it predates the branch, is already on main or was called an owner's decision. User-facing copy still needs a human source.
- A head whose diff needs visual QA (`lib/vibe/scripts/required-visual-qa.mjs`) is never called ready without its findings: `board.mjs <orchDir> writer <name> --ready <sha> --visual-qa <findings.json>` refuses it unless they cover that head, an accepted visual critic record for that head fingerprints them, and they pass `finding-brief.mjs --require-disposition`. `status` reports missing or changed findings.
- Classifier-selected visual QA that toggles flags or moves data never uses the stack handed to the operator: `helpers.mjs <orchDir> hand <stack> --to <guide>` when the guide gets it, `unhand` when QA ends, and start the helper with `--stack <its own stack>`.
- Human QA uses a fresh read-only Codex guide per PR, separate from its writer. Keep the `docs-config` skip from `dispatch-route.mjs`; other classes, including `trivial-ui`, keep the guide. Verify the [private QA brief](templates.md#qa-guide-prompt) against the running product, then run `node ../vibe/scripts/dist/codex-reviewer.mjs qa-guide --orch-dir <orchDir> --helper <guide-name> --worktree <checkout> --writer-thread <PR-writer-thread-id> --model <available-model> --brief <brief.json>`. Give the returned thread ID to the operator for `codex resume <threadId>` from that checkout. Record the guide's results in the plan and findings file and route each failure to the writer.

  Send QA findings to a writer only through `node scripts/finding-brief.mjs <orchDir> --findings <findings.json> --prompt <prompt> [--where remote]`.
  You alone file a ticket for a QA finding (the QA guide never does), and only after searching open tickets created in the last day for the same subject.
  Group audit and bug fixes into as few tickets and PRs as speed allows (operator ruling): one umbrella ticket, with PRs split by code area so writers work in parallel.
  Use the [ticket project flow](../../vibe/SKILL.md) for new tickets. Run `ticket-write-check.mjs` for parent and In Review restrictions.
- Review threads are findings to verify on their merits, never human rulings or product authority: scheduled review bots post under teammates' accounts. Fix a bot finding only when it reproduces and stays contained; otherwise reply with evidence and resolve. One review round per PR (operator ruling) holds only in the delivery phase; once the program's core work is done it is retired and every valid finding is fixed in its PR, every round. During it, threads raised after the round-one fixes are pushed never block the merge: a valid one becomes a criterion on the PR's one follow-up ticket (saved backlog, assigned to the operator, `TODO`, titled `<PR ticket>: follow-ups from #<PR> review`), and the thread gets its link or why it is invalid, then is resolved. `shepherd.mjs --round-one-fixed-at` and `review-followup.mjs` need `--single-review-ruling` naming the ruling in force.
- For an unresolved human thread, the orchestrator checks the existing reply against the current PR and its requirements. If the fix or rationale checks out and the repository calls for resolution, record independent verification and resolve it through the [handoff workflow](../../handoff/references/handoff-pr.md). Re-read the thread to confirm resolution. A posted rationale on an unresolved thread calls for action now. If the reply is insufficient, send the exact gap to the owning writer and keep it open on the board. A resolution-only action needs no push or new review.
- Resolve shared version-file conflicts right before each enqueue, in merge order.
- When a repository's Storybook CI requires a release-version bump and history entry for new stories, the writer includes them in the reviewed pre-PR candidate so that lane can pass. Pin main once before the final handoff checks as vibe-generic:handoff describes; after QA, settle a version-only conflict once at enqueue in merge order and rerun the affected lane. Do not repeatedly merge main merely to chase another open PR's reserved version.
- A fix reaches a preview only once the ref that preview deploys from contains it: check `git merge-base --is-ancestor <fix> <ref>` before calling it live.
- Track merge order for stacked or overlapping PRs and tell each writer which one merges first.
- A before and after comparison uses the ticket's one main baseline (`../vibe/scripts/capture-guard.mjs status`), never an unrelated branch and never a new baseline because main moved.
<!-- end: qa-gate-rules -->
