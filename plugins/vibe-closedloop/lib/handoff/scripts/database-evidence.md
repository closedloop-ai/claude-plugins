# Database change evidence

Run `node database-publication.mjs classify --worktree <path> --base <target-ref> --head <commit>`
from this directory to get the comparison commits. Store
`vibe-database-evidence.json` in the writer worktree's Git directory. Include
affected statements for every flagged file, including migrations, schema and
schedules.

| Object | Required fields |
| --- | --- |
| `workload` | Full `base` and `head`, named `databaseOwner`, and `statements`. |
| Statement | Stable `id`, changed Git-relative `file`, `benchmark` case and `callers`. Optional `sql` (one verbatim `file` line), `baseReachable: false`, `flagGated` or `flagOffOnly: true`. |
| Caller | `id`, `kind`, `owner` and `evidence`. For `hot` or `offline`, include `entryPoint`, `executionsPerMinute`, `rowsPerExecution`, `concurrency` and their basis. For deploy-time `migration`, cite the committed SQL file as `migration`, the deploy command as `runner`, and the artifact showing it applied the migration. |
| `cost` | Full `base` and `head`, production-scale synthetic `seed` snapshot identity, `seedScale: "production"`, seed qualification artifact as `seedEvidence`, `run` ID, benchmark artifact as `runEvidence`, actual feature `flag` key and `measurements`. |
| Measurement | The same `base`, `head`, `seed`, `run`, `flag`, statement ID as `statement`, `benchmark`, `version` of `base` or `head`, `flagState` of `off` or `on`, positive `elapsedMs`. Queries need PostgreSQL JSON `explain`. Production queries replace `elapsedMs` with `warmMs` and `uncachedMs`, each at least three run times, and need `BUFFERS` in `explain`. DDL needs `lockMode`, boolean `tableRewritten` and nonnegative `writeBlockedMs`. |

An offline `entryPoint` names committed source that reaches the statement and has no
live registration.

Collect the four version and flag combinations per statement.
Omit a cell only with the statement's reason, reported N/A:
`baseApplicability` for base cells when every caller is offline, the query
is new (one that edits, replaces or takes over from an older query, even behind a
flag, needs that query's timing), or
`baseReachable: false` and no caller reaches `file` there;
`flagApplicability` for head cells when every caller is offline, flag off
when `flagGated`, or flag on when `flagOffOnly`. Deploy-time migrations
use a verbatim `sql` line from the migration for statement classification.
`SET`, `RESET` and `SHOW` need timing. `ANALYZE` and `CREATE STATISTICS`
also need `lockMode`. For DDL, apply it on a disposable production-scale
seed and measure write blocking through lock release. Use a fresh clone
for write `EXPLAIN ANALYZE`. The optional `cost.applicability` is informational.

Run `database-publication.mjs check` before team review, then `review` with
`--receipt <path>` to verify the specialist reviewed that head and evidence.

## Slowdown limits

`SLOWDOWN_LIMITS` in `database-change-gate.mjs` sets the limits. The check
compares head and base medians per flag state, warm and uncached. Over 3%
slower blocks; 1% to 3% is reported. A difference inside the spread (the wider
max-minus-min range) is `unresolved`, never a pass, and still
blocks over 3%. A new query has no ratio. Batch executions too fast to time.

`check` exits nonzero, and no PR opens, while a query the diff adds or edits is
over 3% or untimed (`refusals`). Anchor each such query's `sql` on one of its lines.

A blocked statement prints the approval reply to request in the owning session or
fleet lead chat. Record the reply verbatim in the ticket and with
`vibe-sessions.mjs gate-override --worktree <wt> --ticket <ticket> --check "<database cost|database slowdown>" --quote <reply>`.
It covers only that base, head and statement set.
