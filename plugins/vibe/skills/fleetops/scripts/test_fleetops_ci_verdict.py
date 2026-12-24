"""CI verdict regressions: one synthesized log per incident class, pytest summaries, poll noise and repo resolution.

Run: python3 -m pytest plugins/vibe/skills/fleetops/scripts (or python3 -m unittest discover -s <this dir>)."""
import os
import subprocess
import tempfile
import unittest
from unittest import mock

import ci_verdict
import fleetops_common as fc

HERE = os.path.dirname(os.path.abspath(__file__))


def log(name):
    with open(os.path.join(HERE, "fixtures", "ci", name + ".log"), errors="replace") as f:
        return f.read()


def fleet_dir(test, extra=""):
    d = tempfile.TemporaryDirectory()
    test.addCleanup(d.cleanup)
    with open(os.path.join(d.name, "assignment.md"), "w") as f:
        f.write("- LOCAL: test | no\n" + extra)
    return fc.Config(d.name)


def stub_run(responses):
    def fake_run(cmd, timeout=20, shell=False):
        key = " ".join(cmd)
        for k, v in responses.items():
            if k in key:
                return v
        return (0, "", "")
    return mock.patch.object(ci_verdict, "run", fake_run)


class IncidentLogs(unittest.TestCase):
    def test_green_badge_hiding_a_failed_task_is_lane_failed(self):
        v = ci_verdict.judge(log("green-badge-failed-task"))
        self.assertEqual(v["verdict"], "LANE_FAILED")
        self.assertEqual(v["reasons"], ["Failed: app#test", "turbo tasks 3/4 successful", "16 test(s) failed", "Run tests exited 1"])
        self.assertTrue(v["head"].startswith("0123456789"), "head comes from the checkout step, not a later HEAD line")

    def test_dropped_node_test_files_fail_the_lane(self):
        v = ci_verdict.judge(log("dropped-node-test-files"), expect_node_test_files=2)
        self.assertEqual(v["verdict"], "LANE_FAILED")
        self.assertIn("node:test files 0 < expected 2", v["reasons"])

    def test_passing_final_proof_with_coverage(self):
        v = ci_verdict.judge(log("final-proof-passed"), expect_node_test_files=2, head="fedcba9876")
        self.assertEqual(v["verdict"], "LANE_PASSED", v)
        self.assertEqual(v["node_test_files"], 2)

    def test_wrong_head(self):
        v = ci_verdict.judge(log("final-proof-passed"), head="0000000000")
        self.assertEqual(v["verdict"], "WRONG_HEAD")

    def test_pull_request_merge_checkout_of_the_expected_head_passes(self):
        v = ci_verdict.judge(log("pull-request-merge-checkout"), head="b2170f7b2dc042593b6c1f8f37d2b4621fafce37", check_only=True)
        self.assertEqual(v["verdict"], "LANE_PASSED", v)
        self.assertEqual(v["head"], "b2170f7b2dc042593b6c1f8f37d2b4621fafce37")
        for also in ("b2170f7b", "12db8620826116a38e4fb259e44b85cf3eccbb84"):
            self.assertEqual(ci_verdict.judge(log("pull-request-merge-checkout"), head=also, check_only=True)["verdict"], "LANE_PASSED", also)

    def test_pull_request_merge_checkout_of_another_head_is_wrong_head(self):
        for other in ("0000000000000000000000000000000000000000", "a8d103f687e8a22044c10c0ecb26bd478b03b213"):
            v = ci_verdict.judge(log("pull-request-merge-checkout"), head=other, check_only=True)
            self.assertEqual(v["verdict"], "WRONG_HEAD", other)
            self.assertEqual(v["reasons"], [f"checked out merge commit 12db862 of b2170f7b2dc042593b6c1f8f37d2b4621fafce37, expected {other}"])

    def test_checkout_failure_is_missing_evidence(self):
        v = ci_verdict.judge(log("checkout-failed"))
        self.assertEqual(v["verdict"], "EVIDENCE_MISSING")
        self.assertIn("checkout", " ".join(v["reasons"]))

    def test_check_only_does_not_pass_a_failed_checkout(self):
        self.assertEqual(ci_verdict.judge(log("checkout-failed"), check_only=True)["verdict"], "EVIDENCE_MISSING")

    def test_check_lane_needs_check_only_to_pass(self):
        self.assertEqual(ci_verdict.judge(log("check-only-lint"))["verdict"], "EVIDENCE_MISSING")
        self.assertEqual(ci_verdict.judge(log("check-only-lint"), check_only=True)["verdict"], "LANE_PASSED")


