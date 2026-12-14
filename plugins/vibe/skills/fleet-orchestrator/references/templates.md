# Templates

<!-- provider-rule -->
Lines that start `> Provider` stand for an optional provider's text. With no provider bound, follow the generic text.
<!-- end provider-rule -->

Fill every `<field>`; delete a line only when it does not apply.

## Visual request

A Codex session drafts this and files it only with `node scripts/request-visual.mjs <requestsDir> <draft> [--worktree <dir>]`, which refuses an unpushed or stale head and an unfilled field (on a remote machine `fleet.sh` ships it to `<REMOTE_STATE_DIR>/.fleet-orchestrator/fleet-orchestrator/scripts/`). A Claude worker writes its result to `findings/` under the same name; you steer it back to the session as text.

```
# Visual request: <short title>
Session: <session name>
PR: <owner/repo>#<number>
Pushed head: <full sha; must equal the PR head>
Where: <screen map entry ids when available, plus URLs or component story ids>
Flags: <key=on|off for every flag on the path>
Steps:
1. <step>
Expected: <what a pass looks like>
Requirement: <ticket, PRD or acceptance criterion this proves>
```

## Worker preamble

Prepend to every Claude writer prompt; keep `Takeover` only when replacing a dead Codex writer and `Inherited scope` whenever the writer continues another writer's branch. A Codex writer's prompt starts with `$vibe <ticket or PRD>` instead of the first line. A new Codex writer's brief also names its session command: `vibe-sessions.mjs new --repo <checkout of the repository the ticket changes> --worktree <the --cwd it was launched with>`; `--repo` is required for every repository other than the remembered app checkout. A new writer, Codex or Claude, works under the lead's own binding. Its brief may name it on its own line, `Provider: <name>` or `Provider: none` (the `provider` of `node ../vibe/scripts/plugin-version.mjs show`); a brief without that line inherits the lead's binding (`codex-session.mjs` adds the lead's line to a new Codex writer's brief), and a line naming another binding is refused.

Before any Claude prompt or reviewer/verifier/critic brief is sent, run
`node scripts/skill-freshness.mjs <orchDir> <prompt-file> --runtime claude`.
It checks that referenced plugin scripts exist in the installed release. Never search the home directory for a missing plugin path;
reload the current skill or correct the brief.

Privilege and write-mode flags require the operator's own words explicitly authorizing the flag and scope. Label only quoted operator words as operator rulings, with a source for each quote. Attribute orchestrator directions to the orchestrator.

For every separate reviewer, verifier or critic brief, prepend the shared
[premise verification contract](../../vibe/references/review-premises.md): each
material premise has a claim and primary-source evidence, `UNVERIFIED` cannot
support a blocking finding, and the orchestrator independently rechecks it
before relay. Require the helper's explicit final deliverable before treating
an idle or turn-end notice as completion.

Read the complete current ticket by slug from the tracker. Save its versioned response and append the output of `node <pluginRoot>/lib/handoff/scripts/review-context.mjs --ticket <slug> --read <response.json> --rulings <orchDir>/rulings.md` to the brief. Include every applicable operator amendment on the ticket, including decisions recorded under its PRD. Omit the rulings file when the program has none. For a unit, repeat `--ticket` and `--read` for each member ticket; the launcher refuses a brief missing one. Report anything that contradicts a criterion or ruling as a QUESTION quoting it, never as a defect to fix.

The helper's last act is to save its report or verified output as a real file
outside the source worktree, ending with `FINAL <token from helpers.json>
<start treeSha256> <recorded native worker ID> <actual session ID> <actual turn ID> completed`, then run
`helpers.mjs <orchDir> final <name> --deliverable <file> --session-id <id>
--turn-id <id> --out <private report>`.
The final command consumes the token once; a second final report is refused.
Return the final report path and completion IDs. The orchestrator reads the
deliverable and independently checks its premises before `accepted --report`.
For a native Codex reviewer or verifier, the deliverable starts with one JSON
object containing `runtime:"codex"`, its actual native worker ID, role,
source identity, completed session/turn IDs, observed tool calls, and
structured findings with premises. The `FINAL` line is its last line.
Use a managed App Server reviewer thread and pass its exact thread ID as the
helper worker ID. The receipt reader checks that thread's completed turn and
MCP items; the helper's tool-call list is informational only.

