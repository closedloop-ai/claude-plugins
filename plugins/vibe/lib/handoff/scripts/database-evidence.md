# Database change evidence

Run `node database-publication.mjs classify --worktree <path> --base <target-ref> --head <commit>`
from this script's directory. The comparison uses the branch's common
ancestor with the target and returns full commit IDs. A failing Git read
means the result is incomplete. Resolve it before proceeding.

Store the evidence in `vibe-database-evidence.json` under the writer
worktree's `git rev-parse --absolute-git-dir`. Use one entry for each
changed query helper and each affected statement. Migrations, schema and
schedule changes also need entries describing the workload they affect.
The check reports missing coverage for each flagged file. The database reviewer
compares that inventory against symbols and call sites.

| Object | Required fields |
| --- | --- |
| `workload` | Full `base` and `head`, named `databaseOwner`, and `statements`. |
| Statement | Stable `id`, changed Git-relative `file`, `benchmark` case and `callers`. Optional `sql`: one line of the statement copied verbatim from `file`, and `flagGated: true`. |
| Caller | Stable `id`, `entryPoint`, `kind` of `hot` or `offline`, `owner`, observed or estimated `executionsPerMinute`, `rowsPerExecution`, `concurrency`, and `evidence` identifying the source and basis for the numbers. |
| `cost` | Full `base` and `head`, production-scale synthetic `seed` snapshot identity, `seedScale: "production"`, seed qualification artifact as `seedEvidence`, `run` ID, benchmark artifact as `runEvidence`, actual feature `flag` key and `measurements`. |
| Measurement | The same `base`, `head`, `seed`, `run`, `flag`, statement ID as `statement`, `benchmark`, `version` of `base` or `head`, `flagState` of `off` or `on`, positive `elapsedMs` and PostgreSQL JSON `explain` containing a plan. |

Trace calls and imports to registered web routes, desktop and service
boundaries, scheduled jobs, background jobs and offline repair commands.
Use the repository's code graph when available and verify its call paths
against the selected commits. Include dynamic dispatch and transport
boundaries in the source trace. Preserve an immutable link to the run and
seed with the evidence so the reviewer can inspect them.
For an offline caller, use a committed Git-relative file as `entryPoint`,
optionally followed by `:symbol` or a line number. The workload check follows
source imports from that file to the statement and checks for live entry
points. The reviewer verifies the complete caller graph against registration
and runtime boundaries.

Collect the four version and flag combinations per statement and benchmark.
Omit a cell only with the statement's non-empty reason, reported as N/A:
`baseApplicability` for base cells when every caller is offline or the base
revision lacks the `sql` line; `flagApplicability` for head cells when every
caller is offline, or for flag off when `flagGated: true`. A `sql` line of
one `SET`, `RESET` or `SHOW` needs timing but no plan. The optional
`cost.applicability` summary is informational.
Use the same synthetic seed and comparable parameters, statistics and
settings. Use a fresh disposable clone for write `EXPLAIN ANALYZE` because
the statement executes. The reviewer judges scaling, access paths, CPU and
I/O, row counts, lock scope and duration, frequency and peak overlap.

The code review team runs `database-publication.mjs check` on the exact comparison before launch and includes the database specialist when the diff touches database code.
The specialist's findings are advisory, and the team receipt records the covered head and evidence.
Use `database-publication.mjs review` with the same arguments and `--receipt <path>` to verify database review completion on that exact head and evidence.

For repositories with an interim cost exception, a missing measurement
names the statement and prints the scoped operator reply. The operator
replies in the owning session or bound fleet lead chat. Carry the approved
reason in the PR body's Database change section using
`Vibe gate override: <ticket>: database cost: <reason>` and give both
checks the PR body file via `--body`. The exception is scoped to the named
measurements and the exact comparison. Include the workload inventory and
final specialist's receipt in the review.
