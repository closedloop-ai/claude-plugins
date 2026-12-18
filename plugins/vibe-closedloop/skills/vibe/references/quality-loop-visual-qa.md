# Quality loop: visual QA during the session

Steps in this file written for symphony-alpha apply only in a repository that commits `.closedloop-ai/vibe-recipes.json`.

<!-- block: visual-qa-body -->
This section adds an opt-in visual QA the orchestrator offers during the
session, in Codex and Claude Code alike; it takes precedence over the lean build loop's rule that leaves
visual QA to handoff alone. Handoff uses the same basis.

### What it checks

Visual QA uses the repository's own design pack: its read-only visual
QA skill (`/visual-qa` in Claude Code, `$visual-qa` in Codex), which `/design`
and `$design` route production review through.

- When the linked ticket or its PRD has acceptance criteria, visual QA checks
  the change against them: the run gets the session decision table's
  `## Acceptance Criteria` list (those criteria, plus any the person's
  requests added) and reports each visual and UX criterion as met or not,
  with what it saw. For shared scope it compares each consumer page against
  that page's approved prototype route, flags every control present in the
  prototype but missing in production, and inventories rendered controls for
  any with no requirement naming that control on that surface.
- On a metric, summary, or card surface, it compares the card's owning
  container, width, order and responsive placement with the established grid
  or the page's official prototype story. A matching element count alone is
  not a layout result.
- When neither has any, it falls back to the design pack's best-practice
  review, against `.claude/design/soul.md`, as the skill does when there is
  no spec.

Run it the way handoff runs its visual QA (the handoff skill, "Browser E2E
and the repository's QA passes"): the skill dispatches its own read-only
agents on the session's last deployed commit, with the session's app link
and the screens the change touched. It changes no code. Its confirmed
findings go to the SAME writer as one fix request in the queue, under the
usual rules: design tokens and catalog components,
never new user-visible words (`guardrails.md`, "Copy"), and a finding that
needs a product choice goes through the research and necessity gate above.
That fix deploys like any other request, and the ready message names what
the check found and changed, in the person's terms. Owned prototype sessions
keep their canonical single design review at handoff instead.

### When it is offered

At each visible milestone, the ready message offers it, without waiting for
the person to think of it: when a user-visible change is first ready to look
at, and again after a major visible change (a new screen or part of one, or
a reworked layout). Never on a small edit (a spacing, color, wording or
single-control fix), and never for a change that shows nothing visible. Ask
it through `scripts/session-questions.mjs` with the key `visual-qa:<request
ID>` of the milestone's request, so each milestone's offer is asked once, in
exactly these words when the ticket or its PRD has acceptance criteria:

```
Want me to check how it looks against the ticket's requirements and fix anything that's off?
```

and otherwise:

```
Want me to check how it looks against our design standards and fix anything that's off?
```

A yes runs it. A no is recorded and declines visual QA for that version of
the change, until the next visible milestone.

### When the person asks for polish

When the person says it looks good and wants to see it polished ("looks
good, make it polished", "polish it", "clean it up so it looks finished",
"make it look production ready", or words meaning the same), run visual QA
before handoff without asking, and send its findings and the request to the
SAME writer together. Skip it only when the change shows nothing visible, or
when the person already declined visual QA for this version of the change
(the recorded no for the latest milestone, with no major visible change
since); then the request goes to the writer as an ordinary request under
`guardrails-ui.md`, "Making something look better".
<!-- end: visual-qa-body -->

<!-- block: when-to-capture -->
### When to capture screenshots

Screenshots were never a standing requirement, and nothing here adds one.

At each captured width, use `captureVisualQaViewport(page, options)` from
`lib/vibe/scripts/viewport-overflow.mjs` with the active web or Electron Page.
Keep the tool-written `<PNG>.runtime.json` beside its PNG. Repository capture tools
that emit `capture.json` can use that record beside the screenshot it identifies.
The ledger checks the captured runtime before crediting the round.
Keep each far-end PNG and its foreground coverage in the ledger. In static cells and rows, trace absolute and sr-only descendants to their
containing block.

A listed horizontal scroller owns width any in-flow unclipped descendant
supplies, at any depth, whatever the DOM order; an absolute box that escaped a
nested clip still blocks when it reaches more than 1px past that. Never edit
`blocking`. Give a blocking entry a `disposition` instead:

- `intended: <id>`: a row or criterion ID from the session decision table,
  never a Current Code row.
- `pre-existing: <round id>`: the ticket's completed main baseline in the
  capture guard ledger. Use its `mainBaseline.id` from `capture-guard.mjs
  status --ticket <id>` as the round ID in the findings file. The recorded
  head must be the PR base or an ancestor of it. The same target and viewport
  must show the same blocking entry at least as wide.

The gate checks each citation and still blocks an entry when it cannot check
it. Render the PR body's Visual QA section with `finding-brief.mjs
--pr-body-section --worktree <session worktree>`, which checks dispositions
the same way before the gate runs. When the gate passes, it records the
dispositions it verified in `<findings file>.dispositions.json` and binds that
record's bytes into its witness; a later gate run that does not pass removes
both. The merge guard reads the witness of the checkout holding the PR head
branch, including a matching fleet writer checkout when run outside Git. The
remote board reads that witness from its configured writer host. Both require
the witness to bind the head, findings and dispositions. Far-end coverage is measured only for entries the probe did
not block, so list a designed scroller in `horizontalScrollers` first: a
disposition clears only the overflow refusal, and a measured blank far end
still fails. Write dispositions before the visual QA critic's findings are
accepted; after that, any edit to the file is refused as changed evidence.

- Default: one visual-qa reviewer reads the diff, plus the Storybook stories
  where they exist. That covers most UI changes: a new control, copy reuse,
  styling, a single page or component.
- Capture screenshots only when: (a) a shared component that renders on
  several pages changes its pixels: capture the affected pages once, on the
  branch, against one main baseline taken at the start; (b) the ticket's
  acceptance criteria or an operator ruling ask for visual proof, such as the
  PRD grouped-unit per-page check (ruling 2026-11-10); (c) the visual-qa
  reviewer cannot settle a finding from code and stories: then take targeted
  shots of just that state, never a sweep.
- Limits when screenshots are justified: one main baseline per ticket, never
  retaken because main moved. After a fix, recapture only the states the fix
  can reach. A final check is never a new capture: it is one visual-qa pass
  scoped to the changes since the last reviewed capture.

For moved, hidden or reordered navigation entries or table columns, capture
or assert rendered visibility and order on each touched web and Desktop
surface. Claude critics can finalize using their completed runtime result
with `helpers.mjs final --completion-event` and then `accepted`.

Merging or rebasing onto main never triggers a re-baseline capture;
differences that come from main are not reviewed as the ticket's.

Use the fleet capture slot when working in a fleet so validation on the same host
waits until the capture ends. Outside a fleet, before any capture of more than one state, run
`scripts/capture-guard.mjs begin`, and `end` with the capture's exit status
after it. Repeat baselines and captures over 240 shots or about 20 minutes
warn and record an advisory, and the capture continues. A matching recorded
ruling can account for its baseline or budget finding. An unresolvable ref
exits 79.
<!-- end: when-to-capture -->
