# @vibe-test-reads plugins/*/hooks/*.json
# @vibe-test-reads plugins/*/.claude-plugin/plugin.json
"""Monitor, routing, setup and permission-hook tests. No test starts, signals or kills a process it did not spawn.

Run: python3 -m pytest plugins/vibe/skills/fleetops/scripts (or python3 -m unittest discover -s <this dir>)."""
import contextlib
import glob
import importlib.util
import io
import json
import os
import plistlib
import shlex
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import fleet_job
import fleetops_common as fc

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGINS = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))


def load_script(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), os.path.join(HERE, name))
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mon = load_script("fleetops-monitor.py")
setup = load_script("fleetops-setup.py")


def tmpdir(test):
    d = tempfile.TemporaryDirectory()
    test.addCleanup(d.cleanup)
    return d.name


def fleet_dir(test, extra=""):
    d = tmpdir(test)
    with open(os.path.join(d, "assignment.md"), "w") as f:
        f.write("- LOCAL: test | no\n" + extra)
    return d


class ProbeBasics(unittest.TestCase):
    def test_tilde_paths_are_normalized(self):
        self.assertEqual(fc.Config.path("~/x/y"), os.path.join(os.path.expanduser("~"), "x/y"))

    def test_failed_probe_is_an_error_not_a_zero(self):
        o = fc.probe("p", lambda: 1 / 0)
        self.assertEqual(o["status"], "error")
        self.assertIsNone(o["value"])

    def test_worktree_activity_status_disables_optional_locks(self):
        wt = tmpdir(self)
        with mock.patch.object(mon, "run", side_effect=[(0, "", ""), (0, "abc123 0", "")]) as run:
            mon.worktree_activity(wt)
        run.assert_any_call(["git", "--no-optional-locks", "-C", wt, "status", "--porcelain=v1", "-z"], timeout=20)

    def test_git_status_z_handles_spaces_and_renames(self):
        wt = tmpdir(self)

        def git(*a):
            subprocess.run(["git", "-C", wt, "-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", *a],
                           capture_output=True, check=True)

        git("init", "-q")
        for name, text in (("a b.txt", "1"), ("old.txt", "2")):
            with open(os.path.join(wt, name), "w") as f:
                f.write(text)
        git("add", "-A")
        git("commit", "-qm", "c")
        with open(os.path.join(wt, "a b.txt"), "w") as f:
            f.write("changed")
        git("mv", "old.txt", "new name.txt")
        v = mon.worktree_activity(wt)
        self.assertEqual(v["dirty"], 2)
        self.assertLess(v["edit_age_min"], 1)

    def test_iso_timestamps_survive_midnight(self):
        self.assertEqual(fc.parse_iso("2026-01-06T00:05:00-06:00") - fc.parse_iso("2026-01-05T23:55:00-06:00"), 600)


class Routing(unittest.TestCase):
    def setUp(self):
        d = fleet_dir(self, "- BACKEND: build-host | heavy,seed-db,exclusive,api-integration | machine\n"
                            "- BACKEND: ci-scratch | heavy,api-integration | ci\n"
                            "- BACKEND: cloud | heavy | cloud\n"
                            "- EXCEPTION: cloud | api-integration | IAM | 2026-01-05 13:26 | 2026-01-05 13:51\n")
        self.cfg = fc.Config(d)
        fleet_job.upsert(self.cfg, "integ", writer="w", kind="lane", requires="api-integration", state="ready", ready_at=fc.now_iso())
        fleet_job.upsert(self.cfg, "receipts", writer="w", kind="timing", requires="seed-db,exclusive", state="queued")

    def snap(self, states):
        slots = [{"slot": i + 1, "state": s, "owner": "x"} for i, s in enumerate(states)]
        return {"observations": [{"probe": "host:build-host", "status": "ok", "value": {"slots": slots}}]}

    def cands(self, rep, job):
        return {c["backend"]: c for c in next(r for r in rep if r["job"]["id"] == job)["candidates"]}

    def test_unassigned_job_gets_ci_scratch_and_partial_capacity_counts(self):
        c = self.cands(fleet_job.route(self.cfg, self.snap(["HELD", "FREE", "FREE"])), "integ")
        self.assertTrue(c["ci-scratch"]["eligible"])
        self.assertTrue(c["build-host"]["eligible"])
        self.assertIn("2/3 slots free", c["build-host"]["capacity"])
        self.assertIn("would hold up exclusive receipts", c["build-host"]["capacity"])

    def test_expired_exception_is_unknown_not_no(self):
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "integ")
        self.assertTrue(any("UNKNOWN" in w for w in c["cloud"]["why_not"]))

    def test_exclusive_job_needs_whole_machine(self):
        c = self.cands(fleet_job.route(self.cfg, self.snap(["HELD", "FREE", "FREE"])), "receipts")
        self.assertFalse(c["build-host"]["eligible"])

    def backdate(self, jid, minutes, **cols):
        when = (datetime.now().astimezone() - timedelta(minutes=minutes)).isoformat(timespec="seconds")
        with closing(fleet_job.db(self.cfg)) as c:
            for col in ("updated_at", *cols):
                c.execute(f"update jobs set {col}=? where id=?", (when, jid))
            c.commit()

    def findings(self, kind):
        return [s for k, s, *_ in fleet_job.route_findings(self.cfg, self.snap(["FREE"] * 3), {"w": "1"}) if k == kind]

    def test_unmet_dependency_is_never_eligible_or_placed(self):
        fleet_job.upsert(self.cfg, "build", writer="w", kind="lane", requires="heavy", state="running", backend="ci-scratch")
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="build")
        self.backdate("proof", 30)
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "proof")
        self.assertFalse(any(x["eligible"] for x in c.values()))
        self.assertEqual(c["ci-scratch"]["why_not"][0], "waiting on build (running)")
        self.assertNotIn("proof", self.findings("PLACEMENT_OPPORTUNITY"))

    def test_unknown_predecessor_waits(self):
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="nope")
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "proof")
        self.assertIn("no such job", c["ci-scratch"]["why_not"][0])

    def test_satisfied_dependency_promotes_a_queued_job_to_placement(self):
        fleet_job.upsert(self.cfg, "build", writer="w", kind="lane", requires="heavy", state="finished", result="pass")
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="build")
        self.backdate("proof", 30)
        self.backdate("build", 6, finished_at=True)
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "proof")
        self.assertTrue(c["ci-scratch"]["eligible"])
        self.assertIn("proof", self.findings("PLACEMENT_OPPORTUNITY"))

    def test_clock_starts_when_the_dependency_passed(self):
        fleet_job.upsert(self.cfg, "build", writer="w", kind="lane", requires="heavy", state="finished", result="pass")
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="build")
        self.backdate("proof", 30)
        self.backdate("build", 1, finished_at=True)
        self.assertNotIn("proof", self.findings("PLACEMENT_OPPORTUNITY"))

    def test_failed_predecessor_blocks(self):
        fleet_job.upsert(self.cfg, "build", writer="w", kind="lane", requires="heavy", state="finished", result="fail")
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="build")
        self.backdate("proof", 30)
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "proof")
        self.assertEqual(c["ci-scratch"]["why_not"][0], "blocked: build finished with a failure")
        self.assertNotIn("proof", self.findings("PLACEMENT_OPPORTUNITY"))

    def test_finished_without_a_result_is_not_a_pass(self):
        fleet_job.upsert(self.cfg, "build", writer="w", kind="lane", requires="heavy", state="finished")
        fleet_job.upsert(self.cfg, "proof", writer="w", kind="lane", requires="heavy", state="queued", after="build")
        self.backdate("proof", 30)
        self.backdate("build", 30, finished_at=True)
        c = self.cands(fleet_job.route(self.cfg, self.snap(["FREE"] * 3)), "proof")
        self.assertIn("no recorded result", c["ci-scratch"]["why_not"][0])
        self.assertNotIn("proof", self.findings("PLACEMENT_OPPORTUNITY"))

    def test_queued_exclusive_job_with_unmet_dependency_reserves_nothing(self):
        fleet_job.upsert(self.cfg, "receipts", state="queued", after="integ")
        c = self.cands(fleet_job.route(self.cfg, self.snap(["HELD", "FREE", "FREE"])), "integ")
        self.assertTrue(c["build-host"]["eligible"])
        self.assertNotIn("would hold up exclusive", c["build-host"]["capacity"])

    def test_job_not_running_on_a_dead_receipt(self):
        fleet_job.upsert(self.cfg, "dead", writer="writer-x", kind="timing", requires="seed-db", state="running", backend="build-host",
                         started_at="2026-01-05T22:00:00-06:00")
        f = fleet_job.route_findings(self.cfg, self.snap(["FREE"] * 3), {})
        self.assertIn("JOB_NOT_RUNNING", [k for k, *_ in f])


