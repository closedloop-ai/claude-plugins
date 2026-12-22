"""Contracts for ISS-14158: when to capture screenshots and when visual QA is enough.

The operator-approved criterion 1 text lives in one canonical block in vibe's visual QA reference,
and fleet-orchestrator points at it; no main-merge re-baseline wording is left; and every ETA the
fleet states is computed from the remaining queue count.
"""

from __future__ import annotations

from pathlib import Path

import skill_split
from vibe_contract_text import agent, flat, section

PLUGIN = Path(__file__).resolve().parents[2]
SKILLS = PLUGIN / "skills"
VISUAL_QA = SKILLS / "vibe" / "references" / "quality-loop-visual-qa.md"
QUALITY = SKILLS / "vibe" / "references" / "quality-loop.md"
FLEET = SKILLS / "fleet-orchestrator" / "SKILL.md"
FLEET_QA_GATE = SKILLS / "fleet-orchestrator" / "references" / "fleet-qa-gate.md"
TEMPLATES = SKILLS / "fleet-orchestrator" / "references" / "templates.md"
HANDOFF = SKILLS / "handoff" / "SKILL.md"

# ISS-14158 criterion 1, with the per-runtime baseline required by ISS-16244 Part F criterion 5.
APPROVED = (
    "Screenshots were never a standing requirement, and nothing here adds one.",
    "Default: one visual-qa reviewer reads the diff, plus the Storybook stories where they exist. That covers"
    " most UI changes: a new control, copy reuse, styling, a single page or component.",
    "Capture screenshots only when: (a) a shared component that renders on several pages changes its pixels:"
    " capture the affected pages once, on the branch, against its runtime’s initial main baseline; (b) the"
    " ticket's acceptance criteria or an operator ruling ask for visual proof, such as the PRD grouped-unit"
    " per-page check (ruling 2026-11-10); (c) the visual-qa reviewer cannot settle a finding from code and"
    " stories: then take targeted shots of just that state, never a sweep.",
    "Limits when screenshots are justified: one main baseline per runtime per ticket, never retaken because main moved."
    " After a fix, recapture only the states the fix can reach. A final check is never a new capture: it is"
    " one visual-qa pass scoped to the changes since the last reviewed capture.",
)
FLEET_POINTER = (
    "> Read `../vibe/references/quality-loop-visual-qa.md` (block `when-to-capture`) before any screenshot"
    " capture or visual QA pass, in the loop or at handoff."
)
VIBE_POINTER = (
    "> Read `references/quality-loop-visual-qa.md` (block `when-to-capture`) before any screenshot capture or"
    " visual QA pass, in the loop or at handoff."
)


def _stub_block(path: Path, pointer: str) -> str:
    """The block a file's pointer line resolves to, read the way the skill-split loader reads it."""
    text = skill_split.raw(path)
    assert pointer in text.split("\n"), path
    match = skill_split.STUB.search(pointer)
    assert match is not None
    return skill_split.block_text(skill_split.skill_root(path), match.group(1), match.group(2))


def test_ac1_the_canonical_block_holds_the_approved_text_verbatim() -> None:
    block = flat(skill_split.block_text(SKILLS / "vibe", "references/quality-loop-visual-qa.md", "when-to-capture"))
    for sentence in APPROVED:
        assert sentence in block, sentence[:60]
    assert block.startswith("### When to capture screenshots")


def test_navigation_and_column_changes_require_rendered_evidence_on_each_surface() -> None:
    block = flat(skill_split.block_text(SKILLS / "vibe", "references/quality-loop-visual-qa.md", "when-to-capture"))
    assert (
        "For moved, hidden or reordered navigation entries or table columns, capture"
        " or assert rendered visibility and order on each touched web and Desktop surface."
    ) in block


