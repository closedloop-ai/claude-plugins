# Spec Card

The Spec Card is the session's one structured statement of what the ticket
asks for, what is assumed, what is still open and the smallest change that
meets it. It merges what the requirements worker returns and what the writer
plans before code into one record, so the same facts are not restated in a
brief, a plan and a table. This file is the one canonical statement of the
card, the fork checkpoint, the file justification check, the freshness check
and the audit rows. The skills and workers point here. Every rule below is
enforced by a script (`scripts/spec-card.mjs`, `scripts/freshness.mjs`,
`../handoff/scripts/criteria-audit.mjs`); a rule without its script is not in
force.

The card does not replace the session decision table. The table stays
mandatory, full and authored only by the SAME writer before any code, for
every request (`quality-loop.md`, "Session decision table before code"). The
card is a draft that seeds the table's `## Acceptance Criteria` section and its
Open Questions once; it never stands in for its rows, edge cases or alignment
passes. After seeding, the table is authoritative: a change to a criterion is
made in the decision table (a `Superseded` entry with its source), never by
editing the card.

## Where it lives and who writes it

One JSON file per session, in the session's Git metadata beside the change
log, written only by `node scripts/spec-card.mjs save --worktree <wt> --stage
draft|locked <card>` (`spec-card.mjs path --worktree <wt>` prints where). It
is never committed and never put in `/tmp`. `save` validates the card and
refuses to change a locked one.

| Stage | Author | Content |
|---|---|---|
| `draft` | `vibe-requirements-worker`, returned as JSON in its result because no session exists yet; the writer saves it | `criteria`, `assumptions`, `openQuestions` |
| `locked` | the SAME writer, after owner prep and before the first line of code | adds `plan`; seeds the decision table from the card, once |

A locked card is not edited after seeding: `save` refuses any change to it
(an identical save is accepted) and the card carries no post-seed
supersessions. A criterion or assumption that changes afterwards is changed
in the decision table, with its `Superseded` entry. The card's `check`,
`budget` and `assumptions` keep reading the locked card as the record of what
was seeded.

## Schema

```json
{
  "version": 1,
  "source": "request",
  "criteria": [
    { "id": "AC-1", "text": "exact words", "source": "request", "evidence": "test" }
  ],
  "assumptions": [
    {
      "id": "A-1",
      "text": "what is assumed",
      "tag": "grounded",
      "basis": "file, ruling or ticket line that grounds it",
      "falsifiedBy": "the observation that would show it wrong"
    },
    {
      "id": "A-2",
      "text": "what is assumed",
      "tag": "unverified",
      "productImpacting": true,
      "falsifiedBy": "the observation that would show it wrong"
    }
  ],
  "openQuestions": [
    {
      "id": "Q-1",
      "kind": "assumption",
      "assumption": "A-2",
      "question": "the decision needed",
      "options": [
        { "label": "A", "summary": "an end-to-end option" },
        { "label": "B", "summary": "another end-to-end option" }
      ],
      "recommendation": "A",
      "answer": { "text": "the human's words", "source": "who and where" }
    }
  ],
  "plan": {
    "summary": "the smallest change that meets every criterion",
    "ownerFiles": ["path/to/owner.tsx", "path/to/directory/"],
    "notTouched": [{ "path": "path/it/leaves", "reason": "why it stays" }],
    "justifications": [
      { "path": "extra/file.ts", "cites": "AC-2" },
      { "path": "other/file.ts", "requirement": "the quoted requirement", "source": "request" }
    ]
  }
}
```

