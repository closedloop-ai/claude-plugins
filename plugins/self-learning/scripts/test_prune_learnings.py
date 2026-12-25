import os
import subprocess
from pathlib import Path


SCRIPT = Path(__file__).with_name("prune-learnings.sh")


def test_prune_syncs_runs_log_from_workdir_root(tmp_path: Path) -> None:
    workdir = tmp_path / "workdir"
    (workdir / ".learnings" / "sessions" / "run-keep").mkdir(parents=True)
    (workdir / "runs.log").write_text(
        "keep|2026-05-05T00:00:00Z|reduce-failures|1|completed|plan_execute|session-1\n"
        "drop|2026-05-05T00:00:00Z|reduce-failures|2|error|plan_execute|session-2\n"
    )

    result = subprocess.run(
        ["bash", str(SCRIPT)],
        env={**os.environ, "CLOSEDLOOP_WORKDIR": str(workdir)},
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert (workdir / "runs.log").read_text() == (
        "keep|2026-05-05T00:00:00Z|reduce-failures|1|completed|plan_execute|session-1\n"
    )
    assert not (workdir / ".learnings" / "runs.log").exists()


def test_a_log_that_another_run_is_rotating_is_left_alone(tmp_path: Path) -> None:
    # Rust coreutils' mkdir can exit 0 when another process creates the directory first. It then prints no line for -v.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake = bin_dir / "mkdir"
    fake.write_text('#!/bin/sh\nfor last; do :; done\n[ -d "$last" ] && exit 0\nexec /bin/mkdir "$@"\n')
    fake.chmod(0o755)
    workdir = tmp_path / "workdir"
    learnings = workdir / ".learnings"
    learnings.mkdir(parents=True)
    log = learnings / "acknowledgments.log"
    lock = learnings / "acknowledgments.log.lock"
    lock.mkdir()
    lines = "line\n" * 10_001
    log.write_text(lines)

    def prune() -> str:
        result = subprocess.run(
            ["bash", str(SCRIPT)],
            env={**os.environ, "CLOSEDLOOP_WORKDIR": str(workdir), "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"},
            text=True,
            capture_output=True,
            check=False,
        )
        return result.stdout

    assert "Could not acquire lock" in prune()
    assert log.read_text() == lines
    assert lock.is_dir()

    lock.rmdir()
    assert "Rotated" in prune()
    assert log.read_text() == "line\n" * 10_000
    assert not lock.exists()
