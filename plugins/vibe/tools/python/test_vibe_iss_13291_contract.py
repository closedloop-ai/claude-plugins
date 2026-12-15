"""Contract checks for ISS-13291: the five plugin bugs that stranded a PM's vibe session, and its two session-side breaches.

Operator rulings (2026-10-28): fix them in one change, deadlock first; on a machine without the
staging e2e identities, vibe skips local web e2e, records it as not run and relies on the containerized
or CI run instead of stopping.
"""

from __future__ import annotations

from pathlib import Path

from vibe_contract_text import PROVIDER_REFERENCES, flat, section
import skill_split


PLUGIN_ROOT = Path(__file__).resolve().parents[2]
VIBE = PLUGIN_ROOT / "skills" / "vibe"
REFERENCES = VIBE / "references"
FLEET = PLUGIN_ROOT / "skills" / "fleet-orchestrator"
HANDOFF_SCRIPTS = PLUGIN_ROOT / "skills" / "handoff" / "scripts"
AGENTS = PLUGIN_ROOT / "agents"


def guardrail_tooling() -> str:
    return section(skill_split.read(REFERENCES / "guardrails.md"), "## Plugins and tooling")


def test_the_tooling_stop_is_on_the_ticket_before_the_person_hears_of_it() -> None:
    text = flat(guardrail_tooling())
    assert "Dispatch the ticket worker before replying" in text


def test_the_tooling_stop_line_is_plain_and_quotes_no_rule_or_plugin_file() -> None:
    text = flat(guardrail_tooling())
    assert "name the exact block and what each layer tried" in text
    assert "Give no engineering repair task to the person." in text


def test_update_names_and_migrates_the_sessions_it_strands() -> None:
    text = flat(skill_split.read(VIBE / "SKILL.md"))
    assert "Its `sessions` names each vibe session whose writer was bound to the release it replaced" in text
    assert "`on-resume` is migrated when that session resumes" in text
    script = skill_split.read(VIBE / "scripts" / "plugin-version.mjs")
    export = 'export { migrateStrandedWriters, StrandedMigration, writersBoundBefore } from "./plugin-writer-migration.mjs";'
    assert export in script
    migration = skill_split.read(VIBE / "scripts" / "plugin-writer-migration.mjs")
    assert "export function writersBoundBefore(" in migration
    assert "export function migrateStrandedWriters(" in migration


def test_migrate_documents_its_capability_set_and_keeps_the_recorded_one() -> None:
    text = section(skill_split.read(REFERENCES / "quality-loop.md"), "### Recorded definition migration")
    assert "Leave `capabilities` out to keep the recorded binding's capabilities." in text
    assert "at most 48" in text
    assert "`writer-state.mjs help` lists the bindable operations" in text


def test_ignored_local_agent_and_editor_config_never_blocks_main_sync() -> None:
    text = flat(skill_split.read(REFERENCES / "environment.md"))
    assert "Ignored files under a `.codex/`, `.claude/`, `.agents/`, `.vscode/` or `.idea/` folder" in text
    assert "never block main sync" in text


def test_frozen_renders_use_the_shipped_driver_and_base_failures_do_not_block() -> None:
    assert (HANDOFF_SCRIPTS / "frozen-render.mjs").is_file()
    assert (HANDOFF_SCRIPTS / "frozen-render-gate.mjs").is_file()
    # ISS-14395: the gate runs the driver; the decomposer only points at it.
    decomposer = flat(skill_split.read(AGENTS / "vibe-storybook-decomposer.md"))
    assert "../skills/handoff/scripts/frozen-render-gate.mjs" in decomposer
    driver = skill_split.read(HANDOFF_SCRIPTS / "frozen-render.mjs")
    assert "story-play-verdict.mjs" in driver and "same-failure" in driver
    template = flat(skill_split.read(PROVIDER_REFERENCES / "ticket-template.md"))
    assert "`- [ ] Known main failure: frozen story <story ID>; fails the same way on base <base>; evidence: <its reason>`" in template


def test_local_web_e2e_is_not_run_without_the_staging_e2e_identities() -> None:
    skill = flat(skill_split.read(VIBE / "SKILL.md"))
    assert "On a machine without the staging e2e identities the local web e2e lane is never run" in skill
    assert "recorded not run and the containerized or CI run covers it" in skill
    worker = flat(skill_split.read(AGENTS / "vibe-environment-worker.md"))
    assert "records the local web e2e lane not run (`NOT-RUN-LANE`)" in worker


def test_fleet_setup_asks_a_vibe_operator_or_a_single_writer_nothing() -> None:
    setup = section(skill_split.read(FLEET / "references" / "setup.md"), "## First-run interview")
    assert "Ask nothing when the operator runs vibe" in setup
    assert "or the program is `one-writer` or `no-writer`" in setup
    assert "Write every default below and report them in one plain line" in setup
    assert "never about writers, models, effort, budget or the move threshold" in setup
    skill = flat(skill_split.read(FLEET / "SKILL.md"))
    assert "When the operator runs vibe, or the program is `one-writer` or `no-writer`, ask nothing" in skill
