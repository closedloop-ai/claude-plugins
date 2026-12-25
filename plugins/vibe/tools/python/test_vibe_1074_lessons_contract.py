# @vibe-test-reads plugins/vibe/README.md
# @vibe-test-reads plugins/vibe/agents/vibe-change-worker.md
# @vibe-test-reads plugins/vibe/skills/codex-fleet-monitor/SKILL.md
# @vibe-test-reads plugins/vibe/skills/fleet-orchestrator/SKILL.md
# @vibe-test-reads plugins/vibe/skills/fleet-orchestrator/references/state.md
# @vibe-test-reads plugins/vibe/skills/fleet-orchestrator/references/templates.md
# @vibe-test-reads plugins/vibe/skills/handoff/SKILL.md
# @vibe-test-reads plugins/vibe/skills/vibe/SKILL.md
# @vibe-test-reads plugins/vibe/skills/vibe/references/*.md
"""Contract coverage for the combined vibe 1.0.74 lessons release."""

import json
from pathlib import Path

import skill_split
from vibe_contract_text import PROVIDER_REFERENCES, agent, flat


PLUGIN = Path(__file__).resolve().parents[2]
VIBE = PLUGIN / "skills" / "vibe"
HANDOFF = PLUGIN / "skills" / "handoff"
FLEET = PLUGIN / "skills" / "fleet-orchestrator"
MONITOR = PLUGIN / "skills" / "codex-fleet-monitor"


def _text(path: Path) -> str:
    return flat(skill_split.read(path))


def test_fleet_board_ruling_and_checkpoint_delivery_are_run_from_the_skill() -> None:
    skill = _text(FLEET / "SKILL.md")
    templates = _text(FLEET / "references" / "templates.md")
    assert (FLEET / "scripts" / "board.mjs").exists()
    for wired in ("board.mjs <orchDir> writer", "--kind ruling --reference", "--kind checkpoint", "board.mjs <orchDir> status"):
        assert wired in skill, wired
    assert "app-server-orchestrator skill's send" in templates
    assert "through SendMessage" in templates


def test_human_qa_defaults_to_zero_and_reruns_never_use_the_handed_stack() -> None:
    skill = _text(FLEET / "SKILL.md")
    assert (FLEET / "scripts" / "qa-plan-check.mjs").exists()
    assert "zero human checkpoints by default" in skill
    assert "qa-plan-check.mjs --plan" in skill
    assert "hand <stack> --to <guide>" in skill


def test_helpers_record_and_end_their_processes_and_the_watcher_is_checked() -> None:
    skill = _text(FLEET / "SKILL.md")
    monitor = _text(MONITOR / "SKILL.md")
    assert "helpers.mjs <orchDir> pid <name> <pid...>" in skill
    assert "`--group` only for one it spawned detached" in skill
    assert "watcher.mjs <orchDir>" in skill
    assert "scripts/watcher.mjs <workDir>" in monitor
    assert "never `launchctl kickstart -k`" in monitor


def test_push_cadence_and_shepherding_are_wired() -> None:
    cadence = skill_split.read(VIBE / "scripts" / "push-cadence.mjs")
    assert "attention signal" in cadence
    assert "never permission to" in cadence
    assert "shepherd.mjs --pr <n> --repo <owner/repo>" in _text(HANDOFF / "SKILL.md")
    fleet = _text(FLEET / "SKILL.md")
    assert "cadence never authorizes checkpoint commits" in fleet
    assert "no push for 45 minutes" in fleet


def test_migration_order_compose_projects_precedent_and_path_gates_are_wired() -> None:
    assert "migrationOrderProblems" in skill_split.read(VIBE / "scripts" / "vibe-sessions.mjs")
    assert "scripts/migration-order.mjs" in _text(VIBE / "references" / "environment.md")
    assert "its own compose project" in _text(HANDOFF / "SKILL.md")
    assert "precedent-check.mjs check --report <report>" in _text(VIBE / "references" / "quality-loop.md")
    assert "pathGateTests" in skill_split.read(HANDOFF / "scripts" / "diff-rules.mjs")
    assert ".vibe/path-gates.json" in flat(agent("vibe-verify-worker"))


def test_criteria_audit_and_rulings_check_gate_the_handoff() -> None:
    handoff = _text(HANDOFF / "SKILL.md")
    for script in ("criteria-audit.mjs", "rulings-check.mjs"):
        assert (HANDOFF / "scripts" / script).exists()
        assert f"scripts/{script}" in handoff, script
    assert "audit the uncommitted candidate" in handoff
    assert "after independent review" in handoff
    assert '- Ruling <date> (<who>): "' in skill_split.read(PROVIDER_REFERENCES / "ticket-template.md")


def test_findings_reach_a_writer_with_their_evidence() -> None:
    assert "finding-brief.mjs <orchDir> --findings" in _text(FLEET / "SKILL.md")
    assert "$prompt.evidence" in skill_split.read(FLEET / "scripts" / "fleet.sh")


def test_precedent_disputed_behaviors_and_review_gap_rules_are_wired() -> None:
    assert '--behavior "<the interaction to perform>"' in _text(VIBE / "references" / "quality-loop.md")
    rules = skill_split.read(HANDOFF / "scripts" / "diff-rules.mjs")
    assert "checkComparators" in rules
    assert "checkUnusedExports" in rules