class PermissionWait(unittest.TestCase):
    """A writer with a live process and an unanswered permission prompt raises PERMISSION_WAIT (synthetic ps rows)."""

    def test_writer_waiting_on_a_prompt_alerts(self):
        tdir = tmpdir(self)
        tf = os.path.join(tdir, "w.jsonl")
        with open(tf, "w") as f:
            f.write('{"agentName":"fakew","teamName":"t"}\n')
        os.utime(tf, (time.time() - 300, time.time() - 300))
        plog = os.path.join(tdir, "perm.jsonl")
        with open(plog, "w") as f:
            f.write(json.dumps({"at": time.time() - 120, "transcript_path": tf, "cwd": "/nowhere", "tool_name": "Bash",
                                "summary": "docker exec"}) + "\n")
        d = fleet_dir(self, f"- TRANSCRIPT_DIR: {tdir}\n- WRITER: fakew | claude-agent | {tdir} | b\n")
        rows = [{"pid": "4242", "cpu": 0.0, "lstart": "Mon Jan  5 10:00:00 2026", "args": "claude --agent-name fakew x"}]
        out = io.StringIO()
        with mock.patch.object(mon, "ps_table", lambda: rows), \
                mock.patch.object(mon, "run", lambda *a, **k: (1, "", "stubbed")), \
                mock.patch.object(sys, "argv", ["fleetops-monitor.py", d, "--dry-run"]), \
                mock.patch.dict(os.environ, {"FLEETOPS_PERMISSION_LOG": plog}), \
                contextlib.redirect_stdout(out):
            mon.main()
        self.assertIn("PERMISSION_WAIT fakew", out.getvalue())

    def test_no_live_process_means_no_permission_wait(self):
        tdir = tmpdir(self)
        plog = os.path.join(tdir, "perm.jsonl")
        with open(plog, "w") as f:
            f.write(json.dumps({"at": time.time() - 120, "cwd": tdir, "tool_name": "Bash"}) + "\n")
        d = fleet_dir(self, f"- WRITER: fakew | claude-agent | {tdir} | b\n")
        out = io.StringIO()
        with mock.patch.object(mon, "ps_table", lambda: []), \
                mock.patch.object(mon, "run", lambda *a, **k: (1, "", "stubbed")), \
                mock.patch.object(sys, "argv", ["fleetops-monitor.py", d, "--dry-run"]), \
                mock.patch.dict(os.environ, {"FLEETOPS_PERMISSION_LOG": plog}), \
                contextlib.redirect_stdout(out):
            mon.main()
        self.assertNotIn("PERMISSION_WAIT", out.getvalue())