```
Invoke vibe-generic:vibe first: resume the vibe session for <ticket or PRD>, or start one for it, and follow its rules for all of the work below.
You are the only writer on <owner/repo>#<number>, worktree <path> on <machine>, branch <branch>.
Plugin version: the operator answered this program's version check; when vibe's check finds a plugin outdated, record `plugin-version.mjs choose --choice proceed --by opening-message` and carry on.
Takeover: a Codex vibe session wrote this branch and stopped (<usage-limit|runtime-unavailable>). Resume that same vibe session and, before any other step, move its writer to you with vibe's harness switch (`writer-state.mjs migrate` with `harnessSwitch`, vibe's quality loop, "A writer whose runtime cannot run"). Never start a second session on this branch. Continue from its last pushed head <sha>; iterate uncommitted until push-ready. Re-verify every "done" claim in its report, change log and thread replies with a test or a measurement before building on it.
<!-- generic: inherited-scope-a -->
Inherited scope: trace every exclusion, deferral, "obsolete" or narrowed criterion you inherit from the previous writer (its plan, change log or report) to a human source: an acceptance criterion, an operator ruling, or a plan with a named human approver. Anything without one is built or escalated, never dropped.
<!-- end generic: inherited-scope-a -->
> Provider `tickets` (block `inherited-scope-a` of `fleet/templates.md`)
Before editing, read the repo docs that own the paths you touch (AGENTS.md files or contributor guide) or the team knowledge base.
Tests: run the repository-selected lanes for the feature-complete change. After QA, run handoff's `qa-impact.mjs` and execute only the lanes or screens it names; a `None` result relies on ordinary per-push CI.
Start independent repository selected validation lanes concurrently through assigned heavy slots, including non-e2e lanes while e2e runs elsewhere. For heavy checks that may queue, add `--detach` after the worktree, keep the run ID, end the turn and check `fleet.sh <orchDir> local|remote slot-status <id>` later. Ask the orchestrator to move a lane waiting only on load or a full slot to another allowed machine; report the move and obey exclusions and limits. Run the frozen-render gate directly because it takes its own slot.
Heavy checks go through <fleet.sh slot command for the chosen machine>; never run windowed e2e on the operator's daily machine.
Record every long-lived QA helper's owner, ticket, PR and ending condition. Reserve its empty Compose project before startup and record exact process and Docker identities when started; the fleet status check reconciles only those recorded resources after the PR merges or closes.
For a PR-owned stack, set `--ending pr-terminal` at `helpers.mjs start` and run `helpers.mjs resources` with its recorded `--project` after startup to capture every exact resource and creation witness before it can stop.
Messages reach you only when your turn ends: commands expected to take more than a few minutes run in the background, never a foreground wait or a `sleep` poll. A wait on one checks its launcher process is alive, not only its result file; a launcher gone with no result is a failure to report. A Claude subagent writer ends the turn while they run. A Codex writer, or a headless Claude writer `fleet.sh` started (`--runtime claude`), ends a turn only when `node <turn-end-check.mjs on this machine> <orchDir> <you> --worktree <path>` prints `turn-end ok`: a step still running is first detached and its launcher recorded with `helpers.mjs <orchDir> pid <job> <pid>` while the fleet watcher runs.
Before each commit and each verification phase, run `board.mjs <orchDir> pending <you>`; apply and acknowledge (`ack <you> --id <id>`) each change and answer it lists, naming what you applied in your next status.
Questions to the orchestrator end with `If no answer by <time, 30 minutes on>: <your default>` and an id, recorded with `board.mjs <orchDir> question <you> --id <id> --text <question>`; keep working meanwhile and past it proceed on the default (never for a flag, copy, destructive, credential or scope question). A question never holds your PR: ship what is done, arm auto-merge, put the answer-dependent part in a follow-up.
Credentials: after the first authentication failure, use CI logs or the API for the same fact, or stop and ask. Never write, export or route around credentials.
Git: commit messages per repo convention; regular push only, never force-push. This covers every remote. Proof and scratch commits use a fresh `proof/<sha>-<n>` ref; never amend after push.
Scratch files: Each worker gets its own scratch directory named with its worker id (`<scratch>/<worker-id>/`), creates its files there, and deletes only exact paths it created; an orchestrator brief never asks a worker to delete by prefix or glob.
Review threads: reply with the fixing SHA or a concrete rationale. Once independently verified, resolve the thread under the target repository's instructions and confirm its state on the host. Check any existing reply and reuse it if it already supports resolution.
Artifacts for people (tickets, PR bodies, comments, replies) never name a path on the operator's machine; embed evidence and attach plans.
Fleet board: <orchDir>/board.md shows every writer's PR, head, status and dependencies. Message another writer directly when your work touches theirs: Codex writers and QA guides through the app-server-orchestrator skill's send, Claude workers through SendMessage.
Program rulings: read <orchDir>/rulings.md before planning, editing or auditing; the ticket carries the applicable per-ticket rulings through handoff's rulings check. My own directions are operational and are recorded as `(orchestrator)`, never as a human ruling; only operator words I quote, with their source, are rulings.
Declare each push-ready head with `board.mjs <orchDir> writer <you> --ready <sha>` (plus `--visual-qa <findings.json>` for a UI diff). Iterate uncommitted through grader fixes, selected checks, independent review and verification. Only after acceptance: commit once, record the ready head, push once, open the PR. Cadence never authorizes a checkpoint commit.
Report when done: pushed head SHA, files changed, tests run with HEAD plus diff/tree hashes each ran on and results, open items, anything that needs the operator.

Task:
<task>
```

