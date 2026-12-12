"""Monitor, routing, setup and permission-hook tests. No test starts, signals or kills a process it did not spawn.

Run: python3 -m pytest plugins/vibe/skills/fleetops/scripts (or python3 -m unittest discover -s <this dir>)."""
import contextlib
import glob
import importlib.util
import io
import json
import os
import plistlib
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


def run_monitor(d, rows, cwd_map=None, ps_error=None):
    def ps():
        if ps_error:
            raise ps_error
        return rows
    out = io.StringIO()
    with mock.patch.object(mon, "ps_table", ps), \
            mock.patch.object(mon, "cwds", lambda pids: {p: (cwd_map or {}).get(p, "") for p in pids}), \
            mock.patch.object(mon, "run", lambda *a, **k: (1, "", "stubbed")), \
            mock.patch.object(sys, "argv", ["fleetops-monitor.py", d, "--dry-run", "--show"]), \
            mock.patch.dict(os.environ, {"FLEETOPS_PERMISSION_LOG": os.path.join(d, "no-permission-log.jsonl")}), \
            contextlib.redirect_stdout(out):
        mon.main()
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
        for kind in ("QUIET_WRITER", "HOST_IDLE"):
            self.assertEqual(self.ack_then_observe(kind, 3600)["state"], "acked", kind)


if __name__ == "__main__":
    unittest.main()