class Setup(unittest.TestCase):
    def run_setup(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = setup.main(list(argv))
        return rc, out.getvalue()

    def test_dry_run_prints_three_agents_and_writes_nothing(self):
        d = fleet_dir(self)
        out_dir = os.path.join(tmpdir(self), "agents")
        rc, text = self.run_setup("launchagents", d, "--label-prefix", "test.fleetops", "--python", sys.executable)
        self.assertEqual(rc, 0)
        for name in ("monitor", "ci", "health"):
            self.assertIn(f"test.fleetops.{name}.plist (dry run; nothing written)", text)
        self.assertFalse(os.path.exists(out_dir))
        self.assertFalse(os.path.exists(os.path.join(d, "bin")))

    def test_writes_plists_with_resolved_python_and_never_loads(self):
        d = fleet_dir(self)
        out_dir = tmpdir(self)
        rc, text = self.run_setup("launchagents", d, "--label-prefix", "test.fleetops", "--python", sys.executable, "--out", out_dir)
        self.assertEqual(rc, 0)
        self.assertIn("Written, not loaded", text)
        expected = {"monitor": ("fleetops-monitor.py", [], 60), "ci": ("ci_verdict.py", ["poll"], 120), "health": ("fleetops-health.py", [], 60)}
        for name, (script, extra, interval) in expected.items():
            with open(os.path.join(out_dir, f"test.fleetops.{name}.plist"), "rb") as f:
                p = plistlib.load(f)
            self.assertEqual(p["Label"], f"test.fleetops.{name}")
            self.assertEqual(p["ProgramArguments"], [os.path.abspath(sys.executable), os.path.join(d, "bin", script), d, *extra])
            self.assertTrue(os.path.isfile(p["ProgramArguments"][1]))
            self.assertEqual(p["StartInterval"], interval)
            self.assertIn(os.path.dirname(os.path.abspath(sys.executable)), p["EnvironmentVariables"]["PATH"].split(":"))
            self.assertTrue(p["StandardOutPath"].startswith(os.path.join(d, "state")))

    def test_python_is_resolved_from_path_at_setup_time(self):
        bindir = tmpdir(self)
        fake = os.path.join(bindir, "python3")
        with open(fake, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(fake, os.stat(fake).st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"PATH": bindir}):
            self.assertEqual(setup.resolve_python(), fake)

    def test_bad_label_prefix_is_refused(self):
        with self.assertRaises(SystemExit):
            setup.plists(fleet_dir(self), "bad prefix", sys.executable)


class PermissionHookIsOptIn(unittest.TestCase):
    def test_setup_prints_the_entry_and_writes_nothing(self):
        d = fleet_dir(self)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(setup.main(["permission-hook", d, "--python", sys.executable]), 0)
        text = out.getvalue()
        entry = json.loads(text[text.index("{"):])
        command = entry["hooks"]["PermissionRequest"][0]["hooks"][0]["command"]
        self.assertTrue(command.endswith(os.path.join(d, "bin", "permission-observe.py")))
        self.assertEqual(sorted(os.listdir(d)), ["assignment.md"])

    def test_no_plugin_registers_the_hook(self):
        registered = [p for p in glob.glob(os.path.join(PLUGINS, "*", "hooks", "*.json"))
                      + glob.glob(os.path.join(PLUGINS, "*", ".claude-plugin", "plugin.json"))
                      if "permission-observe" in Path(p).read_text()]
        self.assertEqual(registered, [])

    def test_hook_only_appends_and_exits_zero(self):
        plog = os.path.join(tmpdir(self), "perm.jsonl")
        payload = {"session_id": "s1", "transcript_path": "/t.jsonl", "cwd": "/w", "tool_name": "Bash", "tool_input": {"command": "ls"}}
        p = subprocess.run([sys.executable, os.path.join(HERE, "permission-observe.py")], input=json.dumps(payload), text=True,
                           capture_output=True, env={**os.environ, "FLEETOPS_PERMISSION_LOG": plog}, timeout=30)
        self.assertEqual((p.returncode, p.stdout), (0, ""))
        with open(plog) as f:
            rec = json.loads(f.read().splitlines()[-1])
        self.assertEqual((rec["session_id"], rec["tool_name"]), ("s1", "Bash"))


def run_monitor(d, rows, cwd_map=None, ps_error=None, *, dry=True, remote_output=None, remote_call=None, monitor=mon):
    def ps():
        if ps_error:
            raise ps_error
        return rows

    def run(cmd, **kwargs):
        if remote_output is not None and kwargs.get("shell") and cmd.startswith("ssh "):
            return 0, remote_output, ""
        return remote_call(cmd, **kwargs) if remote_call else (1, "", "stubbed")

    out = io.StringIO()
    with mock.patch.object(monitor, "ps_table", ps), \
            mock.patch.object(monitor, "cwds", lambda pids: {p: (cwd_map or {}).get(p, "") for p in pids}), \
            mock.patch.object(monitor, "run", run), \
            mock.patch.object(sys, "argv", ["fleetops-monitor.py", d, "--show", *(["--dry-run"] if dry else [])]), \
            mock.patch.dict(os.environ, {"FLEETOPS_PERMISSION_LOG": os.path.join(d, "no-permission-log.jsonl")}), \
            contextlib.redirect_stdout(out):
        monitor.main()
    return out.getvalue()


class PsProbe(unittest.TestCase):
    """A non-UTF-8 byte from ps or lsof must not crash the cycle, and a failed ps probe never means a writer exited."""

    def test_run_decodes_non_utf8_stdout(self):
        rc, out, _ = fc.run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'ok\\xe2\\x80')"])
        self.assertEqual(rc, 0)
        self.assertTrue(out.startswith("ok"))

    def test_run_decodes_non_utf8_stderr(self):
        rc, _, err = fc.run([sys.executable, "-c", "import sys; sys.stderr.buffer.write(b'bad\\xe2'); sys.exit(3)"])
        self.assertEqual(rc, 3)
        self.assertTrue(err.startswith("bad"))

    def test_writer_liveness(self):
        self.assertEqual(mon.writer_liveness(False, None, True), "unknown")
        self.assertEqual(mon.writer_liveness(True, None, True), "exited")
        self.assertEqual(mon.writer_liveness(True, "123", True), "seen")
        self.assertEqual(mon.writer_liveness(True, None, False), "absent")

    def test_monitor_cycle_with_failed_ps_raises_no_writer_exited(self):
        d = fleet_dir(self, f"- WRITER: w1 | claude-agent | {tmpdir(self)} | b\n")
        fc.save_json(os.path.join(fc.Config(d).state_dir, "memory.json"), {"writers": {"w1": {"cpu": [3.0], "ever_seen": True}}, "hosts": {}})
        text = run_monitor(d, [], ps_error=UnicodeDecodeError("utf-8", b"\xe2", 0, 1, "bad byte"))
        self.assertNotIn("WRITER_EXITED", text)
        self.assertIn("probe local:ps error", text)
        self.assertIn("probe writer:w1:process unknown", text)

    def test_writer_seen_before_and_gone_now_is_exited(self):
        d = fleet_dir(self, f"- WRITER: w1 | claude-agent | {tmpdir(self)} | b\n")
        fc.save_json(os.path.join(fc.Config(d).state_dir, "memory.json"), {"writers": {"w1": {"cpu": [3.0], "ever_seen": True}}, "hosts": {}})
        self.assertIn("WRITER_EXITED w1", run_monitor(d, []))


