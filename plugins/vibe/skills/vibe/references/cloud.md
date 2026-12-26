# How cloud runs work

Labels distinguish defaults, documentation, measurements and unknowns.

| | Claude cloud | Codex cloud |
|---|---|---|
| Runs at once | vibe: no limit. Provider limit unknown. Seven ran together. | vibe: no limit. Provider limit unknown. |
| Starts | 30 an hour per routine (`ROUTINE_RUNS_PER_HOUR`), 100 per account (provider). | unknown |
| Usage | Counts toward the plan (provider). | Shared with local Codex work (provider). |
| One command | Moves to the background after 10 minutes, ends at about 30 (measured). | unknown |
| Good for | Tests, package lanes, web and displayless Desktop e2e. | Direct tests and code changes. |

## Approval to launch

- Claude Code asks for approval to create, change or run a cloud task (provider, from Claude Code 2.1.317). vibe's headless call cannot answer, so the permission mode in the person's user settings decides; project or managed settings can outrank it (provider). Mode `auto` launches from vibe 1.1.239 (measured).
- If refused, show the person the exact text and stop. Only the person changes the mode, rules or settings.

## Cloud coding

`files` and `baseBranch` are request fields; a fleet brief's `Cloud request:` line takes them too.

- **Branch prefix**: `git config vibe.cloudBranchPrefix claude/ci-` (default `cloud/`).
- **Commits**: a job may push any number.
- **Side by side**: give each job its own worktree, branch and `files` (`board.mjs writer --files`). An overlap needs `--separate-reason`; undeclared files only warn.
- **Base**: `vibe-sessions.mjs new --base <branch>` starts from a branch on origin; `baseBranch` sets it for one request. The branch may move after dispatch.
- **Keep commits**: `import --keep-commits` adds them in order, or changes nothing. It refuses merge commits and skips local commit hooks. By default an import is one uncommitted change.
- **Author**: the cloud never receives the operator's name or email. Kept commits get the operator's, or `git config vibe.cloudAuthor "Name <email>"`.

## Time limits (vibe)

- A whole run: 100 minutes (`MAX_WALL_MS`).
- A workflow lane: twice its CI job's time (`CLOUD_SLOWDOWN`), at most 25 minutes (`CLOUD_LANE_MAX_MINUTES`).
- Any other lane, or a group of short lanes: 25 minutes (`HOST_BATCH_MS`).

## Repository scripts

Use a committed `node` script or `pnpm` script as one lane. Set `docker: true` for containers it starts, supply `expectedMinutes`, and keep secrets out of scripts and arguments. A checkpointed command has 25 minutes. The older runner allows 60. Use `databaseSetup` only to wrap selected integration tests in the repository's database setup and teardown.

## Long jobs

Split a job that exceeds those limits into lanes or runs. vibe splits a pre-PR batch itself: 12 test files a run (`FILES_PER_SHARD`), 2 runs at a time (`SHARDS_AT_ONCE`).
Keep timing benchmarks and open-ended database measurements off the cloud.

## When a limit is hit

vibe retries until the request's time ends; then repeat the same request once a run finishes or the hour passes.
vibe reuses free routines. Only `CLOUD_CLAUDE_ROUTINE_POOL_SIZE` (fleet home configuration) or `VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE` (environment, wins) caps them.

## Gotchas

- Runs see pushed commits on Linux without local environment files.
- Protected lanes need a `cloud-capabilities` proof under 8 hours old (`PROOF_MAX_MS`) from the same account, environment and tooling commit. After a plugin update, run `validate` from the pushed tooling checkout with `lanes: [{"name":"cloud-capabilities"}]` and set `runtimeTool` to the commit and ref it records.
- After an interrupted wait, resend the same `validate` request; it rejoins the run.
- `validate` prefers pinned Codex for direct tests. Explicit provider wins. Managed lanes use Claude. Codex retries short turns without start evidence. `--rerun` retries missing reports.

Sources, read December 2026: [Claude routines](https://code.claude.com/docs/en/routines), [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [tools](https://code.claude.com/docs/en/tools-reference), [permission modes](https://code.claude.com/docs/en/permission-modes), [Codex cloud](https://learn.chatgpt.com/docs/cloud).