def test_ac1_fleet_and_vibe_point_at_the_one_block_and_copy_none_of_it() -> None:
    canonical = skill_split.block_text(SKILLS / "vibe", "references/quality-loop-visual-qa.md", "when-to-capture")
    assert _stub_block(FLEET_QA_GATE, FLEET_POINTER) == canonical
    assert _stub_block(QUALITY, VIBE_POINTER) == canonical
    gate = skill_split.raw(FLEET_QA_GATE)
    assert gate.index(FLEET_POINTER) < gate.index("<!-- block: qa-gate-rules -->"), "read before the fleet QA gate rules"
    canonical_file = flat(skill_split.raw(VISUAL_QA))
    for sentence in APPROVED:
        assert canonical_file.count(sentence) == 1, sentence[:40]
    for path in sorted(PLUGIN.rglob("*.md")):
        if path == VISUAL_QA:
            continue
        text = flat(skill_split.raw(path))
        for sentence in APPROVED:
            assert sentence not in text, (path.relative_to(PLUGIN).as_posix(), sentence[:40])


def test_ac1_the_final_visual_check_after_fixes_is_one_pass_scoped_to_the_changes() -> None:
    handoff = flat(HANDOFF.read_text())
    assert ("Then steps 3 to 6 run again on the result, with visual QA as one pass scoped to the changes since"
            " the last reviewed capture") in handoff
    verify = flat(agent("vibe-verify-worker"))
    assert ("`pnpm control capture --name <id>-after` when the session has a reference image for that screen, or when"
            " `../skills/vibe/references/quality-loop-visual-qa.md`, \"When to capture screenshots\", calls for one, after"
            " `capture-guard.mjs begin` admits it and with `capture-guard.mjs end` after it") in verify


def test_ac2_no_main_merge_rebaseline_wording_is_left() -> None:
    for path in sorted(PLUGIN.rglob("*.md")):
        text = flat(skill_split.raw(path))
        assert "merge-base or current main" not in text, path.relative_to(PLUGIN).as_posix()
    gate = flat(skill_split.raw(FLEET_QA_GATE))
    assert ("uses the ticket’s same-runtime main baseline (`../vibe/scripts/capture-guard.mjs status`), never an unrelated"
            " branch and never a new baseline because main moved") in gate
    block = flat(skill_split.block_text(SKILLS / "vibe", "references/quality-loop-visual-qa.md", "when-to-capture"))
    assert ("Merging or rebasing onto main never triggers a re-baseline capture; differences that come from main"
            " are not reviewed as the ticket's.") in block


def test_ac3_ac4_the_fleet_slot_declares_captures_to_the_guard() -> None:
    machines = flat(section(FLEET.read_text(), "## Machines and CPU"))
    assert ("passes `--capture <spec.json>` (`ticket`, `ref`, `pages`, `states`,"
            " optional `runtime`, `override`) after the worktree path") in machines
    assert ("warns and records repeat baselines and budget findings, then the capture continues."
            " An unresolvable ref exits 79.") in machines
    assert "the check warns, records and the build continues" in machines
    block = flat(skill_split.block_text(SKILLS / "vibe", "references/quality-loop-visual-qa.md", "when-to-capture"))
    assert ("Repeat baselines and captures over 240 shots or about 20 minutes"
            " warn and record an advisory, and the capture continues.") in block
    assert "read `../vibe/scripts/capture-guard.mjs status --ticket <slug> --ledger <orchDir>/captures`" in machines
    fleet_sh = (SKILLS / "fleet-orchestrator" / "scripts" / "fleet.sh").read_text()
    assert "vibe/scripts/capture-guard.mjs" in fleet_sh.split("ship=(", 1)[1].split(")", 1)[0], "shipped to remote hosts"


def test_ac5_reports_the_remaining_queue_and_updates_supported_etas() -> None:
    reporting = section(FLEET.read_text(), "## Reporting to the operator")
    template = section(TEMPLATES.read_text(), "## Remaining work report")
    for text in (reporting, template):
        assert "State how many runs are still queued or running" in text
        assert "comparable earlier timed runs" in text
        assert "unknown" in text
        assert "Update a supported ETA when new evidence shows a delay of more than 30 minutes." in text
    assert "longest dependent path" in reporting
    assert "longest prerequisite chain" in template