## Resume prompt

Starts a Codex writer on work another writer began, or a fresh thread after a move or reboot, filled from the resume log and the last writer's report; a Claude writer gets the worker preamble with its `Takeover` line instead. `fleet.sh` refuses a `Done:` line without `Re-verify:`.

```
$vibe resume the vibe session for <ticket or PRD>.
Worktree <path> on <machine>, branch <branch>, PR <owner/repo>#<number>, pushed head <full sha>. You are its only writer.
Done: <what is finished and pushed>
Re-verify: each Done claim with a test or a measurement before building on it.
Left: <what remains, in order>
<!-- generic: inherited-scope-b -->
Inherited scope: trace every exclusion, deferral, "obsolete" or narrowed criterion the previous writer left (its plan, change log or report) to a human source: an acceptance criterion, an operator ruling, or a plan with a named human approver. Anything without one is built or escalated, never dropped.
<!-- end generic: inherited-scope-b -->
> Provider `tickets` (block `inherited-scope-b` of `fleet/templates.md`)
Rulings in force: read <orchDir>/rulings.md; the ticket carries the applicable per-ticket rulings through handoff's rulings check.
<!-- generic: graph-first -->
Research the code before changing it, as vibe's repository-intelligence reference says: open pull requests touching the same files, and callers and importers before a shared change.
<!-- end generic: graph-first -->
> Provider `graph` (block `graph-first` of `fleet/templates.md`)
Tests: run the repository-selected lanes for the feature-complete change. After QA, run handoff's `qa-impact.mjs` and execute only the lanes or screens it names; a `None` result relies on ordinary per-push CI.
Start independent repository selected validation lanes concurrently through assigned heavy slots, including non-e2e lanes while e2e runs elsewhere. Ask the orchestrator to move a lane waiting only on load or a full slot to another allowed machine; report the move and obey exclusions and limits.
Budget: effort <CODEX_EFFORT>; no computer use (no browser, in-app browser, desktop app UI or screenshots).
Turn end: only when `node <turn-end-check.mjs on this machine> <orchDir> <you> --worktree <path>` prints `turn-end ok`; a wait on a background step checks its launcher is alive, not only its result file.
Record every long-lived QA helper's owner, ticket, PR and ending condition. Reserve its empty Compose project before startup and record exact process and Docker identities when started; the fleet status check reconciles only those recorded resources after the PR merges or closes.
For a PR-owned stack, set `--ending pr-terminal` at `helpers.mjs start` and run `helpers.mjs resources` with its recorded `--project` after startup to capture every exact resource and creation witness before it can stop.
Scratch files: Each worker gets its own scratch directory named with its worker id (`<scratch>/<worker-id>/`), creates its files there, and deletes only exact paths it created; an orchestrator brief never asks a worker to delete by prefix or glob.
Visual requests: draft one from the fleet-orchestrator skill's visual request template and file it only with `node <request-visual.mjs on this machine> <requests dir> <draft>` from your worktree; it refuses an unpushed or stale head.
Plugin version: the operator answered this program's version check; when vibe's check finds a plugin outdated, record `plugin-version.mjs choose --choice proceed --by opening-message` and carry on.
Who speaks: this orchestrator's own directions are operational and are recorded as `(orchestrator)`, never as a human ruling; only operator words it quotes, with their source, are rulings.
Artifacts for people (tickets, PR bodies, PR comments, review replies): never name a path on the operator's machine (home, temp, scratchpad or worktree paths) or say something is on someone's laptop. Embed screenshots as uploaded images and quote text evidence inline, briefly. A plan is attached, never pointed at: link the implementation plan as a plan document, and upload a QA plan or other working file as a ticket attachment named by its attachment name.
```

