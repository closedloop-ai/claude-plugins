"""Contracts for planning, proving, and reviewing failure-mode coverage."""

from vibe_contract_text import AGENTS, section


SKILLS = AGENTS.parent / "skills"
WRITER = AGENTS / "vibe-change-worker.md"
DATABASE = AGENTS / "vibe-database-reviewer.md"


def test_writer_plans_one_integration_test_per_applicable_failure_mode() -> None:
    plan = section(WRITER.read_text(), "## Plan before code")
    for trigger in (
        "concurrency", "transactions", "locks", "cron or background jobs",
        "cross-release compatibility", "crash recovery",
    ):
        assert trigger in plan, trigger
    for mode in (
        "overlapping workers", "an older release running alongside",
        "a crash or timeout at each step", "expiry during a lock wait",
        "cleanup progress", "readers seeing intermediate state",
    ):
        assert mode in plan, mode
    assert "Map one failing-first integration test to each applicable mode" in plan


def test_writer_records_red_before_the_fix_and_green_after() -> None:
    checks = section(WRITER.read_text(), "## Checks, review and recording")
    assert "With test-authoring authorization" in checks
    assert "write each failure-mode integration test first" in checks
    assert "Record red on the pre-fix code, then green on the fix" in checks
    assert "`mutation --grant`" in checks
    assert "missing tests list" in section(WRITER.read_text(), "## Tests: repair, don't author")


def test_both_reviewers_use_one_mutation_proof_rule() -> None:
    proof = section(DATABASE.read_text(), "## Failure-mode mutation proof")
    assert "individually reverts each fix or guarded line" in proof
    assert "its test fails on the intended assertion, then passes after restoration" in proof
    assert "A test that stays green or asserts the defect is a blocking finding" in proof
    assert "Failure-mode mutation proof" in section(DATABASE.read_text(), "## Handoff review")
    attacks = section((AGENTS / "vibe-adversarial-reviewer.md").read_text(), "## Attack surface")
    assert '`vibe-database-reviewer.md`, "Failure-mode mutation proof"' in attacks


def test_writer_exercises_production_selection_at_each_threshold_boundary() -> None:
    plan = section(WRITER.read_text(), "## Plan before code")
    assert "For every new size or path threshold" in plan
    assert "threshold minus one, at the threshold, plus one, and a multiple" in plan
    assert "each governed table or input" in plan
    assert "Exercise production path selection for every case" in plan


def test_writer_applies_database_design_checklist_before_building() -> None:
    plan = section(WRITER.read_text(), "## Plan before code")
    assert "Before building, apply" in plan
    assert '`vibe-database-reviewer.md`' in plan
    assert "Design assessment within the team pass" in plan
    assert "to your own plan and record the assessment with the inventory" in plan
    assert "suggest a separate design review" in plan
    assert "explicit-approval rule in `../skills/handoff/references/handoff-pr.md`" in plan
    handoff = (SKILLS / "handoff" / "references" / "handoff-pr.md").read_text()
    assert "Complete one code review team pass" in handoff
    assert "with the database reviewer as a sub-agent" in handoff
    assert "Only the operator's explicit approval for a specific additional review authorizes that run" in handoff


def test_backend_and_shared_pipeline_point_to_the_writer_rule() -> None:
    advisor = section((AGENTS / "vibe-backend-worker.md").read_text(), "## Implementation guidance")
    core = section((SKILLS / "vibe" / "references" / "pipeline-core.md").read_text(), "## PC-2")
    for text in (advisor, core):
        assert "vibe-change-worker.md" in text
        assert '"Plan before code"' in text
    backend = section((SKILLS / "vibe-pipeline-backend" / "SKILL.md").read_text(), "## Specific to this class")
    assert "Failure-mode planning follows PC-2" in backend