def pytest_log(summary, exit_code=None):
    lines = ["Tests (pytest)\tRun pytest\t2026-01-05T10:00:00.0000000Z collected 12 items",
             "Tests (pytest)\tRun pytest\t2026-01-05T10:00:40.0000000Z " + summary]
    if exit_code:
        lines.append(f"Tests (pytest)\tRun pytest\t2026-01-05T10:00:41.0000000Z ##[error]Process completed with exit code {exit_code}.")
    return "\n".join(lines)


class Pytest(unittest.TestCase):
    def test_green_passed(self):
        self.assertEqual(ci_verdict.judge(pytest_log("=========== 703 passed in 41.20s ==========="))["verdict"], "LANE_PASSED")

    def test_green_quiet_mode_without_banner(self):
        self.assertEqual(ci_verdict.judge(pytest_log("703 passed in 41.20s"))["verdict"], "LANE_PASSED")

    def test_skipped_still_passes(self):
        self.assertEqual(ci_verdict.judge(pytest_log("=== 700 passed, 3 skipped in 40.00s (0:00:40) ==="))["verdict"], "LANE_PASSED")

    def test_red_failed(self):
        v = ci_verdict.judge(pytest_log("=== 2 failed, 701 passed in 41.20s ===", exit_code=1))
        self.assertEqual(v["verdict"], "LANE_FAILED")
        self.assertIn("2 test(s) failed", v["reasons"])

    def test_red_errors_without_exit_line(self):
        v = ci_verdict.judge(pytest_log("=== 1 failed, 1 error, 700 passed in 40.00s ==="))
        self.assertEqual(v["verdict"], "LANE_FAILED")
        self.assertIn("2 test(s) failed", v["reasons"])


class PollNoise(unittest.TestCase):
    """In-progress runs and runs that predate the watch must not alert."""

    def test_jobs_of_an_in_progress_run_are_not_missing_evidence(self):
        cfg = fleet_dir(self, "- CI_REPO: example-org/example-repo\n")
        fc.save_json(os.path.join(cfg.state_dir, "ci.json"), {"runs": {"1": {"head": "abc", "jobs": {}}}})
        with stub_run({"run view 1": (0, "in_progress  10|completed|success|lint;11|in_progress||test", ""),
                       "--job 10": (1, "", "run 1 is still in progress; logs will be available when it is complete")}):
            st, found = ci_verdict.poll(cfg)
        self.assertEqual(found, [])
        self.assertEqual(st["runs"]["1"]["jobs"], {})

    def test_poll_uses_exact_assignment_check_only_names_and_preserves_failures(self):
        cfg = fleet_dir(self, "- CI_REPO: example-org/example-repo\n- CI_CHECK_ONLY: Lint | Type Check\n"
                        "- CI_CHECK_ONLY: Plugin Version Bump\n")
        with mock.patch.object(ci_verdict.sys, "argv", ["ci_verdict.py", cfg.dir, "watch", "1", "--check-jobs", "^Custom$"]):
            self.assertEqual(ci_verdict.main(), 0)
        check_log = log("check-only-lint")
        failed_log = check_log + "\nType Check\tCheck types\t##[error]Process completed with exit code 1.\n"
        names = ["Lint", "Type Check", "Plugin Version Bump", "Lint and test", "Custom"]
        jobs = ";".join(f"{i}|completed|success|{name}" for i, name in enumerate(names))
        with stub_run({"run view 1": (0, "completed success " + jobs, ""),
                       **{f"--job {i}": (0, failed_log if i == 1 else check_log, "") for i in range(len(names))}}):
            state, found = ci_verdict.poll(cfg)
        self.assertEqual({job["name"]: job["verdict"] for job in state["runs"]["1"]["jobs"].values()},
                         {"Lint": "LANE_PASSED", "Type Check": "LANE_FAILED", "Plugin Version Bump": "LANE_PASSED",
                          "Lint and test": "EVIDENCE_MISSING", "Custom": "LANE_PASSED"})
        self.assertEqual([kind for kind, *_ in found], ["LANE_FAILED", "EVIDENCE_MISSING", "RUN_VERDICT"])

    def test_auto_watch_baseline_never_alerts_and_success_is_silent(self):
        cfg = fleet_dir(self, "- CI_REPO: example-org/example-repo\n- CI_AUTO_WATCH: rel.yml | main\n")
        with stub_run({"run list": (0, "100 aaaaaaaaaa\n99 bbbbbbbbbb\n", "")}):
            self.assertEqual(ci_verdict.poll(cfg)[1], [])
        with stub_run({"run list": (0, "101 cccccccccc\n100 aaaaaaaaaa\n", ""),
                       "run view 101": (0, "completed success 1|completed|success|build", "")}):
            self.assertEqual(ci_verdict.poll(cfg)[1], [])
        with stub_run({"run list": (0, "102 dddddddddd\n101 cccccccccc\n", ""),
                       "run view 102": (0, "completed failure 1|completed|failure|build", "")}):
            self.assertEqual([k for k, *_ in ci_verdict.poll(cfg)[1]], ["RUN_FAILED"])


