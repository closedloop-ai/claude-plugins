"""ISS-11126: a skipped verifier fleet or a wrong-tree scope must not read as a clean review."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any
from unittest.mock import patch

from conftest import git_fixture, minimal_diff_finding

from code_review_helpers import (
    cmd_finalize_result,
    cmd_parse_diff,
    cmd_resolve_scope,
    cmd_verdict,
    cmd_verify_consolidate,
    cmd_verify_prepare,
)

HELPERS = Path(__file__).parent / "code_review_helpers.py"
CONFIRMED = {"verifier_verdict": "CONFIRMED", "verifier_confidence": 0.9, "verifier_reasoning": "r"}


def _finding(fid: str, severity: str, confidence: float = 0.8) -> dict[str, Any]:
    return minimal_diff_finding(id=fid, reviewer="bha_p0", severity=severity, confidence=confidence)


def _repo(root: Path) -> str:
    root.mkdir(parents=True)
    git_fixture(root, "init", "--quiet", "-b", "main")
    (root / "a.txt").write_text("a\n")
    git_fixture(root, "add", "-A")
    git_fixture(root, "commit", "--quiet", "-m", "seed")
    return git_fixture(root, "rev-parse", "HEAD").strip()


def _call(func: Any, **kwargs: Any) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = func(argparse.Namespace(**kwargs))
    return rc, out.getvalue()


def _cr_dir(tmp_path: Path, findings: list[dict[str, Any]]) -> Path:
    cr = tmp_path / "cr"
    cr.mkdir()
    sha = _repo(tmp_path / "root")
    (cr / "scope.json").write_text(json.dumps({
        "review_root": os.path.realpath(tmp_path / "root"), "review_root_sha": sha,
    }))
    (cr / "verifier_prompt.txt").write_text("stub")
    (cr / "findings_validated.json").write_text(json.dumps({"validated": findings}))
    return cr


def _prepare(cr: Path) -> dict[str, Any]:
    rc, _ = _call(
        cmd_verify_prepare, cr_dir=str(cr), findings=str(cr / "findings_validated.json"),
        cache_dir=None, prompt_hash="",
    )
    assert rc == 0
    return json.loads((cr / "verify_manifest.json").read_text())


def _consolidate(cr: Path, outputs: dict[str, dict[str, Any]]) -> dict[str, Any]:
    for fid, verdict in outputs.items():
        (cr / f"agent_verifier_{fid}.json").write_text(json.dumps(verdict))
    rc, _ = _call(
        cmd_verify_consolidate, cr_dir=str(cr), validated=str(cr / "findings_validated.json"),
        manifest=None, gates=str(cr / "no-gates.json"), cache_dir=None, prompt_hash="",
        mode="local",
    )
    assert rc == 0
    return json.loads((cr / "findings_verified.json").read_text())["verification"]


class TestVerificationOutcome:
    def test_empty_to_verify_with_findings_is_not_verified(self, tmp_path: Path) -> None:
        # Neither finding meets the verification tier, so to_verify[] is empty
        # while both still land in verified[].
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "LOW"), _finding("bha_p0_f2", "MEDIUM", 0.95)])
        manifest = _prepare(cr)
        assert manifest["to_verify"] == []
        assert (manifest["verification_status"], manifest["not_verified_reason"]) == (
            "not_verified", "no_finding_met_verification_tier",
        )
        verification = _consolidate(cr, {})
        assert (verification["status"], verification["reason"], verification["unverified_count"]) == (
            "not_verified", "no_finding_met_verification_tier", 2,
        )

    def test_fleet_that_never_ran_is_not_verified(self, tmp_path: Path) -> None:
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "HIGH"), _finding("bha_p0_f2", "BLOCKING")])
        assert _prepare(cr)["verification_status"] == "dispatch_required"
        verification = _consolidate(cr, {})
        assert verification == {
            "status": "not_verified", "reason": "verifier_fleet_produced_no_output",
            "verifiers_expected": 2, "verifier_outputs": 0, "pending_count": 2,
            "unverified_count": 0,
        }

    def test_one_missing_output_is_partial(self, tmp_path: Path) -> None:
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "HIGH"), _finding("bha_p0_f2", "HIGH")])
        _prepare(cr)
        verification = _consolidate(cr, {"bha_p0_f1": CONFIRMED})
        assert (verification["status"], verification["reason"], verification["pending_count"]) == (
            "partially_verified", "findings_pending_verification", 1,
        )

    def test_every_output_landed_is_verified(self, tmp_path: Path) -> None:
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "HIGH")])
        _prepare(cr)
        verification = _consolidate(cr, {"bha_p0_f1": CONFIRMED})
        assert (verification["status"], verification["reason"]) == ("verified", None)

    def test_envelope_and_verdict_carry_the_outcome(self, tmp_path: Path) -> None:
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "HIGH")])
        _prepare(cr)
        _consolidate(cr, {})
        rc, _ = _call(
            cmd_finalize_result, cr_dir=str(cr), findings_validated=str(cr / "findings_validated.json"),
            mode="local", diff_tip="abc", pr_number=None,
        )
        assert rc == 0
        envelope = json.loads((cr / "review_result.json").read_text())
        assert envelope["verification"]["reason"] == "verifier_fleet_produced_no_output"
        rc, out = _call(
            cmd_verdict, findings_validated=str(cr / "findings_validated.json"),
            review_result=str(cr / "review_result.json"),
        )
        assert rc == 0
        assert json.loads(out)["verification"]["status"] == "not_verified"

    def test_envelope_without_consolidate_is_not_verified(self, tmp_path: Path) -> None:
        cr = _cr_dir(tmp_path, [_finding("bha_p0_f1", "HIGH")])
        _call(
            cmd_finalize_result, cr_dir=str(cr), findings_validated=str(cr / "findings_validated.json"),
            mode="local", diff_tip="abc", pr_number=None,
        )
        verification = json.loads((cr / "review_result.json").read_text())["verification"]
        assert (verification["status"], verification["reason"], verification["unverified_count"]) == (
            "not_verified", "verify_consolidate_did_not_run", 1,
        )


class TestScopeRefusals:
    def _branch_repo(self, root: Path) -> None:
        _repo(root)
        git_fixture(root, "checkout", "--quiet", "-b", "feat")
        (root / "b.txt").write_text("b\n")
        (root / "c.txt").write_text("c\n")
        git_fixture(root, "add", "-A")
        git_fixture(root, "commit", "--quiet", "-m", "feat")

    def test_empty_diff_refuses(self, tmp_path: Path) -> None:
        self._branch_repo(tmp_path / "r")
        rc, out = _call(cmd_parse_diff, scope="feat...feat", workdir=str(tmp_path / "r"))
        assert (rc, out) == (3, "")
        rc, out = _call(cmd_parse_diff, scope="main...feat", workdir=str(tmp_path / "r"))
        assert rc == 0
        assert sorted(json.loads(out)["files_to_review"]) == ["b.txt", "c.txt"]

    def test_count_off_the_pinned_range_refuses(self, tmp_path: Path) -> None:
        self._branch_repo(tmp_path / "r")
        scope_json = tmp_path / "scope.json"
        scope_json.write_text(json.dumps({
            "diff_scope": "main...feat", "pinned_head": "x", "pinned_file_count": 3,
        }))
        rc, _ = _call(
            cmd_parse_diff, scope="main...feat", workdir=str(tmp_path / "r"), scope_json=str(scope_json),
        )
        assert rc == 3
        scope_json.write_text(json.dumps({
            "diff_scope": "main...feat", "pinned_head": "x", "pinned_file_count": 2,
        }))
        rc, _ = _call(
            cmd_parse_diff, scope="main...feat", workdir=str(tmp_path / "r"), scope_json=str(scope_json),
        )
        assert rc == 0

    def _resolve(self, repo: Path, pin: str) -> tuple[int, str]:
        setup = repo / "setup.json"
        setup.write_text(json.dumps({"current_branch": "feat"}))
        cwd = os.getcwd()
        os.chdir(repo)
        try:
            with patch("code_review_helpers._detect_open_pr", return_value=None):
                return _call(
                    cmd_resolve_scope, mode="local", pr_number=None, scope_args="",
                    base_ref_override="main", setup_json=str(setup), hygiene_only="true",
                    pin_head=pin,
                )
        finally:
            os.chdir(cwd)

    def test_pin_head_must_be_the_review_root_head(self, tmp_path: Path) -> None:
        repo = tmp_path / "r"
        self._branch_repo(repo)
        rc, out = self._resolve(repo, "main")
        assert (rc, out) == (3, "")
        rc, out = self._resolve(repo, "feat")
        assert rc == 0
        scope = json.loads(out)
        assert scope["pinned_head"] == git_fixture(repo, "rev-parse", "feat").strip()
        assert scope["pinned_file_count"] == 2

    def test_worktree_flag_scopes_away_from_cwd(self, tmp_path: Path) -> None:
        lane = tmp_path / "lane"
        self._branch_repo(lane)
        other = tmp_path / "other"
        _repo(other)
        run = subprocess.run(
            [sys.executable, str(HELPERS), "--worktree", str(lane), "setup", "--mode", "local",
             "--cr-dir-prefix", ".closedloop-ai/code-review/cr-"],
            cwd=other, capture_output=True, text=True, check=False,
        )
        assert run.returncode == 0, run.stderr
        out = json.loads(run.stdout)
        assert out["current_branch"] == "feat"
        assert out["cr_dir"].startswith(os.path.realpath(lane) + os.sep)
        bad = subprocess.run(
            [sys.executable, str(HELPERS), "--worktree", str(tmp_path), "setup", "--mode", "local"],
            cwd=other, capture_output=True, text=True, check=False,
        )
        assert bad.returncode == 3
