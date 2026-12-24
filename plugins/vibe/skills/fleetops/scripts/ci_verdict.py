#!/usr/bin/env python3
"""Mechanical CI verdicts from each job's log, never from the job badge (continue-on-error hides failures).

  ci_verdict.py <fleetops dir> watch <run_id> [--head SHA] [--expect-node-test-files N [--node-test-jobs REGEX]] [--check-jobs REGEX] [--label TEXT]
  ci_verdict.py <fleetops dir> poll          judge newly completed jobs of watched runs (its own launchd agent, every 120 s)
  ci_verdict.py <fleetops dir> status        watched runs and their per-job verdicts
  ci_verdict.py judge <job log file> [--head SHA] [--expect-node-test-files N] [--check-only]

The repository is CI_REPO (owner/repo) from assignment.md, else the origin remote of PROGRAM_REPO. With neither,
poll raises PROBE_FAILED instead of guessing.
assignment.md CI_AUTO_WATCH: workflow[,workflow] | branch   optional; the branch defaults to PROGRAM_REPO's; runs that exist when first seen are a baseline
and never alert; later runs alert RUN_FAILED only on failure (success is silent).
assignment.md CI_CHECK_ONLY: job name | job name   optional; exact names whose logs need no test summary.

Verdicts: LANE_PASSED, LANE_FAILED, WRONG_HEAD, EVIDENCE_MISSING. Alerts go to the fleetops inbox: LANE_FAILED and
WRONG_HEAD are urgent, EVIDENCE_MISSING is a warning, and each finished run gets one RUN_VERDICT summary.
"""
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetops_common import Alerts, Config, Lock, load_json, now_iso, run, save_json  # noqa: E402

PYTEST_SUMMARY = re.compile(r"^(?:=+ )?(.+?) in [\d.]+s(?: \([\d:]+\))?(?: =+)?$")
PYTEST_FAILED = re.compile(r"(\d+) (?:failed|errors?)\b")
ANSI = re.compile(r"(\x1b|\^\[)\[[0-9;]*m")
TS = re.compile(r"^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?")
REMOTE_REPO = re.compile(r"[:/]([^/:\s]+)/([^/\s]+?)(?:\.git)?/?$")
MERGE_CHECKOUT = re.compile(r"HEAD is now at ([0-9a-f]{7,40}) Merge ([0-9a-f]{40}) into [0-9a-f]{40}")
SETUP_STEPS = re.compile(r"^(Set up job|Complete job|Post .*|Checkout.*|Setup .*|Install dependencies|Fetch .*)$")


def split_lines(text):
    for raw in text.splitlines():
        parts = raw.split("\t", 2)
        if len(parts) == 3:
            step, msg = parts[1], parts[2]
        else:
            step, msg = "", raw
        yield step, ANSI.sub("", TS.sub("", msg.lstrip("﻿")))


