# @vibe-test-reads plugins/vibe/agents/vibe-guardrails-reviewer.md
"""Contract checks for the 2026-10-13 operator decisions from the 2026-10-09 stakeholder meeting.

1. New Storybook components are built first and the person is pointed to their
   stories without waiting; reuse-only changes skip the notice.
2. A named reference product is researched into a bulleted behavior list that
   the person sees while the build keeps going.
3. Retired by the 2026-10-16 operator ruling: handoff no longer drafts
   product docs edits; test_vibe_review_lessons_contract.py pins the rule that
   replaced it.
4. Handoff marks the rows the person accepted as frozen in the attached session
   decision table, and cl-execute keeps them passing with tests.
"""

from __future__ import annotations

from pathlib import Path

import yaml

from vibe_contract_text import PROVIDER_REFERENCES, agent, flat, section
import skill_split


PLUGIN_ROOT = Path(__file__).resolve().parents[2]
AGENTS = PLUGIN_ROOT / "agents"
VIBE = PLUGIN_ROOT / "skills" / "vibe"
REFERENCES = VIBE / "references"
VIBE_SKILL = VIBE / "SKILL.md"
QUALITY = REFERENCES / "quality-loop.md"
GUARDRAILS = REFERENCES / "guardrails.md"
TICKET_TEMPLATE = PROVIDER_REFERENCES / "ticket-template.md"
HANDOFF_SKILL = PLUGIN_ROOT / "skills" / "handoff" / "SKILL.md"
INVENTORY = PLUGIN_ROOT / "skills" / "handoff" / "scripts" / "handoff-inventory.mjs"
CL_EXECUTE = PLUGIN_ROOT / "skills" / "cl-execute" / "SKILL.md"
CL_EXECUTE_GATES = PLUGIN_ROOT / "skills" / "cl-execute" / "references" / "planning-and-gates.md"
WORKER_CONTRACTS = PLUGIN_ROOT.parents[1] / "tools" / "vibe-workers" / "src" / "contracts.ts"
NOTICES = '### Notices that never wait'


def tools(name: str) -> set[str]:
    frontmatter = yaml.safe_load(agent(name).split("---", 2)[1])
    return {tool.strip() for tool in frontmatter["tools"].split(",")}


def test_both_notices_are_sent_without_waiting_and_are_never_approval_gates() -> None:
    notices = section(skill_split.read(VIBE_SKILL), NOTICES)
    assert "notifications, not approval gates" in notices
    assert "keep going without waiting for a reply" in notices
    assert "never asked to approve them" in notices
    assert "continues the active request in the SAME writer" in notices
    communication = section(skill_split.read(QUALITY), "## Communication and product questions")
    assert "never approval gates" in communication
    assert "primitive Storybook approval" not in communication


def test_new_storybook_components_are_built_first_and_linked_while_the_build_continues() -> None:
    notices = section(skill_split.read(VIBE_SKILL), NOTICES)
    assert "NEW Storybook components" in notices
    assert "before the feature and returns `STORIES_READY`" in notices
    assert "<storybookUrl>/?path=/story/<id>" in notices
    assert "resume the SAME writer to build the feature" in notices
    assert "only reuses existing components skips this step" in notices
    loop = section(skill_split.read(VIBE_SKILL), "## 5. Build loop")
    assert loop.index("returns `STORIES_READY`") < loop.index("resume it at once to build the feature")
    assert "`STORIES_READY`" in section(skill_split.read(VIBE_SKILL), "## Workers")
    writer = flat(agent("vibe-change-worker"))
    assert "every NEW Storybook component the request needs (or none)" in writer
    assert "build those components and their stories first" in writer
    assert "only reuses existing components never returns `STORIES_READY`" in writer
    assert "`STORIES_READY` names the new Storybook components' story IDs and continues the same request" in writer
    primitives = section(skill_split.read(GUARDRAILS), "## Missing primitives")
    assert "ask the person to approve" not in primitives
    assert "Only after approval" not in primitives
    assert "does not wait" in primitives
    primitive = flat(agent("vibe-primitive-worker"))
    assert "never an approval gate" in primitive
    assert "what the person is approving" not in primitive
    assert "Storybook product approval" not in primitive + writer