def test_story_plays_are_judged_by_the_verdict_helper() -> None:
    assert (VIBE / "scripts" / "story-play-verdict.mjs").exists()
    assert "playVerdictProblems" in skill_split.read(HANDOFF / "scripts" / "pr-facts.mjs")
    worker = flat(agent("vibe-verify-worker"))
    assert "story-play-verdict.mjs" in worker
    assert "never by `storyFinished`'s status" in worker


def test_shared_component_changes_require_every_hosts_suites() -> None:
    assert "sharedComponentTests" in skill_split.read(HANDOFF / "scripts" / "diff-rules.mjs")
    assert "flagStates" in skill_split.read(HANDOFF / "scripts" / "pr-facts.mjs")
    assert 'with `flag: "on"` or `flag: "off"`' in flat(agent("vibe-verify-worker"))


def test_status_audit_runs_at_every_merge_and_writer_assignment() -> None:
    assert (FLEET / "scripts" / "status-audit.mjs").exists()
    skill = _text(FLEET / "SKILL.md")
    assert "At every writer assignment and every merge" in skill
    assert "status-audit.mjs --snapshot <file>" in skill


def test_storybook_rules_run_inside_the_handoff_diff_rules() -> None:
    diff_rules = skill_split.read(HANDOFF / "scripts" / "diff-rules.mjs")
    assert "checkStorybookRules(files, repo, logged, add);" in diff_rules
    assert "...storybookRuleTests(files, (file) => repo.head(file))" in diff_rules


def test_the_verify_worker_runs_the_declared_storybook_checks() -> None:
    assert "`checks` of its `.vibe/storybook-rules.json`" in flat(agent("vibe-verify-worker"))


def test_the_example_declaration_names_every_storybook_rule() -> None:
    example = json.loads(skill_split.read(HANDOFF / "references" / "storybook-rules.example.json"))
    for key in ("release", "frozenRoots", "tagRoots", "noOpHandler", "handRolledCells", "controlsDecision", "literalOptions", "storySupportPaths", "checks"):
        assert key in example, key


def test_program_rulings_attention_budget_and_stable_findings_are_wired() -> None:
    state = _text(FLEET / "references" / "state.md")
    templates = _text(FLEET / "references" / "templates.md")
    skill = _text(FLEET / "SKILL.md")
    for artifact in ("rulings.md", "attention.md", "review.md"):
        assert artifact in state
    assert "Per-ticket rulings still go through handoff's `rulings-check.mjs`" in state
    assert "Program rulings: read <orchDir>/rulings.md" in templates
    assert "D###" in templates and "R###" in templates
    assert "reports high Claude usage" in skill
    assert "park-pr" in skill and "to update `<orchDir>/attention.md`" in skill
    assert "review-page-check.mjs <orchDir>/review.md" in skill
    assert "rulings-check.mjs --program" in skill


def test_long_commands_do_not_hide_orchestrator_messages() -> None:
    templates = _text(FLEET / "references" / "templates.md")
    skill = _text(FLEET / "SKILL.md")
    assert "more than a few minutes run in the background" in templates
    assert "board.mjs <orchDir> pending <you>" in templates
    assert "interrupt after the second unanswered delivery" in skill


def test_visual_findings_on_touched_surfaces_are_required_fixes() -> None:
    fleet = _text(FLEET / "SKILL.md")
    handoff = _text(HANDOFF / "SKILL.md")
    assert "visual-QA finding on a surface the change touches is a required fix" in fleet
    assert "findings resume the SAME writer in fix mode for every touched surface" in handoff
    assert "--require-disposition" in fleet
    assert "--require-disposition" in handoff


def test_product_questions_use_the_shared_live_precedent_order() -> None:
    quality = _text(VIBE / "references" / "quality-loop.md")
    requirements = flat(agent("vibe-requirements-worker"))
    fleet = _text(FLEET / "SKILL.md")
    for step in ("Current code and data model", "The ticket's acceptance criteria", "The product owner's recorded direction", "The approved prototype", "Live Asana"):
        assert step in quality
    assert "never a public help center or documentation page" in quality
    assert "return `NEEDS_PERSON` to the orchestrator" in requirements
    assert "do not copy or reorder it here" in fleet
    assert "--product --code-evidence" in _text(VIBE / "SKILL.md")



def _generic(path: Path) -> str:
    return flat(skill_split.generic(path))


def test_generic_precedent_text_is_the_live_app_never_public_docs() -> None:
    readme = _generic(PLUGIN / "README.md")
    requirements = _generic(PLUGIN / "agents" / "vibe-requirements-worker.md")
    quality = _generic(VIBE / "references" / "quality-loop.md")
    description = next(line for line in skill_split.raw(PLUGIN / "agents" / "vibe-requirements-worker.md").splitlines()
                       if line.startswith("description:"))
    assert "never public help centers or documentation)" in readme
    assert "Public help centers and documentation are never precedent." in readme
    assert "through whichever actor has the operator's signed-in browser, never public help centers or documentation" in description
    assert "never a public help center, documentation page or web-search result" in requirements
    assert "never a public help center or documentation page" in quality
    for name, text in (
        ("README.md", readme),
        ("vibe-requirements-worker.md", requirements),
        ("vibe-change-worker.md", _generic(PLUGIN / "agents" / "vibe-change-worker.md")),
        ("quality-loop.md", quality),
    ):
        for weakened in ("own documentation", "documentation URL", "help-center URL"):
            assert weakened not in text, (name, weakened)
