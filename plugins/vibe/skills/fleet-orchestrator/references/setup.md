# Setup

<!-- provider-rule -->
Lines that start `> Provider` stand for an optional provider's text. With no provider bound, follow the generic text.
<!-- end provider-rule -->

## Prerequisites

<!-- generic: graph-everywhere -->
- `codex`, `node`, `jq` and `gh` (authenticated) on every machine that hosts sessions or checks, and this plugin installed for Codex and Claude on every machine that hosts writers, since every writer is a vibe session; `jq` also where codex-fleet-monitor runs. `fleet.sh ... session` reads the plugin version with `jq` on the orchestrating machine, and for a remote session runs `codex plugin list --json | jq` in the remote host's `REMOTE_SHELL`, so both must be on that shell's PATH; a missing `codex` there stops the command with exit 127 naming the host.
<!-- end generic: graph-everywhere -->
> Provider `graph` (block `graph-everywhere` of `fleet/setup.md`)
- For more than one machine: ssh key auth from the orchestrating machine to each other machine, so `ssh <host> true` runs with no password prompt. That is the one thing this skill cannot set up for you.

## config.env

`<fleetHome>/config.env` holds every machine-specific value; codex-fleet-monitor reads the same file and documents its own keys. Use absolute paths, since `~` expands to this machine's home.

```sh
WRITERS=<claude, codex or both>
CODEX_MACHINES=<local, remote or both: where Codex accounts have budget>
UX_PRECEDENT=<the established product the team follows for UX precedent>

# Codex model policy, with names from your Codex account
CODEX_MODEL=<model for each Codex writer thread>
CODEX_WORKER_MODEL=<code worker model ID>
CODEX_EXPLORER_MODEL=<explorer model ID>
CODEX_EFFORT=<the high effort level, not the maximum>

HEAVY_SLOTS=<concurrent heavy checks this machine can take>
LOCAL_HEAVY_BARRED=1                        # set only when the operator bars heavy work here; absent or any other value means not barred
MAX_LOAD_PER_CORE=1.5                       # heavy and medium slot load ceiling
MAX_DOCKER_VM_MEMORY_PERCENT=75              # percent of host RAM
MOVE_AT_PERCENT=<codex-usage band at which to move writers off a machine>
USAGE_STALE_SECONDS=1800                   # reader freshness limit; absent defaults to 30 minutes

# The target repo's own names for the program practices
GREEN_REF=<the ref post-merge CI advances when main is healthy>
GREEN_WATCH_AGENT=<the repo's agent that fixes a red post-merge batch, if it has one>
REPO_MEMORY_CMD=<the command that adds an entry to the team's repo memory>
REQUIRED_DUTIES="green-watch"               # board.mjs status prints MISSING-DUTY for each one without an owner

# One other machine; leave all of these out for a single machine
REMOTE_HOST=<ssh host or alias>
REMOTE_FLEET_HOME=<the fleet home on that machine>
REMOTE_SHELL="zsh -lic"                     # a login shell there that puts node, codex and gh on PATH
REMOTE_HEAVY_SLOTS=<concurrent heavy checks that machine can take>
REMOTE_MAX_LOAD_PER_CORE=1.5
REMOTE_MAX_DOCKER_VM_MEMORY_PERCENT=75       # defaults to the local threshold
```

Heavy and medium slots wait on macOS memory pressure, low free memory or excess Docker VM footprint. Refusals report resident memory. A standing ruling “Docker cleanup on remote: restart allowed.” (or “local”) identifies who can restart Docker. CPU overrides require operator-set `FLEET_FORCE_HERE=1` and `FLEET_FORCE_REASON`.

Fleet setup derives state directories per program. `fleet.sh` reads these settings when launching. Configure both worker IDs for programs with delegating leads. Unset IDs produce a brief advisory. Compare `MOVE_AT_PERCENT` with `codex-usage`.

`slot-lock.sh heavy` uses `HEAVY_SLOTS` from `$FLEET_HOME/config.env`, otherwise observed slots (minimum one).
Medium defaults to two slots per host. `--slots N` limits a direct call. View both tiers with
`slot-lock.sh --status` or `fleet.sh <orchDir> local|remote slot-status`.

Use `fleet.sh <orchDir> <local|remote> slot-queue` (or `slot-lock.sh --queue heavy` on the host)
to read tab-separated PID, program, label, age in seconds and optional critical-path reason.
`slot-waiters` reports idle capacity for the invoking program. To promote a queued run, use
`fleet.sh <orchDir> <local|remote> slot-prioritize <pid> <reason>` or
`slot-lock.sh --prioritize heavy <pid> <reason>` on the host. The reason is recorded on
the queue entry, on the acquired slot and in the admission output.

## First-run interview

Ask once, in one question set, only for keys `config.env` lacks; offer the default first.

