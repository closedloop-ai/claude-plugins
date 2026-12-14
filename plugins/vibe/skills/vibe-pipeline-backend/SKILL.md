---
name: vibe-pipeline-backend
description: Class pipeline for a vibe session whose triage manifest says backend; internal, loaded by the vibe skill.
---

<!-- provider-rule -->
Lines that start `> Provider` stand for an optional provider's text. With no provider bound, follow the generic text.
<!-- end provider-rule -->

# vibe-pipeline-backend

Loaded when the triage manifest (`../vibe/references/triage.md`) says `class: backend`.
The shared rules PC-1 to PC-5 in `../vibe/references/pipeline-core.md` apply;
this skill cites them and restates none.

## Specific to this class

- Review scope: `consolidated`.
- Extra gate recorded: `workflow-code-review` (the closedloop-core skill).
<!-- generic: api-lane -->
- Backend ownership, schema, migration and seed checks follow `../vibe/references/guardrails.md`; the API lane comes from the repository's lane source (PC-3).
<!-- end generic: api-lane -->
> Provider `recipes` (block `api-lane` of `pipelines/backend.md`)
- Failure-mode planning follows PC-2.
- Recommend environment `defer` and Desktop `skip` under the triage switch (PC-1).
- Scope and gates are read by the handoff's `review-scope.mjs --manifest`, which applies them only when the triage switch is on and only adds review work (PC-2 and `../vibe/references/triage.md`, "What the handoff does with the review steps").