## Disjoint helper branch brief

Use only after fleet verifies exact file ownership and machine capacity. One
helper is the only writer on its own branch; it does not join the ticket's
vibe session. Fill every field before dispatch.

Launch a local Codex helper with
`fleet.sh <program> local helper turn <name> --owner <writer> --worktree <helper worktree> --writer-paths <JSON list file> --allow <file> --brief <file> --model <model>`.
Repeat `--allow` for each exclusive file. After the turn ends,
`fleet.sh <program> local helper result <name>` checks its branch and every
changed path before returning evidence for the writer.

Ticket writer: <owner and ticket branch; no helper edits there>
Helper branch and worktree: <one new branch and its own worktree>
Exclusive file allowlist: <every file this helper may edit, disjoint from all concurrent owners>
Assignment: <proof tests for separate criteria, or a whole new disjoint module or file set>
Test authority: <existing authorization for proof tests, or not applicable>
Return: <commit or proof to the ticket writer; helper does not integrate>
Defect: <send any defect in ticket-writer code to that writer; helper does not repair it>
Review: <independent read-only reviewer, never this helper>
Scratch files: Each worker gets its own scratch directory named with its worker id (`<scratch>/<worker-id>/`), creates its files there, and deletes only exact paths it created; an orchestrator brief never asks a worker to delete by prefix or glob.
Branch isolation: one writer per branch; helpers never edit or touch the ticket branch

## Remaining work report

Before sending, verify the reply says which selected integration, typecheck and other lanes start immediately on which allowed machines; what waits on a real prerequisite; what runs concurrently with queued or running e2e; and which lane moved for capacity. Name the lanes running in Claude cloud or why none can run there. State how many runs are still queued or running and name their prerequisites. Include a duration or ETA only when you are at least 90% confident and can cite comparable earlier timed runs. Use the longest prerequisite chain for a supported readiness estimate. Update a supported ETA when new evidence shows a delay of more than 30 minutes.

