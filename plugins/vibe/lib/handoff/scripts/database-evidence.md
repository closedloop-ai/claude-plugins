# Database change evidence

Run `node database-publication.mjs classify --worktree <path> --base <target-ref> --head <commit>`
from this script's directory. It compares from the common ancestor and
returns full commit IDs; resolve any failing Git read before proceeding.

Store the evidence in `vibe-database-evidence.json` under the writer
worktree's `git rev-parse --absolute-git-dir`, with one entry per changed
query helper and affected statement, migrations, schema and schedule
changes included.
The check reports missing coverage per flagged file; the reviewer compares
that inventory against symbols and call sites.

| Object | Required fields |
| --- | --- |
| `workload` | Full `base` and `head`, named `databaseOwner`, and `statements`. |
| Statement | Stable `id`, changed Git-relative `file`, `benchmark` case and `callers`. Optional `sql` (one verbatim `file` line), `baseReachable: false`, `flagGated` or `flagOffOnly: true`. |
| Caller | Stable `id`, `entryPoint`, `kind` of `hot` or `offline`, `owner`, observed or estimated `executionsPerMinute`, `rowsPerExecution`, `concurrency`, and `evidence` identifying the source and basis for the numbers. |
| `cost` | Full `base` and `head`, production-scale synthetic `seed` snapshot identity, `seedScale: "production"`, seed qualification artifact as `seedEvidence`, `run` ID, benchmark artifact as `runEvidence`, actual feature `flag` key and `measurements`. |
| Measurement | The same `base`, `head`, `seed`, `run`, `flag`, statement ID as `statement`, `benchmark`, `version` of `base` or `head`, `flagState` of `off` or `on`, positive `elapsedMs` and PostgreSQL JSON `explain` containing a plan. |

Trace calls and imports, dynamic dispatch and transport boundaries included,
to web routes, desktop and service boundaries, scheduled and background jobs
and offline repair commands, using the code graph when available, checked
against the selected commits. Link the run and seed immutably.
For an offline caller, use a committed Git-relative file as `entryPoint`,
optionally with `:symbol` or a line number. The workload check follows
its imports to the statement and checks for live entry points. The reviewer
verifies the caller graph against registration
and runtime boundaries.

Collect the four version and flag combinations per statement and benchmark.
Omit a cell only with the statement's non-empty reason, reported N/A:
`baseApplicability` for base cells when every caller is offline, base lacks
the `sql` line, or `baseReachable: false` and no caller reaches `file` there;
`flagApplicability` for head cells when every caller is offline, flag off
when `flagGated`, or flag on when `flagOffOnly`. `SET`, `RESET` or `SHOW` `sql` needs no
plan; `ANALYZE`, `CREATE STATISTICS`, `CREATE INDEX CONCURRENTLY` need `lockMode` instead. The optional
`cost.applicability` summary is informational.
Use the same synthetic seed and comparable parameters, statistics and
settings, and a fresh disposable clone for write `EXPLAIN ANALYZE`. The reviewer judges scaling, access paths, CPU and
I/O, row counts, lock scope and duration, frequency and peak overlap.

The code review team runs `database-publication.mjs check` on the exact comparison before launch and includes the database specialist when the diff touches database code.
The specialist's findings are advisory, and the team receipt records the covered head and evidence.
Use `database-publication.mjs review` with the same arguments and `--receipt <path>` to verify database review completion on that exact head and evidence.

With an interim cost exception, a missing measurement names the statement
and prints the scoped operator reply, given in the owning session or fleet
lead chat. Carry the approved reason in the PR body's Database change section using
`Vibe gate override: <ticket>: database cost: <reason>` and give both
checks the PR body file via `--body`. The exception covers only the named
measurements and comparison. Include the workload inventory and the
specialist's receipt in the review.