- `criteria` are the criteria `quality-loop.md`, "Acceptance criteria before
  ready" defines: quoted exactly, never invented, narrowed or strengthened,
  with the same `AC-n` ids the table uses. `evidence` is the intended evidence
  type: `test`, `script`, `screenshot`, `api-read` or `source-trace`. An empty `criteria` list is
  valid, at draft and locked: a session started from a plain description has
  none until the person's requests add them, and the card never carries an
  invented one. `criteria-audit.mjs` uses the ticket's numbered list IDs and
  any explicit checkbox IDs, including lettered IDs such as 6a. An unlabelled
  checkbox uses its position. Keep the ticket's criteria in card order and
  rename the positional `audit-skeleton` rows to match explicit IDs (see
  "Audit rows"). After seeding, use the IDs from the ticket in the decision table.
- `tag` is `grounded` only with a `basis` that traces to a human statement or
  to code read in this checkout (`quality-loop.md`, "Communication and product
  questions": text the session wrote is never a source). Anything else is
  `unverified`. Every assumption names what would falsify it.
- `productImpacting` is required on an unverified assumption: true when being
  wrong changes what a user sees, can do or is told; false when it only
  changes how the code is built.
- `kind` of a question is `assumption` (it names the unverified
  product-impacting assumption it settles in `assumption`), `product-fork` or
  `technical-fork`. `answer` is present only once a human has answered; it
  needs a `source`.
- `ownerFiles` entries ending in `/` cover every file under that directory.
- A value not known is `null` or absent; the card never carries a guessed one.

## Fork checkpoint

The card names two things that a pre-code question may stop code for, and
nothing else:

1. an unverified assumption with `productImpacting: true`, and
2. a material product fork (`product-fork`): two or three end-to-end ways to
   meet the same criteria that a user would see differently.

Each is an `openQuestions` entry with 2 to 3 options and a `recommendation`
that names one of them. An answered entry (`answer.source` present) no longer
counts. An unverified assumption that is not product-impacting never counts:
the writer proceeds, and it appears in the handoff assumptions
("Assumptions at handoff"). A `technical-fork` is not asked of the person: the
writer proceeds on its recommendation and records it as an `Engineering
decision` (`ticket-template.md`, "Engineering decisions"), with the options.

**The checkpoint is off by default (open decision, not ruled).** Whether the
pre-code question blocks code by default, or only for product-impacting
unverified items, is the owner's call. Until it is made nothing changes: with
the checkpoint off, `spec-card.mjs check` lists the unanswered entries as
`wouldBlock` (an unverified product-impacting assumption with no question yet
is listed by its assumption id), exits 0 for them, `save` is not affected, and
the writer builds as it does today, recording each as an assumption in the
handoff. The checkpoint
switches on with `--checkpoint` or `VIBE_FORK_CHECKPOINT=1`; then `check` fills
`blocking` with the unanswered entries and exits 1, and the writer returns
`NEEDS_PERSON` for each before code. The checkpoint does not widen who may be
asked: a blocking entry goes through the six-step research order and the
necessity gate in `quality-loop.md`, "Communication and product questions"
first, and is asked once, one at a time, in `plain-words.md` terms. Under fleet
orchestration the writer returns `NEEDS_PERSON` to the orchestrator, which
finishes the research before asking. Work that does not depend on the open
entry continues while it waits.

## File justification check (diff budget)

For a file outside the repository allowlist, the writer cites the exact relative
path and criterion in `plan.justifications`, with the bound ticket slug as the
criterion's source. If the card is already locked, record it with
`vibe-sessions.mjs touch --worktree <wt> --cite-path <file> --criterion AC-n`.
Have the ticket worker refresh the complete bound ticket read before intake.
The current criterion must name that literal file. Forbidden paths retain their
existing protection. The inventory supplies the citation line for the PR body.

The `locked` plan lists the files the change owns (`plan.ownerFiles`) and the
files it deliberately leaves alone (`plan.notTouched`). Requirements come
first: every criterion is met before the diff is judged small. There is no cap
on files or lines. The check is a justification, and it never blocks.

Every changed file outside `ownerFiles` needs a `plan.justifications` entry
that cites an acceptance criterion on the card (`cites: "AC-n"`) or a product
requirement with the source it came from (`requirement` and `source`). A file
that cites one is in scope whatever the count. A file with no citation is
reported, not removed: the writer adds the citation if a criterion or
requirement drives it, or narrows the diff if none does. The check never
removes a requirement-driven addition and never fails the change.

`node scripts/spec-card.mjs budget --card <card> --worktree <wt> --base <sha>`
prints `{blocks: false, planned, outsidePlan, cited, uncited}` and always
exits 0. The writer runs it before `DONE`, and the uncited files go to the
writer and into the handoff Assumptions field. Session artifacts in vibe's
private plan folder are not counted.

## Freshness

Before any claim about the current state of the code (what `main` does, that a
file is unchanged, that a failure also happens on main), run
`node scripts/freshness.mjs --worktree <wt> --expect-path <wt>`. It prints the
checkout path, `HEAD`, the freshly fetched `origin/main` SHA, and how far HEAD
is ahead of and behind it. It runs the fetch itself: a cached `origin/main` is
never evidence. A fetch that fails (Codex's default sandbox has no network)
leaves `originMain` null. If the session recorded the commit it branched from,
the script reports `fetchSkipped: true`, takes the counts against that
`sessionBase` and exits 0; the claim is then about the session's base, not
current `main`, and says so. In the Codex sandbox the output also carries
`"escalate":true` with a `justification`: run the same command again escalated
(`preflight.md`, "Commands the sandbox blocks") when the claim needs current
`main`. With no recorded base a failed fetch exits 1 and the claim is stated as
unverified against current main, naming the checkout and HEAD it was made on.
Quote the path and the SHAs beside the claim.

## Assumptions at handoff

The handoff's Assumptions field on the live ticket is generated from the card,
never written freehand: `node scripts/spec-card.mjs assumptions <card>
--worktree <wt> --base <sha>` prints the grounded and unverified assumptions,
what would falsify each, the questions answered and their sources, the
product questions still unanswered with their recommendation, the files
deliberately not changed, and the files changed outside the plan with and
without a citation. An unverified assumption stays visibly unverified in the
ticket; handoff never upgrades it to grounded. `live-ticket-check.mjs` refuses
a Handoff section with no Assumptions line.

## Audit rows

Before the session is called done, each criterion gets one row in the audit
table `criteria-audit.mjs` reads, which holds the verdict, its evidence type
and its ref in one place: `| AC-n | MET | <type> | <ref> |`. There is no
separate evidence file. `spec-card.mjs audit-skeleton <card>` prints one row per
criterion, in card order, to fill in.
`type` is `test`, `script`, `screenshot`, `api-read` or `source-trace`; `ref` names the test
file, the script run, the capture, the read or the file and line the trace ends at; the verdict is `MET`, `PARTIAL`
or `MISSED` (no other status words). A criterion without a `MET` row of a known
type and a `ref`, or with a `PARTIAL` or `MISSED` row (whose last column says
what is missing), blocks done. A criterion
that needs the product running on a surface (it names Web, Desktop, the browser
or the running app) needs a `MET` screenshot row, or a test or script row whose
ref is an e2e spec or a control run; typecheck, unit-test and source evidence
alone never meet it. When such a criterion has no screen to run (a contract, a
command, a statement that nothing is added), the reviewer adds the line
`No surface: AC-n: <reason>` to the audit and a `MET` `test` row whose ref is
`<file>::<test name>`; the audit then asks for that test instead of an app run,
and refuses the mark without a reason or without a test that exists. When the
work is passed on instead of a pull request, a criterion whose only gap is
another ticket's work takes a `PARTIAL` row whose ref is
`not met yet: waits on <ticket>`; it is listed as waiting while that ticket is
open, and refused otherwise. A `test` ref
must name a file that exists (in the worktree at a candidate audit, at HEAD at
handoff-gate): a planned test is not evidence, so such a criterion is met by
other evidence or blocks.