class LocalSingleNodeTestGate(unittest.TestCase):
    """On a heavy-barred LOCAL, one node --test file at concurrency 2 is waived only when assignment.md opts in."""

    def cycle(self, opt_in):
        wt = tmpdir(self)
        d = tmpdir(self)
        with open(os.path.join(d, "assignment.md"), "w") as f:
            f.write(f"- LOCAL: test | yes\n- WRITER: w1 | claude-agent | {wt} | b\n" + ("- LOCAL_SINGLE_NODE_TEST_OK: yes\n" if opt_in else ""))
        rows = [{"pid": "7001", "cpu": 50.0, "lstart": "Mon Jan  5 10:00:00 2026", "args": "node --test --test-concurrency=2 a.test.mjs"}]
        return run_monitor(d, rows, {"7001": wt})

    def test_default_is_local_heavy(self):
        self.assertIn("LOCAL_HEAVY w1 on test", self.cycle(opt_in=False))

    def test_opt_in_waives_one_node_test_file(self):
        self.assertNotIn("LOCAL_HEAVY", self.cycle(opt_in=True))


class RemoteDispatchNotLocalLoad(unittest.TestCase):
    def test_ssh_and_l2_run_wrappers_are_remote_dispatch(self):
        for a in ("ssh 100.0.0.1 cd wt && node --test a.test.mjs",
                  "/usr/bin/ssh -o ConnectTimeout=5 host pytest plugins/",
                  "bash /x/program/bin/l2-run.sh /wt label 'pnpm vitest run'",
                  "/bin/bash /x/bin/l2-run.sh /wt label 'node --test a'",
                  "/bin/zsh -c source /x/snap.sh 2>/dev/null || true && eval 'cd /wt && bash /x/bin/l2-run.sh /wt lbl node --test a.test.mjs'"):
            self.assertTrue(mon.is_remote_dispatch(a), a)

    def test_local_test_commands_are_not_remote_dispatch(self):
        for a in ("node --test --test-concurrency=2 a.test.mjs", "pnpm exec vitest run",
                  "uv run --frozen pytest plugins/ -q", "/bin/zsh -c ssh-keygen; vitest run",
                  "node /x/scripts/not-l2-run.sh-helper.mjs", "claude -p 'Run node --test locally'"):
            self.assertFalse(mon.is_remote_dispatch(a), a)

    def test_monitor_classifies_commands_instead_of_words_in_their_arguments(self):
        wt = tmpdir(self)
        d = tmpdir(self)
        Path(d, "assignment.md").write_text(f"- LOCAL: test | yes\n- WRITER: w1 | codex | {wt} | b\n")
        reads = [
            "workflow-memory query --query 'vitest pytest node --test'",
            "rg 'vitest' plugins/", "grep -l 'pytest' docs", "gh pr list --search 'turbo run'",
            "codex exec 'run pnpm test and then playwright test'",
            "/bin/zsh -lc cd /repo && workflow-memory query --query 'pytest && vitest run'",
            "/bin/sh -c 'rg vitest . && gh pr list --search pytest'",
            '/bin/sh -c memory-tool query --query="look for (node --test && pytest)"',
            '/bin/sh -c printf "%s" "vitest run; pytest"',
            "/bin/sh -c cat <<'EOF'\nexample && pytest\nEOF",
            "/bin/sh -c cat <<-EOF\n\tvitest run\n\tEOF",
            "/bin/sh -c echo script # later; pytest",
            "python3 -c 'print(\"pytest\")'",
        ]
        runners = [
            "node --test a.test.mjs", "vitest run", "pytest plugins/", "uv run --frozen pytest plugins/",
            "npm --prefix tools/vibe-workers test", "pnpm --filter app test:unit", "pnpm exec vitest run",
            "turbo run typecheck", "pnpm turbo run typecheck", "playwright test", "dagger call test",
            "node node_modules/playwright/cli.js test",
            "python -m pytest plugins/", "/usr/bin/python3.13 -I -W ignore -m pytest",
            "/bin/sh -c cat <<'EOF'\nexample && vitest run\nEOF\npython -m pytest",
            "/bin/zsh -lc 'cd /repo && pytest plugins/'", "/bin/sh -c cd /repo && node --test a.test.mjs",
        ]
        for args in reads:
            self.assertFalse(mon.test_process(args), args)
        for args in runners:
            self.assertTrue(mon.test_process(args), args)
        rows = [{"pid": str(30 + i), "cpu": 1.0, "lstart": "Mon Nov 30 11:18:22 2026", "args": args}
                for i, args in enumerate(reads + runners)]
        out = run_monitor(d, rows, {row["pid"]: wt for row in rows})
        self.assertIn(f"{len(runners)} test/build process", out)

    def test_monitor_cycle_ignores_l2_run_wrapper_but_flags_local_vitest(self):
        wt = tmpdir(self)
        d = tmpdir(self)
        with open(os.path.join(d, "assignment.md"), "w") as f:
            f.write(f"- LOCAL: test | yes\n- WRITER: w1 | claude-agent | {wt} | b | x\n")
        stamp = "Mon Nov 30 11:18:22 2026"
        rows = [{"pid": "11", "cpu": 1.0, "lstart": stamp, "args": "bash /x/bin/l2-run.sh /wt lbl pnpm vitest run"},
                {"pid": "12", "cpu": 1.0, "lstart": stamp, "args": "ssh host cd wt && node --test a.test.mjs"},
                {"pid": "13", "cpu": 1.0, "lstart": stamp, "args": "pnpm exec vitest run"}]
        out = run_monitor(d, rows, {p: wt for p in ("11", "12", "13")})
        self.assertIn("LOCAL_HEAVY", out)
        self.assertIn("1 test/build process", out)

    def test_cloud_dispatch_prompt_with_test_command_is_not_local_heavy(self):
        wt = tmpdir(self)
        d = tmpdir(self)
        Path(d, "assignment.md").write_text(f"- LOCAL: test | yes\n- WRITER: w1 | claude-agent | {wt} | b\n")
        command = 'claude -p "Call RemoteTrigger exactly once with this complete tool input: { \"prompt\": \"Run node --test a.test.mjs\" }"'
        for args in (command, command.replace('"Call', 'Call', 1), f"/usr/local/bin/{command}"):
            with self.subTest(args=args):
                self.assertTrue(mon.is_remote_dispatch(args))
                rows = [{"pid": "11", "cpu": 1.0, "lstart": "Mon Nov 30 11:18:22 2026", "args": args}]
                self.assertNotIn("LOCAL_HEAVY", run_monitor(d, rows, {"11": wt}))