class RepoResolution(unittest.TestCase):
    def git_checkout(self, origin):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        subprocess.run(["git", "init", "-q", d.name], check=True)
        subprocess.run(["git", "-C", d.name, "remote", "add", "origin", origin], check=True)
        return d.name

    def test_ci_repo_wins(self):
        cfg = fleet_dir(self, "- CI_REPO: example-org/configured\n- PROGRAM_REPO: /nonexistent\n")
        self.assertEqual(ci_verdict.resolve_repo(cfg), ("example-org/configured", None))

    def test_defaults_from_the_program_repo_origin(self):
        for origin in ("github.com:example-org/example-repo.git", "https://github.com/example-org/example-repo.git",
                       "ssh://github.com/example-org/example-repo", "https://github.com/example-org/example-repo/"):
            cfg = fleet_dir(self, f"- PROGRAM_REPO: {self.git_checkout(origin)}\n")
            self.assertEqual(ci_verdict.resolve_repo(cfg), ("example-org/example-repo", None), origin)

    def test_auto_watch_without_a_branch_uses_the_program_repo_default(self):
        checkout = self.git_checkout("https://github.com/example-org/example-repo.git")
        cfg = fleet_dir(self, f"- PROGRAM_REPO: {checkout}\n- CI_AUTO_WATCH: rel.yml\n")
        self.assertEqual(ci_verdict.default_branch(cfg), "main")
        subprocess.run(["git", "-C", checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"], check=True)
        asked, real = [], ci_verdict.run

        def fake_run(cmd, timeout=20, shell=False):
            if cmd[0] == "gh":
                asked.append(cmd[cmd.index("--branch") + 1])
                return (0, "", "")
            return real(cmd, timeout)

        with mock.patch.object(ci_verdict, "run", fake_run):
            ci_verdict.poll(cfg)
            subprocess.run(["git", "-C", checkout, "config", "vibe.baseRef", "origin/release"], check=True)
            ci_verdict.poll(cfg)
        self.assertEqual(asked, ["master", "release"])

    def test_no_repo_is_a_probe_failure_not_a_guess(self):
        cfg = fleet_dir(self)
        fc.save_json(os.path.join(cfg.state_dir, "ci.json"), {"runs": {"7": {"head": "abc", "jobs": {}}}})
        with stub_run({}):
            _, found = ci_verdict.poll(cfg)
        self.assertEqual([(k, s) for k, s, *_ in found], [("PROBE_FAILED", "ci repo")])

    def test_nothing_watched_needs_no_repo(self):
        self.assertEqual(ci_verdict.poll(fleet_dir(self))[1], [])


if __name__ == "__main__":
    unittest.main()
