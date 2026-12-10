# Database change evidence

Run `node database-publication.mjs classify --worktree <path> --base <target-ref> --head <commit>`
from this script's directory. The comparison uses the branch's common
ancestor with the target and returns full commit IDs. A failing Git read
means the result is incomplete. Resolve it before proceeding.

Store the evidence in `vibe-database-evidence.json` under the writer
worktree's `git rev-parse --absolute-git-dir`. Use one entry for each
changed query helper and each affected statement. Migrations, schema and
schedule changes also need entries describing the workload they affect.
The gate checks coverage for each flagged file. The database reviewer
compares that inventory against symbols and call sites.

| Object | Required fields |
| --- | --- |
| `workload` | Full `base` and `head`, named `databaseOwner`, and `statements`. |
| Statement | Stable `id`, changed Git-relative `file`, `benchmark` case and `callers`. |
| Caller | Stable `id`, `entryPoint`, `kind` of `hot` or `offline`, `owner`, observed or estimated `executionsPerMinute`, `rowsPerExecution`, `concurrency`, and `evidence` identifying the source and basis for the numbers. |
| `cost` | Full `base` and `head`, production-scale synthetic `seed` snapshot identity, `seedScale: "production"`, seed qualification artifact as `seedEvidence`, `run` ID, benchmark artifact as `runEvidence`, actual feature `flag` key and `measurements`. |
| Measurement | The same `base`, `head`, `seed`, `run`, `flag`, statement ID as `statement`, `benchmark`, `version` of `base` or `head`, `flagState` of `off` or `on`, positive `elapsedMs` and PostgreSQL JSON `explain` containing a plan. |

Trace calls and imports to registered web routes, desktop and service
boundaries, scheduled jobs, background jobs and offline repair commands.
Use the repository's code graph when available and verify its call paths
against the selected commits. Include dynamic dispatch and transport
boundaries in the source trace. Preserve an immutable link to the run and
seed with the evidence so the reviewer can inspect them.

Collect the four version and flag combinations per statement and benchmark.
Use the same synthetic seed and comparable parameters, statistics and
settings. Use a fresh disposable clone for write `EXPLAIN ANALYZE` because
the statement executes. The reviewer judges scaling, access paths, CPU and
I/O, row counts, lock scope and duration, frequency and peak overlap.

Use `database-publication.mjs check` with the same arguments to verify
evidence before the fleet push check. Give the final reviewer its
`requiredReview`, `reviewFinding` and the private evidence file. A later
workload or cost edit changes the required finding ID. For repositories with an interim cost
exception, a missing measurement names its statement and prints the scoped
operator reply. The operator replies in the owning session or bound fleet
lead chat. Copy the reason into the PR body's
`Vibe gate override: <ticket>: database cost: <reason>` line and supply the
body file to both gates. An override covers only the listed missing
measurements and the exact comparison. The workload inventory and final
database reviewer remain mandatory.

Add a `dispositions` array to the evidence for recorded database blockers.
A fixed entry has `id`, `kind: "fixed"` and the full `commit` that fixed the
finding. Ask the final reviewer to check it and return an advisory finding
with the same ID and `recheckedCommit`. For an accepted risk, use `id`,
`kind: "accepted"` and `reason`. The operator records
`Accept database finding <head> <id>: <reason>` in the owning chat. A reviewer
receipt for a different head cannot satisfy the final handoff.
