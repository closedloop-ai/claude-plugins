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
For an offline caller, use a committed Git-relative file as `entryPoint`,
optionally followed by `:symbol` or a line number. The workload check follows
source imports from that file to the statement and checks for live entry
points. The reviewer verifies the complete caller graph against registration
and runtime boundaries.

Collect the four version and flag combinations per statement and benchmark.
When all callers of an eligible statement are offline, supply the per-statement
`baseApplicability` or `flagApplicability` reason for omitted cells. The optional
`cost.applicability` summary is informational.
Use the same synthetic seed and comparable parameters, statistics and
settings. Use a fresh disposable clone for write `EXPLAIN ANALYZE` because
the statement executes. The reviewer judges scaling, access paths, CPU and
I/O, row counts, lock scope and duration, frequency and peak overlap.

Run `database-publication.mjs check` with the same worktree, target and
head before opening a database PR. The report includes a fix and a concrete
command for each blocking review finding. Give the specialist the
`requiredReview` and `reviewFinding`, and let it inspect the private
evidence file. A workload or cost edit changes the finding ID.

Then run `database-publication.mjs review` with the same arguments and
`--receipt <captured final reviewer receipt>` to check the specialist's
evidence and the recorded dispositions. These commands return a JSON report
whose `status` is `clear`, `not-required` or `blocking-review-findings`.
A Git error produces a blocking finding. The standalone `classify` command
exits with an error if it cannot establish the comparison.

For repositories with an interim cost exception, a missing measurement
names the statement and prints the scoped operator reply. The operator
replies in the owning session or bound fleet lead chat. Carry the approved
reason in the PR body's Database change section using
`Vibe gate override: <ticket>: database cost: <reason>` and give both
checks the PR body file via `--body`. The exception is scoped to the named
measurements and the exact comparison. Include the workload inventory and
final specialist's receipt in the review.

Add a `dispositions` array to the evidence for recorded database blockers.
A fixed entry has `id`, `kind: "fixed"` and the full `commit` that fixed the
finding. Ask the final reviewer to check it and return an advisory finding
with the same ID and `recheckedCommit`. For an accepted risk, use `id`,
`kind: "accepted"` and `reason`. The operator records
`Accept database finding <head> <id>: <reason>` in the owning chat. A reviewer
receipt for a different head cannot satisfy the final handoff.

For several evidence-only repairs on the same head, use one disposition with
`kind: "accepted"`, `ids: ["id-a", "id-b"]` and `reason`. The final reviewer
returns each named ID as advisory with `recheckedCommit` set to that head and
describes the verified repair in `evidence`. The check shows those rechecks and
prints the exact operator reply, including the named IDs and current evidence
digest. Findings without recorded operator acceptance remain blocking.
