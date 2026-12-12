# fleetops assignment for <program>. Read by the fleetops skill scripts (monitor, inbox, health, ci_verdict, fleet_job).
# One "- KEY: value" per line; multi-part values are separated by " | ". Use absolute paths (no ~) except LOCKS, which the remote shell expands.
- PROGRAM_DIR: <absolute program directory>
- PROGRAM_REPO: <absolute path of the program's main checkout; scopes the NEW_CLAUDE launch check>
- TRANSCRIPT_DIR: <absolute Claude project directory holding writer transcripts (*.jsonl)>
# LOCAL: name | heavy-barred (yes/no)
- LOCAL: <name> | <yes|no>
# MACHINE: name | ssh host | e2e-process regex
- MACHINE: <name> | <ssh host> | <e2e regex>
# LOCKS: machine | lock directory on that machine | heavy slot count
- LOCKS: <name> | ~/.local/state/fleet-orchestrator/locks | <n>
# WRITER: name | runtime (claude-agent | claude-print | codex) | worktree | branch | note
- WRITER: <name> | claude-agent | <worktree> | <branch> | <ticket>
# BACKEND: name | provides (comma list) | type (local|machine|cloud|ci)
- BACKEND: <name> | <capabilities> | <type>
# EXCEPTION: backend | requirement | reason | observed_at | expires_at   (YYYY-MM-DD HH:MM; expired means unknown, re-probe)
- EXCEPTION: <backend> | <requirement> | <reason> | <YYYY-MM-DD HH:MM> | <YYYY-MM-DD HH:MM>
# Optional: TIMING_OWNER_REGEX (slot owners that are timing runs), IDLE_MINUTES (default 10), CI_REPO (owner/repo; default: PROGRAM_REPO origin),
# CLAUDE_CUTOFF: YYYY-MM-DD HH:MM | team name | lead session id   (flags new Claude teammates, subagents, claude --print after it)
# JOB_TEMPLATES: <absolute path of a JSON file>   (optional; default the skill's templates/job-templates.json, writer kind -> expected jobs)
# LOCAL_SINGLE_NODE_TEST_OK: yes   (optional, default no: on a heavy-barred LOCAL, one node --test file at --test-concurrency=2 is not LOCAL_HEAVY)
