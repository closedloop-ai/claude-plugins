# fleet-orchestrator: Codex sessions

Moved out of `../SKILL.md`, which says when to read it; later edits to that text land here. Markdown links are relative to this file; other paths stay relative to the skill folder.

<!-- block: codex-sessions-rules -->
`scripts/fleet.sh` drives a session on this machine (`local`) or on `REMOTE_HOST` (`remote`, which copies the scripts and the prompt file there first) through the managed Codex App Server.

```sh
scripts/fleet.sh <orchDir> local|remote session turn  <name> --prompt-file <file> [--cwd <worktree>] [--ticket <slug>] [--model <m>] [--effort <e>] [--sandbox <mode>]
scripts/fleet.sh <orchDir> local|remote session steer <name> --prompt-file <file>
scripts/fleet.sh <orchDir> local|remote session last  <name> [--count <n>]
scripts/fleet.sh <orchDir> local|remote session end   <name> --reason stopped|merged
scripts/fleet.sh <orchDir> local|remote session interrupt <name> --incident <id> --reason <operator-authorized-reason>
scripts/fleet.sh <orchDir> local|remote session reload <name> [--retry]
```

- `turn` starts/resumes one thread bound to its original worktree. New sessions require `$vibe`, a model and effort (defaults: `CODEX_MODEL`, `CODEX_EFFORT`). A new remote writer then runs `scripts/launch-check.mjs codex` on its host; exit 3 with a `LAUNCH` line means its first tool call did not finish within 60 seconds, and the line names the GUI-session hooks. The writer is started: fix the hook there, then steer it. After any remote Claude or Codex tmux launch, run `fleet.sh <orchDir> remote launch-check <%pane-id>`. They join "Fleet workers" as `<name> · <ticket>` with `threadSource: "chatgpt_hidden"`; older servers still show them. A `MODEL(...)` watcher line requires the configured model.
- A new local `turn` reclaims only an unchanged `prepared` launch journal whose exact launcher is dead and whose saved session is absent. Live, unreadable and later-phase journals stay blocked.
- `steer` requires a running turn; `last` prints status and recent agent messages.
  Remote `last` reports the reason when the status read is unreachable and
  gives the remote read up to 25 seconds.
- `turn` and `fresh` attach the writer's session identity and configured remote host to briefs from the same operator's fleet program.
- On `SKILL-STALE <writer> <loaded> -> <installed>`, queue that writer's reload at its next milestone. Send `steer --prompt-file <file>` containing exactly `VIBE_SKILL_RELOAD v1` (one final newline allowed). No other instruction fits this envelope. Ordinary steers can continue while reload is pending, including during staggered updates across hosts. An idle writer's next `turn` completes the reload on the same thread, then returns the turn ID of the retained brief. If the reload needs recovery, the brief stays in writer state.
- `reload` can start on an idle writer even before a reload turn is bound. It fences the canonical worktree in existing machine slot locks through evidence completion. Jobs register before checking that fence; admitted jobs block reload. Heavy admission waits at most 60 seconds; E2E keeps its wait budget. Receipt scans resume; `--retry` preserves nonce/text. Retained work stays durable until confirmed delivery. Thread, worktree, branch, session record and board row survive.
- Start the next turn in the same owned worktree. Its record follows the checked-out branch and the ticket in the brief, keeping both histories.
- Use `interrupt` after the exact turn has the [operator authorization](incidents.md). It records the reason, sends `turn/interrupt` and confirms the turn stopped; unconfirmed stops remain visible failures. Resume with `turn`; never archive or replace the writer for reload.
- `end` records stopped/merged and archives only an idle thread; `turn` reopens it. Recovery skips ended sessions.
- On `PENDING-REMOTE`, run `fleet.sh <orchDir> remote session recover-marker <name>`; it uses the saved target and refuses a live local or remote launcher. After proving exact launcher death, it re-reads state, journal and claim before clearing a pre-dispatch attempt; newer launch evidence keeps pending. The shell execs the launcher in its claimed PID, and a missing claim is canceled exclusively. Same-name turns and recovery serialize.
- Claude supports `turn`, `steer`, `last`, `end`, `interrupt` and `fresh`. It queues briefs until the running turn ends. `end --reason stopped|merged` lets that turn finish. To stop it now, use `interrupt --incident <id> --reason <operator-authorized reason>`. An existing writer keeps its runtime when omitted. Use `fresh --runtime codex|claude --prompt-file <file>` to move an idle writer in place. Claude defaults come from `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_PERMISSION_MODE` and `CLAUDE_ALLOWED_TOOLS`.
- `turn --runtime claude` on a Codex writer's name is a takeover in place: same worktree, ticket and board row, the Codex record archived under the state dir's `archive/`, and the brief is the [takeover preamble](./templates.md#worker-preamble) (added when the prompt has no `Takeover:` line) plus the prompt plus the Codex writer's saved first brief. No scratch ref or new worktree. A headless Claude writer follows the Codex turn-end rule.
- Run high effort, never maximum; vibe chooses sub-agent models. No Codex computer use: use the code host CLI and `request-visual.mjs` ([template](./templates.md#visual-request)) for Claude visual checks.
<!-- end: codex-sessions-rules -->
