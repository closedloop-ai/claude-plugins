# @vibe-test-reads plugins/vibe-core/hooks/dispatch.mjs
# @vibe-test-reads plugins/vibe-core/hooks/hooks.json
# @vibe-test-reads plugins/vibe/agents/vibe-environment-worker.md
# @vibe-test-reads plugins/vibe/hooks/*.mjs
# @vibe-test-reads plugins/vibe/skills/codex-fleet-monitor/SKILL.md
# @vibe-test-reads plugins/vibe/skills/fleet-orchestrator/SKILL.md
# @vibe-test-reads plugins/vibe/skills/fleet-orchestrator/references/templates.md
# @vibe-test-reads plugins/vibe/skills/handoff/SKILL.md
"""Contract coverage for the vibe 1.0.77 release: question ids and acknowledgements, and the foreground guard."""

from pathlib import Path

from vibe_contract_text import flat, hook_guard_routed
import skill_split


PLUGIN = Path(__file__).resolve().parents[2]
FLEET = PLUGIN / "skills" / "fleet-orchestrator"


def _text(path: Path) -> str:
    return flat(skill_split.read(path))


def test_answers_echo_question_ids_and_unacknowledged_answers_are_flagged() -> None:
    fleet = _text(FLEET / "SKILL.md")
    assert "answered <writer> --id <id>" in fleet and "`UNACKED`" in fleet
    templates = _text(FLEET / "references" / "templates.md")
    assert "question <you> --id <id>" in templates and "ack <you> --id <id>" in templates


def test_vibe_worktrees_refuse_long_foreground_waits() -> None:
    assert hook_guard_routed(PLUGIN, "PreToolUse", "foreground-guard", tool="Bash")


def test_every_pr_open_step_requires_the_lanes_ci_would_run() -> None:
    for path in (PLUGIN / "agents" / "vibe-environment-worker.md", PLUGIN / "skills" / "handoff" / "SKILL.md", FLEET / "SKILL.md"):
        assert "pre-pr-lanes.mjs check" in _text(path), path.name


def test_green_watch_triages_each_lane_and_mocks_per_block() -> None:
    fleet = _text(FLEET / "SKILL.md")
    assert "`NEW-RED`" in fleet and "mock-gap.mjs" in fleet


def test_the_watch_set_finds_every_open_pr_and_names_its_writer() -> None:
    snapshot = skill_split.read(PLUGIN / "skills" / "codex-fleet-monitor" / "scripts" / "snapshot.sh")
    assert "--author" in snapshot and "done_prs" in snapshot
    assert "liveness signal" in _text(PLUGIN / "skills" / "codex-fleet-monitor" / "SKILL.md")
    assert "<owner/repo> <n> <writer>" in _text(FLEET / "SKILL.md")


def test_away_and_back_phrases_bring_the_away_protocol() -> None:
    assert hook_guard_routed(PLUGIN, "UserPromptSubmit", "away-protocol")
    assert "`away-protocol` hook" in _text(FLEET / "SKILL.md")