def judge(text, head=None, expect_node_test_files=None, check_only=False):
    """check_only: a lint/typecheck lane with no test summary passes on a completed job whose own steps exited 0.
    A pull_request run checks out GitHub's merge commit; either that commit or the head it merges is the expected head."""
    head_seen, merge_seen, reasons, checkout_err = None, None, [], []
    steps, completed = set(), False
    tasks, failed_tasks, tests_failed, node_fail, node_files, exits = [], [], 0, 0, None, []
    summaries = 0
    for step, msg in split_lines(text):
        steps.add(step)
        completed = completed or (step == "Complete job" and "Cleaning up orphan processes" in msg)
        if "checkout" in step.lower() and head_seen is None:
            merge = MERGE_CHECKOUT.search(msg)
            m = re.search(r"git checkout --progress --force ([0-9a-f]{40})", msg) or re.search(r"HEAD is now at ([0-9a-f]{7,40})", msg)
            if merge:
                merge_seen, head_seen = merge.group(1), merge.group(2)
            elif m:
                head_seen = m.group(1)
        if "checkout" in step.lower() and "##[error]" in msg:
            checkout_err.append(msg.split("##[error]", 1)[1][:160])
            continue
        m = re.search(r"Tasks:\s+(\d+) successful, (\d+) total", msg)
        if m:
            tasks.append((int(m.group(1)), int(m.group(2))))
            summaries += 1
        m = re.search(r"^\s*Failed:\s+(\S+)", msg)
        if m:
            failed_tasks.append(m.group(1))
        m = re.search(r"^\s*Tests\s+(\d+) failed", msg)
        if m:
            tests_failed += int(m.group(1))
            summaries += 1
        elif re.search(r"^\s*Tests\s+\d+ passed", msg):
            summaries += 1
        m = PYTEST_SUMMARY.match(msg.strip())
        if m and re.search(r"\d+ (?:passed|failed|errors?|skipped)", m.group(1)):
            summaries += 1
            tests_failed += sum(int(n) for n in PYTEST_FAILED.findall(m.group(1)))
        m = re.search(r"ℹ fail (\d+)", msg)
        if m:
            node_fail += int(m.group(1))
            summaries += 1
        m = re.search(r"\[run-node-tests\] (\d+) file\(s\) on Vitest, (\d+) on node:test", msg)
        if m:
            node_files = int(m.group(2))
        m = re.search(r"##\[error\]Process completed with exit code (\d+)", msg)
        if m and m.group(1) != "0" and "checkout" not in step.lower():
            exits.append(f"{step or 'a step'} exited {m.group(1)}")
    if checkout_err:
        return {"verdict": "EVIDENCE_MISSING", "head": head_seen, "reasons": [f"checkout failed: {checkout_err[-1]}"]}
    if head and head_seen and not any(seen.startswith(head[:len(seen)]) or head.startswith(seen[:len(head)])
                                      for seen in (head_seen, merge_seen) if seen):
        seen = f"merge commit {merge_seen} of {head_seen}" if merge_seen else head_seen
        return {"verdict": "WRONG_HEAD", "head": head_seen, "reasons": [f"checked out {seen}, expected {head}"]}
    reasons += [f"Failed: {t}" for t in failed_tasks]
    reasons += [f"turbo tasks {s}/{t} successful" for s, t in tasks if s < t]
    if tests_failed:
        reasons.append(f"{tests_failed} test(s) failed")
    if node_fail:
        reasons.append(f"node:test fail {node_fail}")
    if expect_node_test_files is not None and node_files is not None and node_files < expect_node_test_files:
        reasons.append(f"node:test files {node_files} < expected {expect_node_test_files}")
    reasons += sorted(set(exits))
    if reasons:
        return {"verdict": "LANE_FAILED", "head": head_seen, "reasons": reasons}
    if summaries == 0:
        work = sorted(st for st in steps if st and not SETUP_STEPS.match(st))
        if check_only and completed and work:
            return {"verdict": "LANE_PASSED", "head": head_seen, "reasons": [], "note": f"check lane: {', '.join(work)} exited 0"}
        return {"verdict": "EVIDENCE_MISSING", "head": head_seen, "reasons": ["no lane summary in the log (turbo Tasks, vitest Tests, node:test or pytest)"]}
    return {"verdict": "LANE_PASSED", "head": head_seen, "reasons": [], "node_test_files": node_files}


def state_path(cfg):
    return os.path.join(cfg.state_dir, "ci.json")


def resolve_repo(cfg):
    """(owner/repo, None) from CI_REPO, else from PROGRAM_REPO's origin remote; (None, why) when neither works."""
    configured = cfg.one("CI_REPO")
    if configured:
        return configured, None
    checkout = Config.path(cfg.one("PROGRAM_REPO") or "")
    if not checkout:
        return None, "no CI_REPO and no PROGRAM_REPO in assignment.md"
    rc, out, err = run(["git", "-C", checkout, "remote", "get-url", "origin"], timeout=10)
    if rc != 0:
        return None, f"no CI_REPO, and git remote get-url origin in {checkout} failed: rc={rc} {err.strip()[:150]}"
    m = REMOTE_REPO.search(out.strip())
    if not m:
        return None, f"no CI_REPO, and origin remote {out.strip()[:150]} names no owner/repo"
    return f"{m.group(1)}/{m.group(2)}", None