def test_the_claude_launcher_accepts_the_new_components_status() -> None:
    contracts = skill_split.read(WORKER_CONTRACTS)
    statuses = contracts[contracts.index("export const statusSchema") :].split(";", 1)[0]
    assert '"STORIES_READY"' in statuses
    bundle = skill_split.read(VIBE / "scripts" / "dist" / "claude-worker.mjs")
    assert "Use status PLAN, STORIES_READY," in bundle


def test_a_reference_product_is_researched_into_a_behavior_list_the_build_keeps_using() -> None:
    notices = section(skill_split.read(VIBE_SKILL), NOTICES)
    assert "names an outside product as the reference" in notices
    assert "`vibe-requirements-worker` in reference mode" in notices
    assert "bulleted list of behaviors" in notices
    assert "forward the request with that list to the SAME writer" in notices
    assert "names behaviors, not wording" in notices
    assert "reference mode" in section(skill_split.read(VIBE_SKILL), "## Workers")
    research = section(agent("vibe-requirements-worker"), "## Reference mode")
    for required in ("public documentation", "Never sign in", "bulleted list of the behaviors",
                     "source link", "without waiting", "never a question",
                     "never propose the product's labels as our copy"):
        assert required in research, required
    assert {"WebSearch", "WebFetch"} <= tools("vibe-requirements-worker")
    assert not {"Write", "Edit"} & tools("vibe-requirements-worker")
    assert "list of behaviors to build" in flat(agent("vibe-change-worker"))


def test_handoff_freezes_the_accepted_rows_in_the_attached_session_table() -> None:
    frozen = section(skill_split.read(QUALITY), "### Frozen behavior at handoff")
    for required in ("`## Frozen Behavior`", "stable row ID of every row the person accepted",
                     "request provenance", "Superseded rows", "remaining Open Question",
                     "rewrites this one section", "stays local to the session worktree",
                     "attachment on the live ticket is what travels", "`cl-execute`",
                     "tests in its pull request", "explicit OK of the person who ran the session"):
        assert required in frozen, required
    candidate = section(skill_split.read(HANDOFF_SKILL), "### Candidate audits and pre-PR verification")
    assert "`## Frozen Behavior` section" in candidate
    step = section(skill_split.read(HANDOFF_SKILL), "## 8. Choose who picks it up, then check the ticket")
    assert "Frozen Behavior row IDs" in step
    ticket = section(agent("vibe-ticket-worker"), "## Handoff mode")
    assert "must carry its `## Frozen Behavior` section before you attach it" in ticket
    assert "return `NEEDS_CHANGE`" in ticket
    assert "names the attachment and its Frozen Behavior row IDs" in ticket
    handoff = section(skill_split.read(TICKET_TEMPLATE), "## Handoff")
    assert "Frozen Behavior row IDs" in handoff
    assert "changes only with that person's explicit OK" in handoff
    assert "`## Frozen Behavior` section with the row IDs the person accepted" in flat(agent("vibe-change-worker"))


def test_cl_execute_reads_the_attachment_and_keeps_frozen_rows_passing() -> None:
    gates = section(skill_split.read(CL_EXECUTE_GATES), "## Vibe Frozen Behavior")
    for required in ("`Built in a vibe session by`", "download the session decision table",
                     "`HUMAN_REVIEW_REQUIRED`", "Record every frozen row ID in the plan",
                     "Keep every frozen row passing", "includes a test for each frozen row",
                     "engineering writes these tests in this PR",
                     "Never change a frozen row's behavior without that person's explicit OK",
                     "`PRODUCT_BLOCKED`", "recorded OK",
                     "frozen row's test and every Missing tests entry passes at the PR head"):
        assert required in gates, required
    skill = flat(skill_split.read(CL_EXECUTE))
    assert "references/planning-and-gates.md#vibe-frozen-behavior" in skill
    assert "keep every frozen row passing with tests in the PR" in skill


def test_new_text_uses_no_emdashes_or_double_hyphen_dashes() -> None:
    for path in (VIBE_SKILL, QUALITY, GUARDRAILS, TICKET_TEMPLATE, HANDOFF_SKILL, CL_EXECUTE_GATES,
                 AGENTS / "vibe-requirements-worker.md", AGENTS / "vibe-change-worker.md",
                 AGENTS / "vibe-ticket-worker.md", AGENTS / "vibe-primitive-worker.md",
                 AGENTS / "vibe-guardrails-reviewer.md"):
        text = skill_split.read(path)
        assert "—" not in text, path.name
        assert " -- " not in text, path.name