Ask nothing when the operator runs vibe (the work is their vibe session or
ticket, not a fleet they run) or the program is `one-writer` or `no-writer`:
the defaults already fit one writer, so the answers would change nothing.
Write every default below and report
them in one plain line, such as "I set this up with the defaults: this
machine, Claude writers, no outside product for UX precedent." Always
offer the launcher in that line ("Want me to install fleet-claude, which
starts orchestrator chats with their compaction window?") and install it
only on a yes; never install it silently. Ask about
machines only when the operator already named another machine, never about
writers, models, effort, budget or the move threshold.

| Question | Default | Writes |
|---|---|---|
| Machines: this one only, or more (the ssh host of each)? | this one only | `REMOTE_HOST`, `REMOTE_FLEET_HOME`, `REMOTE_SHELL` |
| Writers: Claude only, Codex only, or both? | Claude only | `WRITERS` |
| Codex (when chosen): which machine's account has budget, at what usage band to move work, and which thread model and effort? | this machine; move at 80 | `CODEX_MACHINES`, `MOVE_AT_PERCENT`, `CODEX_MODEL`, `CODEX_EFFORT` |
| Which product does the team follow for UX precedent? | none; repo siblings only | `UX_PRECEDENT` |
| Install `fleet-claude` to start orchestrator chats, so each compacts at the window in `context-guard.json` without anyone setting `CLAUDE_CODE_AUTO_COMPACT_WINDOW`? | not installed until the operator says yes | on yes, runs `fleet-home.mjs launcher --install` (writes `~/.local/bin/fleet-claude`; `--bin <dir>` for another directory) |

Then set the slot counts from this machine's core count, write the file, and run steps 3 and 5 of the checklist below plus a check that this plugin is installed on each machine. Report each check as passed or failed.

## Checklist

1. Run `scripts/fleet-home.mjs start <slug> --shape no-writer|one-writer|fleet` ([layout](./state.md)) and write `<fleetHome>/config.env`.
2. Fill `prs.txt` as codex-fleet-monitor describes; `fleet.sh` lists each writer it starts in `sessions.txt` as `local|remote <name>`.
3. For each other machine: create its fleet home the same way, then check ssh and its login shell with `ssh <host> "<REMOTE_SHELL> 'command -v node codex jq gh'"`, which must print four paths. Install this plugin there in a persistent path. Run its `skills/fleet-orchestrator/scripts/launch-check.mjs gui-hooks` there: each `GUI-HOOK` line is a user-level hook needing the desktop session, which can stall tools over SSH. Fix it with an `ITERM_SESSION_ID` guard before the host takes work, then run a first-tool launch check.
4. Get a branch to another machine's clone without going through the code host: `git push <host>:<path to its clone> <branch>:<branch>`, then on that machine `git worktree add <worktree path> <branch>` and run the bootstrap the target repo's docs name. Push to a branch that is not checked out there.
<!-- generic: graph-check -->
5. On each machine, check each connection the bound provider names answers, from Claude Code and from Codex; with no provider there is nothing to check.
<!-- end generic: graph-check -->
> Provider `graph` (block `graph-check` of `fleet/setup.md`)
6. Check the transport with `fleet.sh <orchDir> local|remote session last <name>` on an existing session.
   For Claude cloud workers, set `CLOUD_CLAUDE_ENV=<env id>` in `config.env` then run `../vibe/scripts/cloud-worker.mjs pin` and `check --fleet-dir <orchDir>`.
   Claude cloud validation defaults to eight reusable routines per account and environment. That covers three
   writers launching two shards each and leaves two slots for individual runs. Claude caps starts at
   [30 per routine and 100 API starts per account per hour](https://code.claude.com/docs/en/routines#usage-and-limits).
   To change the pool size, set `CLOUD_CLAUDE_ROUTINE_POOL_SIZE` in the fleet home's `config.env` or set
   `VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE` in the launcher's environment. The environment wins and both accept
   positive integers. When the pool is full, the launcher reports the observed slot states while it waits within
   the request's launch window. The watcher reports `CLOUD-LOCK-HELD` on every pass from three minutes until the
   shared ledger lock is released.
   Check that vibe-core, which runs vibe's hooks, is installed beside vibe.
7. On each Codex machine, have the person trust vibe-core's hooks by the steps
   the setup check's hook line names before relying on fleet's PreToolUse guards.
   Plugin installation alone does not activate trusted hooks. Until a hook
   has recorded the conversation, `plugin-version.mjs loaded` reports
   `enforced: false` and the loaded-skill gate is not applied there. The current
   official hooks documentation does not verify `request_user_input`
   PreToolUse coverage; do not claim that question gate is enforced there.

## Desktop app sidebars

In the Codex app every Codex thread the fleet starts is an ordinary chat, so `fleet.sh ... session turn` names each new thread `<writer> · <ticket>` (the writer alone without `--ticket`) and moves it into one "Fleet workers" sidebar section, and `session end` archives it once the writer is merged or stopped. Each worker thread also starts with `threadSource: "chatgpt_hidden"`, the app's marker for threads it keeps out of the sidebar. Today it does not keep workers out of the app, because `thread/list` does not return it (after an app restart a marked worker is listed); workers drop out once a server returns it. The orchestrator's own thread never gets it, and the Codex CLI (`codex resume`, its picker) and `thread/list` ignore it. Most of the rest of the clutter is Claude Code sessions, which the Codex app pulls in through Import from Claude and, when Keep imports in sync is on, every 12 hours: each Claude worker and teammate session becomes a chat. Workers carry readable names, and the usage probe and the precedent look save no session. To keep them out of the sidebar, leave recent chats out of a Claude import and turn Keep imports in sync off. The fleet never changes the app's settings. The Claude desktop app lists only the sessions started in it.