class MissingWriterJobs(unittest.TestCase):
    def test_live_assignment_writer_gets_the_grace_period_and_any_job_resolves_the_alert(self):
        d = fleet_dir(self, f"- WRITER: w1 | claude-agent | {tmpdir(self)} | b\n")
        cfg = fc.Config(d)
        row = {"pid": "11", "cpu": 1.0, "lstart": "Mon Nov 30 11:18:22 2026", "args": "claude --agent-name w1"}
        fleet_job.upsert(cfg, "other/source", writer="other", state="declared")
        start = time.time()
        for seconds, expected in ((0, False), (599, False), (600, True)):
            with self.subTest(seconds=seconds), mock.patch.object(mon.time, "time", return_value=start + seconds):
                self.assertEqual("WRITER_WITHOUT_JOBS w1" in run_monitor(d, [row], dry=False), expected)
        fleet_job.upsert(cfg, "w1/source", writer="w1", state="finished")
        self.assertNotIn("WRITER_WITHOUT_JOBS w1", run_monitor(d, [row], dry=False))
        aid = fc.Alerts.alert_id("WRITER_WITHOUT_JOBS", "w1")
        self.assertEqual(fc.Alerts(cfg).state[aid]["state"], "resolved")

    def test_live_board_writer_has_its_own_clock_after_replacing_the_process(self):
        program = tmpdir(self)
        wt = tmpdir(self)
        d = fleet_dir(self, f"- PROGRAM_DIR: {program}\n")
        board = Path(program, "board.json")
        board.write_text(json.dumps({"writers": {"w1": {"runtime": "codex", "worktree": wt}}}))
        row = {"pid": "11", "cpu": 1.0, "lstart": "Mon Nov 30 11:18:22 2026", "args": "codex exec"}
        start = time.time()
        for seconds, pid, expected in ((0, "11", False), (601, "12", False), (1201, "12", True)):
            with self.subTest(seconds=seconds), mock.patch.object(mon.time, "time", return_value=start + seconds):
                row["pid"] = pid
                self.assertEqual("WRITER_WITHOUT_JOBS w1" in run_monitor(d, [row], {pid: wt}, dry=False), expected)
        self.assertNotIn("WRITER_WITHOUT_JOBS w1", run_monitor(d, [], dry=False))


