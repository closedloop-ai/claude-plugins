# Fleet incident controls

Use `node scripts/incident.mjs <program> <action> <incident-id>` from the
fleet skill. Open one record with `open --owner <lead> --ticket <issue>`.
Use a separate stable ID for each materially new observation. Record it with
`observe --key <id> --confidence <unconfirmed|observed|confirmed> --text <one-line fact>`.
Add `--material` when the fact affects the diagnosis, impact or response.
The fleet watcher reports each new material observation, including an
unconfirmed one. Relay the new line to the operator on receipt. Suppress
repeat reminders once delivered. The incident owner records
`ack --key <id> --by <lead>`.

For a worker interruption, record
`request-stop --worker <name> --thread <id> --turn <id> --reason <reason>`.
Show the returned authorization text to the operator through the questions
desk. The operator replies with that exact line in the program's bound
operator chat. Run `fleet.sh <program> <local|remote> session interrupt <name>
--incident <id> --reason <reason>` on the worker host. The command verifies
and records the reply before sending the interrupt. A remote interruption
requires the bound operator chat and ledger on that host. If the turn
changed, record a new stop request. A retry after a consumed authorization
also needs a fresh request and reply.

Before assigning a revert writer, run
`revert --worktree <path> --culprit <sha> --target <sha>`. For a merge commit,
pass the exact `--parent <sha>`. This runs a reverse patch check against a
temporary Git index and reports conflicts and migration involvement.
Before assigning the writer, run `check-assignment --response revert`.
Bring any findings to the incident review.

Before assigning a stop-gap or hotfix, use
`containment --worktree <path> --workload <database evidence JSON> --statement <id>
--dispositions <coverage JSON>`. The workload must match the live production ref. Coverage is an `entries` array with one `id`, `action` of `covered`
or `excluded`, and supporting `evidence` for each hot caller. Before
assigning the writer, run `check-assignment --response stop-gap` or
`check-assignment --response hotfix` and report the findings.

Before the incident PR, run `hotfix --worktree <path> --cut <production SHA>
--tip <candidate SHA> --eligibility <advisory and CVSS score, or exception reason>`.
This reads the live production, green and repository comparison refs, checks the cut point
and candidate ancestry, and reports schema changes as ineligible. A failed gate never stops
the preflight: it is listed in the recorded `warnings`, raised as a policy advisory, and
returned again as a `check-publication` finding. The operator can
record `Authorize incident hotfix <incident-id> <production SHA> <tip SHA>:
<reason>` for an incident exception. Use the branch tip reported by the
preflight. Before opening the PR, run
`check-publication --worktree <path> --tip <candidate SHA> --base <branch>`
to compare the recorded preflight with the live refs. Report any findings
in the incident review.