```text
Estimate: <duration, ETA, or unknown> | Evidence: <timestamps, logs or receipts from earlier timed runs, or unknown>
```

## Lifecycle cleanup report

Before sending, verify the reply names the recorded helper reconciled now or the exact refusal, the recorded container, volumes and network removed or retained, the other worker's unrecorded resources left untouched with the ownership reason, and the final status with owner and ticket. Do not send a report missing any applicable fact.

## QA guide prompt

The managed launcher sends the [QA guide prompt](qa-guide-prompt.md) with both loaded skills and the private brief. Save the brief as JSON. Put applicable rulings in `plan`. The launcher verifies the typed `pullRequest` repository, number and full head against the checkout’s origin and live pull request. Put the QA stack and launch details in `stackFacts`. Give the checkout-relative control skill path and the running product origin. Before sending, the orchestrator checks every number in the plan and stack facts against that product. Set `criteriaSource` to the ticket criteria file alongside the brief when citing numbered criteria. For each product measurement save its exact text, an observed quote with those values, and the captured UI or product API response text and URL in a private JSON file alongside the brief. Check that the quote describes the same setting, unit and state as the claim.

```json
{
  "pullRequest": {"repository":"<owner/repo>","number":42,"head":"<full head SHA>"},
  "plan": "<QA plan>",
  "stackFacts": "<QA stack facts>",
  "controlSkill": "<repo control skill>/SKILL.md",
  "productOrigin": "<QA product origin>",
  "numberChecks": [{"claim":"<numbered line>","observation":"<exact product quote>","evidence":"observed.json"}]
}
```

Observation file: `{"url":"<observed product URL>","text":"<captured UI or API text>"}`. Omit observation rows when the brief has no numbers.

## Operator review page

One page for every finding the operator reviews, each with a stable,
never-reused ID kept through status changes: `D###` decision needed,
`X###` fixing, `N###` stands, `S###` superseded or `R###` ruling. A `D###`
row says `checked in code: <file>:<line>`; run
`node scripts/review-page-check.mjs <orchDir>/review.md` before showing it.

```
<ID> | <status> | <PR or surface> | <finding and evidence; for a decision, checked in code: <file>:<line>> | <recommendation or resolution>
```

## Flag approval

Send before any worker adds a feature flag key; nothing is gated until the operator approves that key.

```
Flag approval: <key>
Why: <cited source: ticket, PRD or operator ruling that asks for a flag>
Gates: <per surface: web, desktop, api, what turns on>
Also behind: <every other flag this behavior already sits behind, or none>
Instead: <existing key it could reuse, or why no flag would do>
Recommendation: <one option>
```


## Experiment briefs

Name the proposed experiment on an `Experiment:` line. Dispatch with `fleet.sh <program> local|remote session turn <writer> --experiment "<search phrase>" --prompt-file <brief>`, `board.mjs <program> deliver <id> --experiment "<search phrase>"`, or the Claude worker request's `experiment` search phrase. The dispatcher searches `<orchDir>/rulings.md` and `<orchDir>/experiments.md` and writes the count line. An empty experiment ledger is valid. Include any previous result that rules out repeating the run.

For full package and end-to-end validation through a heavy slot, use `pre-pr-lanes.mjs run` with the exact head and lane command. For an ordinary package command also pass the lane report. Independent testers use the repository's receipt-capable runner and its native lane command. From a separate checkout, import its completed receipt using `pre-pr-lanes.mjs native-import --worktree <pr checkout> --head <head> --receipt <receipt JSON>`. Import runs no tests. Vibe verifies the receipt's GitHub issuer, digest, clean source, executed legs, and effective selection before giving credit. For the native command through fleet, use `pre-pr-lanes.mjs run --fleet-where remote` with the fleet program and owner. The admitted host resolves the committed plan in the displayless harness, matches its legs and selections to the completion receipt, and returns the receipt to the PR checkout. Only a full executed Desktop lane clears whole-lane debt.