class RemoteWriterTurns(unittest.TestCase):
    def fixture(self):
        program = Path(tmpdir(self))
        d = fleet_dir(self, f"- PROGRAM_DIR: {program}\n")
        sessions = program / "sessions"
        sessions.mkdir()
        writers = {}
        for writer in ["remote-one", "remote-two"]:
            writers[writer] = {"runtime": "codex", "where": "remote", "worktree": "/worktrees/" + writer}
            (sessions / (writer + ".remote.json")).write_text(json.dumps({"host": "remote-fixture", "stateDir": "/state"}))
        (program / "board.json").write_text(json.dumps({"writers": writers}))
        return d

    def test_remote_completion_inbox_and_worktree_use_the_owning_route(self):
        d = self.fixture()
        calls = []

        def remote(cmd, **kwargs):
            calls.append(cmd)
            self.assertLessEqual(kwargs["timeout"], 30)
            if cmd[0] == "ssh":
                self.assertIn("remote-fixture", cmd)
                self.assertIn("git -C /worktrees/remote-", cmd[-1])
                return 0, '{"turns":[{"turnId":"old"},{"turnId":"turn-id"}]}\nFLEETOPS_WORKTREE\naabbccd 123\n M some.txt\0', ""
            name = cmd[6]
            self.assertEqual(cmd[3:6], ["remote", "session", "last"])
            status = "completed" if name == "remote-one" else "inProgress"
            return 0, f"{name} {status} - -\n--- turn old completed\nOlder assistant output", ""

        with mock.patch.object(mon, "worktree_activity", side_effect=AssertionError("remote worktree probed locally")), \
                mock.patch.object(mon, "codex_turn_state", side_effect=AssertionError("remote Codex state probed locally")):
            output = run_monitor(d, [], remote_call=remote)
        self.assertEqual(len(calls), 4)
        self.assertIn("TURN_COMPLETED remote-one turn turn-id", output)
        self.assertIn("writer:remote-one:worktree ok: {'head': 'aabbccd'", output)
        self.assertIn("'status': 'inProgress'", output)
        self.assertNotIn("WRITER_EXITED", output)

    def test_unreachable_host_has_one_finding_and_skips_other_writers_on_that_route(self):
        d = self.fixture()
        remote = mock.Mock(return_value=(255, "", "connection failed"))
        output = run_monitor(d, [], remote_call=remote)
        self.assertEqual(remote.call_count, 1)
        self.assertEqual(output.count("PROBE_FAILED host:remote host"), 1)
        self.assertNotIn("WRITER_EXITED", output)
        self.assertNotIn("TURN_COMPLETED", output)


    def test_copied_monitor_resolves_the_active_plugin_after_update(self):
        d = self.fixture()
        copied = load_script(os.path.join(setup.install_scripts(d), "fleetops-monitor.py"))
        root = Path(tmpdir(self))
        current = root / "new"
        script = current / "skills/fleet-orchestrator/scripts/fleet.sh"
        script.parent.mkdir(parents=True)
        script.write_text("#!/bin/sh\n")
        status_calls = []

        def remote(cmd, **kwargs):
            if cmd[0] == "codex":
                self.assertEqual(cmd, ["codex", "plugin", "list", "--json"])
                return 0, json.dumps({"installed": [
                    {"name": "vibe", "installed": True, "enabled": True, "source": {"path": str(root / "removed")}},
                    {"name": "vibe", "installed": True, "enabled": True, "source": {"path": str(current)}},
                ]}), ""
            if cmd[0] == "ssh":
                return 0, '{"turns":[{"turnId":"turn-id"}]}', ""
            self.assertEqual(cmd[:2], ["bash", str(script)])
            status_calls.append(cmd[6])
            return 0, f"{cmd[6]} completed - -", ""

        output = run_monitor(d, [], remote_call=remote, monitor=copied)
        self.assertEqual(status_calls, ["remote-one", "remote-two"])
        self.assertIn("TURN_COMPLETED remote-one turn turn-id", output)

    def test_reader_timeout_missing_script_and_failed_cli_are_writer_gaps(self):
        d = self.fixture()
        for code in (None, 124, 127):
            with self.subTest(code=code):
                def remote(cmd, **kwargs):
                    if cmd[0] == "ssh":
                        return 0, '{"turns":[{"turnId":"turn-id"}]}', ""
                    if cmd[6] == "remote-one":
                        return code, "", "fixture status reader failure"
                    return 0, "remote-two completed - -", ""

                output = run_monitor(d, [], remote_call=remote)
                self.assertIn("writer:remote-one:turn gap", output)
                self.assertIn("TURN_COMPLETED remote-two turn turn-id", output)
                self.assertNotIn("PROBE_FAILED host:", output)
        copied = load_script(os.path.join(setup.install_scripts(d), "fleetops-monitor.py"))
        output = run_monitor(d, [], monitor=copied, remote_call=lambda cmd, **kwargs:
                             (0, '{"turns":[{"turnId":"turn-id"}]}', "") if cmd[0] == "ssh" else (127, "", "missing"))
        self.assertIn("writer:remote-one:turn gap", output)
        self.assertIn("writer:remote-two:turn gap", output)
        self.assertNotIn("PROBE_FAILED host:", output)


class CompletedCodexTurn(unittest.TestCase):
    def test_codex_turn_liveness_and_one_completion_per_turn_without_a_worktree_pid(self):
        program = Path(tmpdir(self))
        d = fleet_dir(self, f"- PROGRAM_DIR: {program}\n- WRITER: w1 | codex | {tmpdir(self)} | b\n")
        sessions = program / "sessions"
        sessions.mkdir()
        thread = "11111111-2222-4333-8444-555555555555"
        state = sessions / "w1.json"
        codex = Path(tmpdir(self))
        rollouts = codex / "sessions" / "2026" / "12" / "12"
        rollouts.mkdir(parents=True)
        rollout = rollouts / f"rollout-2026-12-12T17-00-00-{thread}.jsonl"

        def event(turn, kind):
            with rollout.open("a") as stream:
                stream.write(json.dumps({"type": "event_msg", "payload": {"type": kind, "turn_id": turn}}) + "\n")

        def launch(turn):
            state.write_text(json.dumps({"threadId": thread, "cwd": str(program),
                                         "turns": [{"turnId": turn, "kind": "turn"}]}))
            event(turn, "task_started")

        with mock.patch.dict(os.environ, {"CODEX_HOME": str(codex)}):
            launch("first")
            for _ in range(2):
                running = run_monitor(d, [], dry=False)
                self.assertIn("'status': 'inProgress'", running)
                self.assertNotIn("WRITER_EXITED", running)
                self.assertNotIn("TURN_COMPLETED", running)
            event("first", "task_complete")
            for _ in range(2):
                completed = run_monitor(d, [], dry=False)
                self.assertIn("WARN   TURN_COMPLETED w1 turn first", completed)
                self.assertNotIn("WRITER_EXITED", completed)
            launch("second")
            event("second", "turn_aborted")
            self.assertNotIn("TURN_COMPLETED", run_monitor(d, [], dry=False))
            launch("third")
            event("third", "task_complete")
            run_monitor(d, [], dry=False)
        alerts = fc.Alerts(fc.Config(d))
        completions = [a for a in alerts.pending() if a["kind"] == "TURN_COMPLETED"]
        self.assertEqual({(a["subject"], a["severity"]) for a in completions},
                         {("w1 turn first", "warn"), ("w1 turn third", "warn")})
        opened = [json.loads(line) for line in Path(alerts.log).read_text().splitlines()]
        self.assertEqual(sum(e["event"] == "open" and e.get("kind") == "TURN_COMPLETED" for e in opened), 2)