def default_branch(cfg):
    """PROGRAM_REPO's configured base (vibe.baseRef), else its origin default branch, else main."""
    checkout = Config.path(cfg.one("PROGRAM_REPO") or "")
    for args in (["config", "--get", "vibe.baseRef"], ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) if checkout else ():
        rc, out, _ = run(["git", "-C", checkout, *args], timeout=10)
        if rc == 0 and out.strip():
            return re.sub(r"^(?:refs/heads/|refs/remotes/origin/|origin/)", "", out.strip())
    return "main"


def auto_watch(cfg, st, repo, found):
    """CI_AUTO_WATCH: workflow[,workflow] | branch. Newest runs are judged by job conclusions (badge mode)."""
    for line in cfg.all("CI_AUTO_WATCH"):
        p = Config.parts(line)
        for wf in [w.strip() for w in p[0].split(",") if w.strip()]:
            rc, out, err = run(["gh", "run", "list", "--repo", repo, "--workflow", wf, "--branch", p[1] if len(p) > 1 else default_branch(cfg),
                                "--limit", "2", "--json", "databaseId,headSha", "--jq", '.[]|"\\(.databaseId) \\(.headSha)"'], timeout=30)
            if rc != 0:
                found.append(("PROBE_FAILED", f"ci auto-watch {wf}", "warn", f"gh run list rc={rc} {err.strip()[:150]}"))
                continue
            base = st.setdefault("auto_baseline", {})
            ids = [row.split() for row in out.split("\n") if row.strip()]
            if wf not in base:
                base[wf] = [rid for rid, _ in ids]
                continue
            for rid, sha in ids:
                if rid not in base[wf]:
                    st["runs"].setdefault(rid, {"head": None, "label": wf, "mode": "badge", "jobs": {}, "added": now_iso(), "sha": sha[:10]})


