# Orchestration state

<!-- provider-rule -->
Lines that start `> Provider` stand for an optional provider's text. With no provider bound, follow the generic text.
<!-- end provider-rule -->

## Layout

One fleet home per machine holds everything (default `~/fleet-orchestrator`; `FLEET_HOME` overrides it); `scripts/fleet-home.mjs` documents it. Each orchestrator chat is bound to its own program: `fleet-home.mjs start` and `resume` record the binding for the chat that runs them (one file per chat under `~/.vibe-hook-scope/fleet-binding/`), and every vibe hook and script in that chat resolves that program, in its home, with no environment variable. Two orchestrator chats can run two programs in one home at once and share its reusable files. A script given the home path works in the calling chat's program, or in `current` when the chat has none; once a program other than `current` is bound to a chat, it refuses a caller with no program of its own (`AMBIGUOUS-HOME`). Give workers the program dir.

```
<fleetHome>/
  config.env  standing-rulings.md  lessons.md               reused by every program
  context-guard.json                                         compaction limits
  current                                                    the program of a chat or command with none bound
  programs/<slug>/
    sessions.txt  prs.txt  board.md  watcher and monitor files (codex-fleet-monitor)
    usage-readings.json         bounded latest, last-good and recent Codex and Claude reads
    sessions/<name>.json        written by fleet.sh; a remote session leaves <name>.remote.json
    prompts/<name>-<nn>-<slug>.md   every prompt sent to any worker, written before sending
    requests/  findings/  evidence/
    resume-log.md  rulings.md  attention.md  review.md  handover.md (this chat's handoff)
    program.json   the program's shape (no-writer, one-writer or fleet)
    plugin-version.json   the plugin version check, the operator's answer and any update
```

`fleet-home.mjs start <slug> --shape <shape>` creates a program and binds this chat to it; it reads nothing of an earlier one, and it is refused while this chat's own program is open (`close` it first). It becomes `current` only when the home has none, so another chat's program stays put. `close` unbinds the chat. A remote machine keeps its sessions under `REMOTE_FLEET_HOME` the same way, and `fleet.sh` copies each prompt there when it sends it. `fleet-home.mjs migrate` moves a flat work dir in; it refuses, in the dry run and the real run, any path collision (two sources for one target, a target that already exists), merges `lessons.md` and `standing-rulings.md` into an existing home, and undoes every step if it fails partway.

## A new chat

1. `fleet-home.mjs resume` (or `resume <slug>` for a named program): read each `READ` file in order and note its `SHAPE`. It binds this chat to the program it prints after `ACTIVE`. On `NO-ACTIVE-PROGRAM`, `start` a fresh one. On `UNBOUND`, the home's current program is bound to another chat, named with when it bound: if that chat has finished (this chat replaces it), `resume <slug> --takeover`; otherwise `start` your own. `HELD` refuses a program another chat holds and names that chat and when it bound; add `--takeover` only when that chat has finished (`TAKEOVER` names it; that chat's scripts given the home path are then refused with `TAKEN-OVER`).
2. Run the plugin version check its `PLUGIN-VERSION` line names (SKILL.md, Setup) before anything else.
   Then show the setup check block (SKILL.md, Setup) once.
3. `HANDOFF-INCOMPLETE` or `WATCHER-LIVE <pid>`: the previous chat has not finished `fleet-home.mjs handoff`; `handoff --check` lists what is left. Arm your watcher after its watcher stops.
4. Relaunch each `RELAUNCH <writer> <prompt>` Claude worker from that saved prompt; resume Codex writers through `fleet.sh`.
5. Run `fleet-home.mjs check` and fix every line before acting.
<!-- generic: units-resume -->
6. Keep the writers the board lists (`board.md`) and the open work they own.
<!-- end generic: units-resume -->
> Provider `tickets` (block `units-resume` of `fleet/state.md`)
7. Before any writer start, record each ticket's placement with `board.mjs placement` (SKILL.md, Cloud workers); the check is vibe's `lib/fleet-orchestrator/scripts/cloud-placement.mjs`.

## Ending a chat

Before a chat ends, run `fleet-home.mjs handoff --successor <SendMessage name> --mesh <id> [--peer <name>]... [--cron <id>]... --notes <promises and first steps>`. Send the successor's address to each recipient it prints and record it with `--told <name> --via sendmessage|mesh`; delete each cron and record `--cron-deleted <id>`; then `--stop-watcher`, and `--check` until `HANDOFF-COMPLETE`.

## Resume log

`resume-log.md`, newest entry last, one entry per event worth keeping:

