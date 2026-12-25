# @vibe-test-reads plugins/vibe/agents/vibe-environment-worker.md
# @vibe-test-reads plugins/vibe/agents/vibe-verify-worker.md
# @vibe-test-reads plugins/vibe/skills/handoff/SKILL.md
# @vibe-test-reads plugins/vibe/skills/vibe/references/quality-loop.md
"""Contracts for the vibe 1.0.80 targeted pre-PR evidence gate."""

from __future__ import annotations

from pathlib import Path

import skill_split
from vibe_contract_text import flat


ROOT = Path(__file__).resolve().parents[2]


def read(path: str) -> str:
    return skill_split.read(ROOT / path)


def test_handoff_requires_final_diff_inventory_before_pr_creation() -> None:
    handoff = read("skills/handoff/SKILL.md")
    verify = read("agents/vibe-verify-worker.md")
    environment = read("agents/vibe-environment-worker.md")
    assert "`pre-pr` mode on the candidate\nHEAD plus diff/tree hashes" in handoff
    assert "read the final uncommitted change identified by HEAD plus\ndiff/tree hashes, never the plan" in verify
    lane_rules = flat(verify)
    assert (
        "`targetedInventory` in that file as a read-only actor. "
        "Read its declared lane source for repository-owned names and exact recipes"
    ) in lane_rules
    # The evidence file's field guide moved into the schema tool (operator ruling, 2026-11-18, "shrink more, then accept").
    guide = flat((ROOT / "skills/handoff/scripts/pr-evidence-guide.mjs").read_text(encoding="utf-8").replace('",\n  "', " "))
    assert "or typed `source` from the committed root declaration `vibe-handoff-paths.json`" in guide
    assert (
        "For `github-workflow`, bind the workflow path, commit and SHA-256; "
        "use every job/matrix recipe"
    ) in guide
    assert "pr-evidence-schema.mjs --example" in lane_rules
    assert "run `pnpm test:lanes` only for the command-based source" in lane_rules
    assert "post-merge-only lane" in verify
    assert "rerun only that failed case" in verify
    assert "pr-evidence-comment.mjs" in environment
    assert "blocking.prEvidence" in environment


def test_e2e_tiers_and_operator_override_are_owned_rules() -> None:
    verify = read("agents/vibe-verify-worker.md")
    for text in ("Tier A:", "Tier B:", "Tier C:", "git config --bool vibe.noNativeE2e"):
        assert text in verify
    assert "not run locally, covered by CI" in verify
    assert "Never silently skip E2E" in verify


def test_running_writer_triggers_nonauthoring_parallel_prep() -> None:
    quality = read("skills/vibe/references/quality-loop.md")
    handoff = read("skills/handoff/SKILL.md")
    assert "parallel-prep.mjs --writer-state running --pull-request" in quality
    assert "Draft the targeted inventory from the live\ndiff" in quality
    assert "prebuild app images" in quality
    assert "covered-file hashes" in quality
    assert "visual QA overlaps tests" in quality
    assert "never edit source or start a writer" in handoff
    assert (ROOT / "skills/handoff/scripts/parallel-prep.mjs").exists()