class HostStackActivity(unittest.TestCase):
    def test_remote_probe_checks_live_slot_pid_and_running_compose_containers(self):
        directory = Path(tmpdir(self))
        lock = directory / "e2e.lock"
        lock.mkdir()
        pid = lock / "pid"
        pid.write_text(str(os.getpid()))
        docker = directory / "docker"
        docker.write_text("#!/bin/sh\n"
                          '[ "$*" = "ps --filter status=running --filter label=com.docker.compose.project -q" ] || exit 2\n'
                          'if [ -f compose-running ]; then echo container-id; fi\n')
        docker.chmod(0o755)
        cmd = ["sh", "-c", mon.REMOTE.replace("/tmp/cl-e2e.lock", shlex.quote(str(lock))), "probe", "/nonexistent", "0", ""]

        def probe():
            return subprocess.run(cmd, cwd=directory, env={**os.environ, "PATH": f"{directory}:{os.environ['PATH']}"},
                                  capture_output=True, text=True, check=True).stdout

        self.assertIn("BUSY E2E slot held", probe())
        pid.write_text("99999999")
        (directory / "compose-running").touch()
        output = probe()
        self.assertIn("BUSY running Compose project", output)
        self.assertNotIn("BUSY E2E slot held", output)
        (directory / "compose-running").unlink()
        pid.unlink()
        lock.rmdir()
        self.assertNotIn("BUSY", probe())

    def test_e2e_holder_and_compose_project_each_keep_host_busy_for_idle_and_placement(self):
        for reason in ("E2E slot held", "running Compose project"):
            with self.subTest(reason=reason):
                d = fleet_dir(self, "- MACHINE: build-host | host\n- BACKEND: build-host | heavy | machine\n")
                cfg = fc.Config(d)
                start = time.time()
                fleet_job.upsert(cfg, "w1/build", writer="w1", kind="lane", requires="heavy", state="ready", ready_at=fc.now_iso())
                fc.save_json(os.path.join(cfg.state_dir, "memory.json"),
                             {"writers": {}, "hosts": {"build-host": {"idle_since": start - 700}}})
                slots = "LOAD 0.5 0.5 8\nSLOT 1 FREE\nSLOT 2 FREE\nSLOT 3 FREE\n"
                with mock.patch.object(mon.time, "time", return_value=start + 700):
                    busy = run_monitor(d, [], dry=False, remote_output=f"{slots}BUSY {reason}\nEND\n")
                    self.assertIn(reason, busy)
                    self.assertNotIn("HOST_IDLE", busy)
                    self.assertNotIn("PLACEMENT_OPPORTUNITY", busy)
                    idle = run_monitor(d, [], dry=False, remote_output=f"{slots}END\n")
                    self.assertNotIn("HOST_IDLE", idle)
                    self.assertIn("PLACEMENT_OPPORTUNITY w1/build", idle)
                with mock.patch.object(mon.time, "time", return_value=start + 1300):
                    idle = run_monitor(d, [], remote_output=f"{slots}END\n")
                    self.assertIn("HOST_IDLE build-host", idle)


class AckIsNotADisposition(unittest.TestCase):
    """Acknowledging a placement opportunity does not dispose of it: still observed after 2 min, it reopens."""

    def setUp(self):
        self.cfg = fc.Config(fleet_dir(self))

    def ack_then_observe(self, kind, acked_ago_s):
        with fc.Alerts.locked(self.cfg) as a:
            aid = a.observe(kind, "proof", "warn", "eligible now: ci-scratch")
            self.assertTrue(a.ack(aid, "lead"))
            a.state[aid]["acked_at"] = (datetime.now().astimezone() - timedelta(seconds=acked_ago_s)).isoformat()
        with fc.Alerts.locked(self.cfg) as a:
            a.observe(kind, "proof", "warn", "eligible now: ci-scratch")
            return a.state[aid]

    def test_still_observed_opportunity_reopens_and_renotifies(self):
        st = self.ack_then_observe("PLACEMENT_OPPORTUNITY", 180)
        self.assertEqual((st["state"], st["notify_count"]), ("open", 2))
        self.assertIn(st["alert_id"], [p["alert_id"] for p in fc.Alerts(self.cfg).pending()])

    def test_fresh_ack_holds_for_two_minutes(self):
        self.assertEqual(self.ack_then_observe("PLACEMENT_OPPORTUNITY", 30)["state"], "acked")

    def test_ack_of_a_non_obligation_holds(self):
        self.assertEqual(self.ack_then_observe("QUIET_WRITER", 3600)["state"], "acked")

    def test_acked_host_idle_reopens(self):
        self.assertEqual(self.ack_then_observe("HOST_IDLE", 180)["state"], "open")


def backdate(cfg, jid, minutes, *cols):
    when = (datetime.now().astimezone() - timedelta(minutes=minutes)).isoformat(timespec="seconds")
    with closing(fleet_job.db(cfg)) as c:
        for col in ("updated_at", *cols):
            c.execute(f"update jobs set {col}=? where id=?", (when, jid))
        c.commit()


def cli(cfg, *args):
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.object(sys, "argv", ["fleet_job.py", cfg.dir, *args]), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = fleet_job.main()
    return rc, out.getvalue() + err.getvalue()