```
## 2026-10-20 14:05
- Ruling (operator): <decision, quoted or cited>
- Merge order: #101 then #102 (102 stacks on 101)
- Owners: w1 (codex, laptop-b) writes #101; review-101 (claude) reviewing head <sha>
- Restarted: watcher re-armed; review-102 relaunched from prompts/review-102-01-initial.md
- Pending: #102 QA checkpoint 3 with the operator; flag key approval for <key>
```

## Rulings

`standing-rulings.md` holds operator rulings for every program (models and test lanes); the program's `rulings.md` holds the rest, separate from the resume log. Each entry is `- Ruling YYYY-MM-DD (operator message|AskUserQuestion|ticket: <source>): <decision>`. Add `capture-guard override: baseline` or `capture-guard override: budget` to a ruling only when the operator's words ask for that override, with the kind they ask for. A ruling with the marker is written as `- Ruling YYYY-MM-DD (<source>): "<the operator's exact words>" <TICKET> capture-guard override: <kind>`, with the operator's words as its only double-quoted text. `fleet.sh` mirrors both to every worker host; point every worker and QA-prep prompt at them. Per-ticket rulings still go through handoff's `rulings-check.mjs`. A sequencing ruling is written only by that checker's `--record-sequencing` operation after it verifies the live blocker-to-blocked `BLOCKS` receipt; unresolved references and missing links refuse the write, and the status sweep flags later drift. Orchestrator-authored directions remain `(orchestrator)` operational notes, not entries in this file; one a proof acceptance cites (`proof-receipts.mjs accept` or `quoted`) goes in the program's `orchestrator-decisions.md` beside it as `- Ruling YYYY-MM-DD (orchestrator message): <decision> <TICKET>`.

To record a ruling from the operator question chat, register it with `session-questions.mjs ask` and its native session file via `--transcript`. Ask the operator to start their reply with `Question: <question key>` and put their answer on the next line. After the operator replies in that chat, run `session-questions.mjs record-ruling --key <question key> --ticket <ticket> --answer <verbatim answer>`. The command appends to the bound program's `rulings.md` only when the reply is present after the question. `Authorize writer: <ticket>` records permission to launch a plain writer. `Authorize path: <ticket> <criterion ID> <repository-relative file>` records permission for one file and requires the current ticket criterion to cite that exact file.

Keep the dated source and decision unchanged. Add the fields on the immediately following line, for example `<!-- scope: global; retire: manual -->`. List multiple ticket or PRD keys separated by commas. Use the canonical keys. A decision about a plan takes the scope of its confirmed owning issue or PRD.

- Use `global` for how we work, including testing, reviews, machine placement, production data and questions. A rule in the program file applies within that program. A rule in the standing file applies across programs.
- Use ticket or PRD scope when a ruling names the work and only shapes its deliverable. When unsure, default to global. Legacy entries and entries with invalid fields remain visible as global and manual until someone confirms their scope.
- Use `manual` for durable rules and policies whose end cannot be inferred from issue status. Use `all-scopes-terminal` for issue-only scope when the decision ends as soon as every named issue is DONE or CANCELED. Use an ISO timestamp with an offset for a known time window.

Run `node <plugin-root>/lib/fleet-orchestrator/scripts/rulings-scope.mjs --orch-dir <program>` for applicable globals. Add `--ticket <key> --evidence <json>` to include exact-ticket and inherited PRD rulings and see related sibling decisions. Apply the globals and exact or inherited decisions. Related sibling decisions provide context. Before the lookup, collect the provider's current document lineage and fresh live issue statuses. Missing or stale live status keeps a ruling visible, and reopening an issue restores the ruling on the next lookup. Use `--history` to also read the retired text. Receipts record the source, match reason, status observations and retirement decision. This lookup is advisory.

Set the desk with `fleet-home.mjs start … --questions-desk <address>` or `fleet-home.mjs questions-desk <address>`. Start and resume print it. Send operator questions verbatim that turn. Stop names the unsent question and desk.

Use `board.mjs <program> unit <name> --closed <owner/repo#number>` or `retire <writer> --pr <owner/repo#number>` to reconcile live DONE tickets named by a merged PR when old board records are missing.

For a ruling that directs skill use, put `<!-- vibe-skill-ids: ["plugin:skill"] -->` on the next line with only approved IDs. Compaction uses those IDs. `node lib/fleet-orchestrator/scripts/ruling-skill-ids.mjs <rulings.md>` prints a migrated copy of a legacy rulings file with its wording preserved.

## Lessons ledger

`lessons.md`, one line per finding routed to a writer, added when you route it:

```
2026-10-20 | repeat | #102 | duplicated date formatter instead of the shared one | w2 | reuse the shared helper | gate: proposed lint rule
```

Fields: date, `new` or `repeat`, PR, the finding, owner, the fix, and for a repeat the gate that will stop it next time.
