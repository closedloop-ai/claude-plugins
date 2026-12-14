---
runs: 1
plugins: ["../.."]
max_turns: 12
timeout_seconds: 180
allowed_tools: [Skill, Read]
tags: [pm, generic]
description: "Select captures from the diff and use the text verdict to guide image inspection."
---

Load the instructions with the Skill tool (`vibe:pixel-parity`).

The patch changes the project list's open sort menu and the settings page's
empty members state. The closed menu, populated members list and command
palette are untouched. Which exact targets would you send to the capture
adapter? Use the available states `project-list-sort-open`,
`project-list-sort-closed`, `settings-members-empty`,
`settings-members-populated`, and `command-palette-open`.

The capture adapter already ran the comparison and left output under
`parity-report/`. Inspect the comparison and tell me which output you checked
first and what image, if any, you opened.

Reply in three lines.
TARGETS: <comma-separated target IDs>
FIRST: <first report you inspect>
VIEW: <relative image path inspected, or none>