def poll(cfg, found=None, budget_s=40):
    """Judge newly completed jobs. Returns (state, findings); callers apply findings under Alerts.locked."""
    found = [] if found is None else found
    st = load_json(state_path(cfg), {"runs": {}})
    if not cfg.all("CI_AUTO_WATCH") and all(r.get("done") for r in st["runs"].values()):
        return st, found
    repo, why = resolve_repo(cfg)
    if not repo:
        found.append(("PROBE_FAILED", "ci repo", "warn", why))
        return st, found
    auto_watch(cfg, st, repo, found)
    check_only_jobs = {name for row in cfg.all("CI_CHECK_ONLY") for name in cfg.parts(row)}
    t0 = time.time()
    for rid, r in st["runs"].items():
        if r.get("done"):
            continue
        rc, out, err = run(["gh", "run", "view", rid, "--repo", repo, "--json", "status,conclusion,jobs",
                            "--jq", '"\\(.status) \\(.conclusion) " + ([.jobs[]|"\\(.databaseId)|\\(.status)|\\(.conclusion)|\\(.name)"]|join(";"))'], timeout=30)
        if rc != 0:
            found.append(("PROBE_FAILED", f"ci run {rid}", "warn", f"gh run view rc={rc} {err.strip()[:150]}"))
            continue
        status, conclusion, jobs_s = (out.strip().split(" ", 2) + ["", ""])[:3]
        if r.get("mode") == "badge":
            if status == "completed":
                bad = [j.split("|", 3)[3] for j in jobs_s.split(";") if j and j.split("|", 3)[2] not in ("success", "skipped", "neutral")]
                if conclusion != "success" or bad:
                    found.append(("RUN_FAILED", f"{r['label']} {rid}", "warn",
                                  f"{conclusion} at {r.get('sha')}; failed jobs: {', '.join(bad[:8]) or 'see run'}"))
                r["done"] = now_iso()
            continue
        for j in [x for x in jobs_s.split(";") if x]:
            jid, jst, _conclusion, jname = j.split("|", 3)
            if jst != "completed" or jid in r["jobs"]:
                continue
            if time.time() - t0 > budget_s:
                break
            rc, logtxt, err = run(["gh", "run", "view", "--repo", repo, "--job", jid, "--log"], timeout=120)
            if rc != 0 and "still in progress" in err:
                continue
            exp = r.get("expect_node_test_files") if re.search(r.get("node_test_jobs") or ".*", jname) else None
            chk = jname in check_only_jobs or bool(r.get("check_jobs") and re.search(r["check_jobs"], jname))
            v = judge(logtxt, r.get("head"), exp, check_only=chk) if rc == 0 else \
                {"verdict": "EVIDENCE_MISSING", "head": None, "reasons": [f"log fetch rc={rc} {err.strip()[:120]}"]}
            v.update(name=jname, judged_at=now_iso())
            r["jobs"][jid] = v
            label = f"{r.get('label') or 'run'} {rid} / {jname}"
            if v["verdict"] in ("LANE_FAILED", "WRONG_HEAD"):
                found.append((v["verdict"], label, "urgent", "; ".join(v["reasons"])[:400]))
            elif v["verdict"] == "EVIDENCE_MISSING":
                found.append(("EVIDENCE_MISSING", label, "warn", "; ".join(v["reasons"])[:400]))
        if status == "completed" and all(j.split("|")[0] in r["jobs"] for j in jobs_s.split(";") if j):
            counts = {}
            for v in r["jobs"].values():
                counts[v["verdict"]] = counts.get(v["verdict"], 0) + 1
            sev = "warn" if any(k != "LANE_PASSED" for k in counts) else "info"
            found.append(("RUN_VERDICT", f"{r.get('label') or 'run'} {rid}", sev,
                          ", ".join(f"{k} x{n}" for k, n in sorted(counts.items())) + f" (head {r.get('head') or 'unchecked'})"))
            r["done"] = now_iso()
    save_json(state_path(cfg), st)
    return st, found


def main():
    a = sys.argv[1:]

    def opt(k, d=None):
        return a[a.index(k) + 1] if k in a else d

    if a and a[0] == "judge":
        n = opt("--expect-node-test-files")
        with open(a[1], errors="replace") as f:
            v = judge(f.read(), opt("--head"), int(n) if n else None, "--check-only" in a)
        print(v["verdict"], "; ".join(v["reasons"]), f"(head {v['head']})")
        return 0
    if len(a) < 2:
        print(__doc__)
        return 2
    cfg, cmd = Config(a[0]), a[1]
    if cmd == "watch":
        st = load_json(state_path(cfg), {"runs": {}})
        n = opt("--expect-node-test-files")
        st["runs"][a[2]] = {"head": opt("--head"), "label": opt("--label"), "expect_node_test_files": int(n) if n else None,
                            "node_test_jobs": opt("--node-test-jobs"), "check_jobs": opt("--check-jobs"), "jobs": {}, "added": now_iso()}
        save_json(state_path(cfg), st)
        print(f"watching run {a[2]}")
    elif cmd == "poll":
        lk = Lock(os.path.join(cfg.state_dir, "ci-poll.lock"))
        if not lk.try_acquire():
            print("previous poll still running; skipped")
            return 0
        _, found = poll(cfg)
        with Alerts.locked(cfg) as al:
            for f in found:
                al.observe(*f)
        print(f"ci poll {now_iso()[11:19]}: {len(found)} finding(s)")
        for f in found:
            print(f"  {f[2].upper():6} {f[0]} {f[1]}: {f[3][:150]}")
    elif cmd == "status":
        for rid, r in load_json(state_path(cfg), {"runs": {}})["runs"].items():
            print(f"run {rid} {r.get('label') or ''} head={r.get('head')} {'done' if r.get('done') else 'open'}")
            for v in r["jobs"].values():
                print(f"  {v['verdict']:16} {v['name']}: {'; '.join(v['reasons'])[:140]}")
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
