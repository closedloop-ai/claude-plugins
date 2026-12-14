---
name: vibe-pipeline-backend
description: Class pipeline for a vibe session whose triage manifest says backend; internal, loaded by the vibe skill.
---

# vibe-pipeline-backend

Steps in this file written for symphony-alpha apply only in a repository that commits `.closedloop-ai/vibe-recipes.json`.

Loaded when the triage manifest (`../vibe/references/triage.md`) says `class: backend`.
The shared rules PC-1 to PC-5 in `../vibe/references/pipeline-core.md` apply;
this skill cites them and restates none.

## Specific to this class

- Review scope: `consolidated`.
- Extra gate recorded: `workflow-code-review` (the closedloop-core skill).
- Backend ownership, schema, migration and seed checks follow `../vibe/references/guardrails.md`; the API lane comes from `pnpm test:lanes` (PC-3).
- Failure-mode planning follows PC-2.
- Recommend environment `defer` and Desktop `skip` under the triage switch (PC-1).
- Scope and gates are read by the handoff's `review-scope.mjs --manifest`, which applies them only when the triage switch is on and only adds review work (PC-2 and `../vibe/references/triage.md`, "What the handoff does with the review steps").
