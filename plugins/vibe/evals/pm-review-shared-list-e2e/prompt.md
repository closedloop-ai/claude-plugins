---
max_turns: 8
timeout_seconds: 120
runs: 1
plugins: ["../..", "../../../closedloop-core"]
allowed_tools: [Skill, Read, Grep, Glob]
tags: [review, storybook, testing]
description: Review two page-level specs that exercise one shared component.
---

Load `vibe:handoff`, then read `agents/vibe-guardrails-reviewer.md`. Review this
synthetic pull request and report one finding with the two files, the component,
and the story to extend. Do not edit code.

Both pages render `SharedList`. It owns the menu's keyboard opening and focus
behavior. `shared-list.stories.tsx` renders the same menu using local fixtures.
Neither new test asserts routing, persisted data, or a host integration.

```diff
+++ b/e2e/projects-list.spec.ts
+await page.goto("/projects");
+await page.getByRole("button", { name: "Actions" }).press("ArrowDown");
+await expect(page.getByRole("menuitem").first()).toBeFocused();

+++ b/e2e/issues-list.spec.ts
+await page.goto("/issues");
+await page.getByRole("button", { name: "Actions" }).press("ArrowDown");
+await expect(page.getByRole("menuitem").first()).toBeFocused();
```