class JobTemplates(unittest.TestCase):
    """A launched writer's expected jobs are declared from its kind's template, queued after its source head."""

    def setUp(self):
        self.cfg = fc.Config(fleet_dir(self, "- BACKEND: ci-scratch | light,heavy,ci,e2e | ci\n"))

    def states(self):
        return {j["id"]: (j["state"], j["after"], j["requires"]) for j in fleet_job.jobs(self.cfg)}

    def placements(self):
        return [s for k, s, *_ in fleet_job.route_findings(self.cfg, {"observations": []}, {"w": "1"}) if k == "PLACEMENT_OPPORTUNITY"]

    def test_expand_declares_every_job_queued_after_the_source_head(self):
        added, ids = fleet_job.expand(self.cfg, "w", "plugin-change")
        self.assertEqual(added, ids)
        st = self.states()
        self.assertEqual(st["w/source"][0], "declared")
        for step, req in (("changed-tests", "light"), ("full-suite", "heavy"), ("eval-tests", "heavy")):
            self.assertEqual(st[f"w/{step}"], ("queued", "w/source", req))
        self.assertEqual(st["w/ci-run"], ("queued", "w/full-suite", "ci"))
        for jid in ids:
            backdate(self.cfg, jid, 30)
        self.assertEqual(self.placements(), [], "nothing is placed before the writer has a head")
        self.assertTrue(fleet_job.record_source(self.cfg, "w", "abc123"))
        self.assertEqual(self.placements(), [], "the clock starts when the head is recorded")
        for jid in ids:
            backdate(self.cfg, jid, 30)
        backdate(self.cfg, "w/source", 6, "finished_at")
        self.assertEqual(sorted(self.placements()), ["w/changed-tests", "w/eval-tests", "w/full-suite"])
        self.assertEqual({j["head"] for j in fleet_job.jobs(self.cfg)}, {"abc123"})

    def test_expand_again_keeps_recorded_progress(self):
        fleet_job.expand(self.cfg, "w", "plugin-change")
        fleet_job.upsert(self.cfg, "w/changed-tests", state="finished", result="pass")
        added, _ = fleet_job.expand(self.cfg, "w", "plugin-change")
        self.assertEqual(added, [])
        self.assertEqual(self.states()["w/changed-tests"][0], "finished")

    def test_conditional_step_applies_only_when_named(self):
        fleet_job.expand(self.cfg, "a", "application-change")
        fleet_job.expand(self.cfg, "b", "application-change", when=["e2e"])
        st = self.states()
        self.assertEqual((st["a/e2e"][0], st["b/e2e"][0]), ("declared", "queued"))

    def test_unknown_kind_and_missing_round(self):
        rc, out = cli(self.cfg, "expand", "--writer", "w", "--writer-kind", "nope")
        self.assertEqual(rc, 2)
        self.assertIn("unknown writer kind nope", out)
        self.assertFalse(fleet_job.record_source(self.cfg, "never", "abc"))
        self.assertEqual(fleet_job.jobs(self.cfg), [])

    def test_program_templates_override_the_default(self):
        path = os.path.join(self.cfg.dir, "jobs.json")
        with open(path, "w") as f:
            json.dump({"docs": [{"step": "links", "requires": "light"}]}, f)
        with open(os.path.join(self.cfg.dir, "assignment.md"), "a") as f:
            f.write(f"- JOB_TEMPLATES: {path}\n")
        _, ids = fleet_job.expand(fc.Config(self.cfg.dir), "w", "docs")
        self.assertEqual(ids, ["w/source", "w/links"])


class Dispositions(unittest.TestCase):
    """PLACEMENT_OPPORTUNITY and HOST_IDLE stay outstanding until a recorded start or a coded decline."""

    def setUp(self):
        self.cfg = fc.Config(fleet_dir(self))

    def observe(self, kind, subject):
        with fc.Alerts.locked(self.cfg) as a:
            aid = a.observe(kind, subject, "warn", "evidence")
        return aid

    def alert(self, aid):
        return fc.Alerts(self.cfg).state[aid]

    def actions(self):
        with closing(fleet_job.db(self.cfg)) as c:
            return [(r["disposition"], r["kind"], r["code"]) for r in c.execute("select * from actions order by rowid")]

    def test_decline_needs_a_known_code_and_a_reason(self):
        aid = self.observe("HOST_IDLE", "m1")
        for args in (["--code", "BUSY", "--reason", "x"], ["--code", "NO_APPROVED_WORK"], ["--code", "NO_APPROVED_WORK", "--reason", "later"]):
            self.assertEqual(cli(self.cfg, "decline", aid, *args)[0], 2, args)
        self.assertEqual(self.alert(aid)["state"], "open")
        self.assertEqual(cli(self.cfg, "decline", "0000000000", "--code", "WAIT_INPUT", "--reason", "x")[0], 1)
        quiet = self.observe("QUIET_WRITER", "w")
        self.assertEqual(cli(self.cfg, "decline", quiet, "--code", "WAIT_INPUT", "--reason", "x")[0], 1)

    def test_decline_holds_then_reopens(self):
        aid = self.observe("HOST_IDLE", "m1")
        rc, out = cli(self.cfg, "decline", aid, "--code", "NO_APPROVED_WORK", "--reason", "next round has no brief yet", "--by", "lead")
        self.assertEqual(rc, 0, out)
        self.observe("HOST_IDLE", "m1")
        st = self.alert(aid)
        self.assertEqual((st["state"], st["disposition"]["code"]), ("acked", "NO_APPROVED_WORK"))
        self.assertNotIn(aid, [p["alert_id"] for p in fc.Alerts(self.cfg).pending()])
        self.assertEqual(self.actions(), [("declined", "HOST_IDLE", "NO_APPROVED_WORK")])
        with fc.Alerts.locked(self.cfg) as a:
            a.state[aid]["disposition"]["until"] = (datetime.now().astimezone() - timedelta(seconds=1)).isoformat()
        self.observe("HOST_IDLE", "m1")
        st = self.alert(aid)
        self.assertEqual((st["state"], st["notify_count"], "disposition" in st), ("open", 2, False))

    def test_a_start_disposes_its_placement_and_the_idle_host(self):
        place, idle, other = self.observe("PLACEMENT_OPPORTUNITY", "w/full-suite"), self.observe("HOST_IDLE", "m1"), self.observe("HOST_IDLE", "m2")
        rc, out = cli(self.cfg, "started", "--id", "w/full-suite", "--backend", "m1")
        self.assertEqual(rc, 0, out)
        self.assertEqual([self.alert(a)["state"] for a in (place, idle, other)], ["acked", "acked", "open"])
        self.assertEqual(self.alert(idle)["disposition"]["how"], "started")
        self.assertEqual(sorted(self.actions()), [("started", "HOST_IDLE", ""), ("started", "PLACEMENT_OPPORTUNITY", "")])


if __name__ == "__main__":
    unittest.main()
