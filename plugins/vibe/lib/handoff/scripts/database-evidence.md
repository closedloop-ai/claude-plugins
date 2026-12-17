# Database change evidence

Run `node database-publication.mjs classify --worktree <path> --base <target-ref> --head <commit>`
from this directory to get the comparison commits. Store
`vibe-database-evidence.json` in the writer worktree's Git directory. Include
affected statements and benchmarks for every flagged file, including migrations,
schema and schedules. Verify coverage against symbols and callers.

| Object | Required fields |
| --- | --- |
| `workload` | Full `base` and `head`, named `databaseOwner`, and `statements`. |
| Statement | Stable `id`, changed Git-relative `file`, `benchmark` case and `callers`. Optional `sql` (one verbatim `file` line), `baseReachable: false`, `flagGated` or `flagOffOnly: true`. |
| Caller | `id`, `kind`, `owner` and `evidence`. For `hot` or `offline`, include `entryPoint`, `executionsPerMinute`, `rowsPerExecution`, `concurrency` and their basis. For deploy-time `migration`, cite the committed SQL file as `migration`, the deploy command as `runner`, and the artifact showing it applied the migration. |
| `cost` | Full `base` and `head`, production-scale synthetic `seed` snapshot identity, `seedScale: "production"`, seed qualification artifact as `seedEvidence`, `run` ID, benchmark artifact as `runEvidence`, actual feature `flag` key and `measurements`. |
| Measurement | The same `base`, `head`, `seed`, `run`, `flag`, statement ID as `statement`, `benchmark`, `version` of `base` or `head`, `flagState` of `off` or `on`, positive `elapsedMs`. Queries need PostgreSQL JSON `explain`. DDL needs `lockMode`, boolean `tableRewritten` and nonnegative `writeBlockedMs`. |

Trace callers across dispatch, jobs and runtime boundaries using the graph
and committed source. An offline `entryPoint` names committed source
(optionally `:symbol` or line number) that reaches the statement and has no
live registration. Link the run and seed immutably.

Collect the four version and flag combinations per statement and benchmark.
Omit a cell only with the statement's non-empty reason, reported N/A:
`baseApplicability` for base cells when every caller is offline, base lacks
the `sql` line, or `baseReachable: false` and no caller reaches `file` there;
`flagApplicability` for head cells when every caller is offline, flag off
when `flagGated`, or flag on when `flagOffOnly`. Deploy-time migrations
use a verbatim `sql` line from the migration for statement classification.
`SET`, `RESET` and `SHOW` need timing. `ANALYZE` and `CREATE STATISTICS`
also need `lockMode`. For DDL, run the actual apply on a disposable
production-scale seed and measure write blocking through lock release.
The check reports non-concurrent index build durations. Use a fresh clone
for write `EXPLAIN ANALYZE`. The optional `cost.applicability` is informational.

Run `database-publication.mjs check` on the exact comparison before team
review. Run `review` with `--receipt <path>` to verify the specialist's
advisory review of that head and evidence.

With an interim cost exception, a missing measurement names the statement
and prints the scoped operator reply, given in the owning session or fleet
lead chat. Carry the approved reason in the PR body's Database change section using
`Vibe gate override: <ticket>: database cost: <reason>` and give both
checks the PR body file via `--body`. The exception covers only the named
measurements and comparison. Include the workload inventory and the
specialist's receipt in the review.
