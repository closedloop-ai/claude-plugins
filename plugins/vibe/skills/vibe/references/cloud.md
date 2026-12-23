# How cloud runs work

Marks: **vibe** (vibe's own choice, with its constant), **provider** (documented), **measured** (real runs), **unknown**.

| | Claude cloud | Codex cloud |
|---|---|---|
| Runs at once | vibe: no limit. Provider's limit: unknown. Seven ran together (measured). | vibe: no limit. Provider's limit: unknown. |
| Starts | 30 an hour per routine (`ROUTINE_RUNS_PER_HOUR`), 100 per account (provider). | unknown |
| Usage | Counts toward the plan (provider). | Shared with local Codex work (provider). |
| One command | Moves to the background after 10 minutes, ends at about 30 (measured). | unknown |
| Good for | Tests, package lanes, web and displayless Desktop e2e. | Code changes that need no running app. |

## Time limits (vibe)

- A whole run: 100 minutes (`MAX_WALL_MS`).
- A workflow lane: twice its CI job's time (`CLOUD_SLOWDOWN`), at most 25 minutes (`CLOUD_LANE_MAX_MINUTES`).
- Any other lane: 60 minutes (`HOST_TIMEOUT`); a group of short lanes: 25 minutes (`HOST_BATCH_MS`).

## Long jobs

Send a job in one piece when it fits those limits; otherwise split it into lanes or runs.
vibe splits a pre-PR batch itself: 12 test files a run (`FILES_PER_SHARD`), 2 runs at a time (`SHARDS_AT_ONCE`).
Keep timing benchmarks and open-ended database measurements off the cloud.

## When a limit is hit

Keep the other runs going. vibe reports the refusal and retries until the request's time ends; then repeat the same request once a run finishes or the hour passes.
vibe reuses a free routine before creating one. Only `CLOUD_CLAUDE_ROUTINE_POOL_SIZE` (fleet home configuration) or `VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE` (environment, wins) caps them.

## Gotchas

- A run sees only pushed commits, on Linux, without local environment files.
- Protected lanes need a `cloud-capabilities` proof under 8 hours old (`PROOF_MAX_MS`) from the same account, environment and tooling commit. After a plugin update, run `validate` from the pushed tooling checkout with `lanes: [{"name":"cloud-capabilities"}]` and set `runtimeTool` to the commit and ref it records.
- After an interrupted wait, resend the same `validate` request; it rejoins the run.
- Codex cloud `validate` returns no usable per-file results yet; test in Claude cloud.

Sources, read December 2026: [Claude routines](https://code.claude.com/docs/en/routines), [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [Codex cloud](https://learn.chatgpt.com/docs/cloud).
