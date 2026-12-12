#!/usr/bin/env python3
"""One fleetops monitor cycle. Run by launchd every 60 s:  fleetops-monitor.py <fleetops dir> [--dry-run]

Probes hosts, slots and writers, turns findings into alerts in state/alerts.jsonl, resolves alerts whose condition
is gone, re-notifies and escalates unacknowledged urgent alerts, and writes state/heartbeat.json and
state/snapshot.json. Read-only toward the fleet: it never starts, stops or steers anything.
"""
import json
import os
import re
import sys
import time
from datetime import datetime
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fleet_job  # noqa: E402
from fleetops_common import (Alerts, Config, Lock, ProbeGap, human, load_json, notify_operator, now_iso, probe,  # noqa: E402
                             run, save_json)

TEST_RE = re.compile(r"vitest|node --test|jest|pytest|playwright test|turbo run|tsgo|dagger call")

REMOTE = r'''
set +e
L="$1"; S="$2"; E="$3"
echo "LOAD $(sysctl -n vm.loadavg | awk '{print $2, $3}') $(sysctl -n hw.ncpu)"
n=1
while [ "$n" -le "$S" ]; do
  d="$L/heavy-$n.lock"
  if [ ! -d "$d" ]; then echo "SLOT $n FREE"
  elif [ ! -s "$d/pid" ]; then echo "SLOT $n INITIALIZING"
  else p=$(cat "$d/pid")
    if ps -p "$p" >/dev/null 2>&1; then
      o=$(ps -o args= -p "$p" | grep -oE 'heavy [A-Za-z0-9._-]+' | head -1 | cut -d' ' -f2)
      echo "SLOT $n HELD $p $(ps -o etime= -p "$p" | tr -d ' ') ${o:-unknown}"
    else echo "SLOT $n STALE $p"; fi
  fi
  n=$((n+1))
done
if [ -n "$E" ]; then echo "E2E $(pgrep -f "$E" | wc -l | tr -d ' ')"; fi
echo END
'''


MONITOR_KINDS = {"LOCAL_HEAVY", "UNBOUNDED_TESTS", "STALE_LOCK", "TIMING_OVERLAP", "HOST_IDLE", "WRITER_EXITED", "QUIET_WRITER",
                 "PROBE_FAILED", "PLACEMENT_OPPORTUNITY", "MISSING_LAUNCH", "CAPABILITY_RECHECK", "NEW_CLAUDE", "JOB_NOT_RUNNING",
                 "PERMISSION_WAIT"}


def born(path):
    """Creation time where the platform records it (macOS), else the last change time."""
    st = os.stat(path)
    return getattr(st, "st_birthtime", st.st_ctime)


def noself(pattern):
    return "|".join(p[:-1] + "[" + p[-1] + "]" if p else p for p in pattern.split("|"))


def probe_remote(cfg, name, host, e2e):
    locks = next((Config.parts(row) for row in cfg.all("LOCKS") if Config.parts(row)[0] == name), None)
    ldir, slots = (locks[1], locks[2]) if locks else ("/nonexistent", "0")

    def fn():
        cmd = f"ssh -o BatchMode=yes -o ConnectTimeout=8 {host} 'sh -s -- {ldir} {slots} \"{noself(e2e) if e2e else ''}\"' <<'EOF'\n{REMOTE}\nEOF"
        rc, out, err = run(cmd, timeout=25, shell=True)
        if rc != 0 or "END" not in out:
            raise RuntimeError(f"ssh rc={rc} {err.strip()[:200]}")
        v: dict[str, Any] = {"slots": []}
        for line in out.splitlines():
            f = line.split()
            if not f:
                continue
            if f[0] == "LOAD":
                v["load1"], v["load5"], v["cpus"] = float(f[1]), float(f[2]), int(f[3])
            elif f[0] == "SLOT":
                s: dict[str, Any] = {"slot": int(f[1]), "state": f[2]}
                if f[2] == "HELD":
                    s.update(pid=f[3], etime=f[4], owner=f[5])
                elif f[2] == "STALE":
                    s.update(pid=f[3])
                v["slots"].append(s)
            elif f[0] == "E2E":
                v["e2e"] = int(f[1])
        return v
    return probe(f"host:{name}", fn)


def ps_table():
    rc, out, err = run(["ps", "-Ao", "pid=,pcpu=,lstart=,args="], timeout=10)
    if rc != 0:
        raise RuntimeError(f"ps rc={rc} {err[:200]}")
    rows = []
    for line in out.splitlines():
        m = re.match(r"\s*(\d+)\s+([\d.]+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$", line)
        if m:
            rows.append({"pid": m.group(1), "cpu": float(m.group(2)), "lstart": m.group(3), "args": m.group(4)})
    return rows


def cwds(pids):
    if not pids:
        return {}
    rc, out, _ = run(["lsof", "-a", "-p", ",".join(pids), "-d", "cwd", "-Fpn"], timeout=15)
    res, cur = {}, None
    for line in out.splitlines():
        if line.startswith("p"):
            cur = line[1:]
        elif line.startswith("n") and cur:
            res[cur] = line[1:]
    return res


def worktree_activity(wt):
    if not os.path.isdir(wt):
        raise ProbeGap(f"worktree missing: {wt}")
    rc, out, err = run(["git", "-C", wt, "status", "--porcelain=v1", "-z"], timeout=20)
    if rc != 0:
        raise RuntimeError(f"git status rc={rc} {err.strip()[:200]}")
    entries, paths = out.split("\0"), []
    i = 0
    while i < len(entries):
        e = entries[i]
        if len(e) > 3:
            paths.append(e[3:])
            if e[0] in "RC":
                i += 1
        i += 1
    newest = 0.0
    for p in paths:
        fp = os.path.join(wt, p)
        if os.path.exists(fp):
            newest = max(newest, os.path.getmtime(fp))
    rc2, head, _ = run(["git", "-C", wt, "log", "-1", "--format=%h %ct"], timeout=10)
    h, ct = (head.split() + ["", "0"])[:2]
    newest = max(newest, float(ct or 0))
    return {"head": h, "dirty": len(paths), "edit_age_min": round((time.time() - newest) / 60, 1) if newest else None}


def transcript_for(tdir, name):
    if not tdir or not os.path.isdir(tdir):
        raise ProbeGap("no TRANSCRIPT_DIR")
    files = sorted((os.path.join(tdir, f) for f in os.listdir(tdir) if f.endswith(".jsonl")),
                   key=os.path.getmtime, reverse=True)[:80]
    needle = f'"agentName":"{name}"'
    for f in files:
        with open(f, "rb") as fh:
            if needle.encode() in fh.read(8000):
                return {"path": f, "age_min": round((time.time() - os.path.getmtime(f)) / 60, 1)}
    raise ProbeGap(f"no transcript with agentName {name} among the newest 80")


def allowed_single_node_test(procs):
    """One `node --test` file at concurrency 2 (its zsh wrapper and child workers) is the heavy-barred carve-out."""
    if any(re.search(r"vitest|tsgo|turbo run|playwright|--test-concurrency=0", p["args"]) for p in procs):
        return False
    if any("--test-concurrency=2" not in p["args"] for p in procs):
        return False
    mains = [p for p in procs if re.match(r"(\S*/)?node --test( |$)", p["args"])]
    return len(mains) <= 1


REMOTE_DISPATCH_RE = re.compile(r"^(?:\S*/)?ssh\s|(?:^|[\s/'\"])l2-run\.sh(?:\s|['\"]|$)")


def is_remote_dispatch(args):
    """An ssh client, the l2-run.sh wrapper or a shell -c wrapper that calls it holds the remote test command in its argv; it is not local load."""
    return bool(REMOTE_DISPATCH_RE.search(args.strip()))


def writer_liveness(ps_ok, pid, ever_seen):
    """seen | exited | absent | unknown. A failed ps probe makes liveness unknown, never exited."""
    if not ps_ok:
        return "unknown"
    if pid:
        return "seen"
    return "exited" if ever_seen else "absent"


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    dry = "--dry-run" in sys.argv
    cfg = Config(args[0] if args else os.environ.get("FLEETOPS_DIR", "."))
    lock = Lock(os.path.join(cfg.state_dir, "monitor.lock"))
    if not lock.try_acquire():
        lock.release()
        print("previous cycle still running; skipped")
        return
    try:
        cycle(cfg, dry)
    finally:
        lock.release()


def cycle(cfg, dry):
    t0 = time.time()
    hb_path = os.path.join(cfg.state_dir, "heartbeat.json")
    hb: dict[str, Any] = load_json(hb_path, {"cycle": 0})
    memo = load_json(os.path.join(cfg.state_dir, "memory.json"), {"writers": {}, "hosts": {}})
    obs, found = [], []

    def find(kind, subject, severity, evidence):
        found.append((kind, subject, severity, evidence))

    # local
    local = Config.parts(cfg.one("LOCAL") or "local | no | ")
    pst = probe("local:ps", ps_table)
    obs.append(pst)
    rows = pst["value"] or []
    load1, load5, _ = os.getloadavg()
    writers = [Config.parts(w) for w in cfg.all("WRITER")]
    wts = {w[0]: Config.path(w[2]) for w in writers if len(w) > 2}
    tests = [r for r in rows if TEST_RE.search(r["args"]) and "fleetops" not in r["args"] and not is_remote_dispatch(r["args"])]
    tcwd = probe("local:test-cwds", lambda: cwds([r["pid"] for r in tests]))
    obs.append(tcwd)
    owned = {}
    for r in tests:
        c = (tcwd["value"] or {}).get(r["pid"], "")
        for wname, wt in wts.items():
            if wt and c.startswith(wt):
                owned.setdefault(wname, []).append(r)
    obs.append({"probe": "local:load", "observed_at": now_iso(), "status": "ok",
                "value": {"load1": round(load1, 2), "load5": round(load5, 2), "cpus": os.cpu_count(), "heavy_barred": local[1] == "yes",
                          "program_test_procs": {k: len(v) for k, v in owned.items()}}, "error": None})
    if local[1] == "yes":
        for wname, procs in owned.items():
            if (cfg.one("LOCAL_SINGLE_NODE_TEST_OK") or "no").strip().lower() == "yes" and allowed_single_node_test(procs):
                continue
            find("LOCAL_HEAVY", f"{wname} on {local[0]}", "warn",
                 f"{len(procs)} test/build process(es) in {wname}'s worktree on heavy-barred {local[0]}: "
                 + "; ".join(p["args"][:90] for p in procs[:2]))
    for wname, procs in owned.items():
        if any("--test-concurrency=0" in p["args"] for p in procs):
            find("UNBOUNDED_TESTS", wname, "warn", "node --test with --test-concurrency=0")

    # remote hosts
    timing_re = re.compile(cfg.one("TIMING_OWNER_REGEX") or r"receipt|timing|timed|db-gate|calibration|baseline")
    idle_min = float(cfg.one("IDLE_MINUTES") or 10)
    for m in cfg.all("MACHINE"):
        p = Config.parts(m)
        name, host, e2e = p[0], p[1], (p[2] if len(p) > 2 else "")
        o = probe_remote(cfg, name, host, e2e)
        obs.append(o)
        if o["status"] != "ok":
            continue
        v = o["value"]
        held = [s for s in v["slots"] if s["state"] == "HELD"]
        for s in v["slots"]:
            if s["state"] == "STALE":
                find("STALE_LOCK", f"{name} heavy-{s['slot']}", "warn", f"lock pid {s.get('pid')} is dead; not a holder")
        timing = [s for s in held if timing_re.search(s.get("owner", ""))]
        others = [s["owner"] for s in held if timing and s.get("owner") != timing[0].get("owner")]
        if timing and (others or v.get("e2e", 0) > 0):
            find("TIMING_OVERLAP", f"{name} {timing[0]['owner']}", "urgent",
                 f"timing run {timing[0]['owner']} shares {name} with {others or ''} e2e={v.get('e2e', 0)}")
        hm = memo["hosts"].setdefault(name, {})
        if v["slots"] and not held:
            hm.setdefault("idle_since", time.time())
            mins = (time.time() - hm["idle_since"]) / 60
            if mins >= idle_min:
                find("HOST_IDLE", name, "warn", f"all {len(v['slots'])} heavy slots free for {int(mins)} min")
        else:
            hm.pop("idle_since", None)

    # writers
    tdir = Config.path(cfg.one("TRANSCRIPT_DIR"))
    preq = []
    pq_path = os.environ.get("FLEETOPS_PERMISSION_LOG") or os.path.expanduser("~/.local/state/fleetops/permission-requests.jsonl")
    if os.path.exists(pq_path):
        with open(pq_path) as fh:
            plines = fh.read().splitlines()[-500:]
        for line in plines:
            try:
                r_ = json.loads(line)
            except ValueError:
                continue
            if time.time() - (r_.get("at") or 0) < 7200:
                preq.append(r_)
    for w in writers:
        wname, rt, wt = w[0], w[1], Config.path(w[2]) if len(w) > 2 else None
        pid, cpu = None, None
        if rt.startswith("claude-agent"):
            hit = [r for r in rows if re.search(rf"--agent-name {re.escape(wname)}(\s|$)", r["args"])]
            if hit:
                pid, cpu = hit[0]["pid"], hit[0]["cpu"]
        elif wt:
            pat = "codex" if rt.startswith("codex") else "claude --print"
            cands = [r for r in rows if pat in r["args"]]
            cw = cwds([r["pid"] for r in cands]) if cands else {}
            hit = [r for r in cands if cw.get(r["pid"]) == wt]
            if hit:
                pid, cpu = hit[0]["pid"], hit[0]["cpu"]
        act = probe(f"writer:{wname}:worktree", lambda: worktree_activity(wt))
        tr = probe(f"writer:{wname}:transcript", lambda: transcript_for(tdir, wname))
        obs += [act, tr]
        wm = memo["writers"].setdefault(wname, {"cpu": []})
        if pst["status"] == "ok":
            wm["cpu"] = (wm["cpu"] + [cpu if cpu is not None else -1])[-3:]
        obs.append({"probe": f"writer:{wname}:process", "observed_at": now_iso(), "status": "ok" if pst["status"] == "ok" else "unknown",
                    "value": {"pid": pid, "cpu": cpu}, "error": None})
        live = writer_liveness(pst["status"] == "ok", pid, wm.get("ever_seen"))
        if live == "seen":
            wm["ever_seen"] = True
        elif live == "exited":
            find("WRITER_EXITED", wname, "warn", "no live process (turn ended, stopped or crashed); resume it if work remains, or drop its WRITER line")
        tpath = (tr["value"] or {}).get("path") if tr["status"] == "ok" else None
        for r_ in preq:
            mine = (tpath and r_.get("transcript_path") == tpath) or (wt and (r_.get("cwd") or "").startswith(wt))
            if not mine:
                continue
            tp = r_.get("transcript_path") or tpath
            advanced = tp and os.path.exists(tp) and os.path.getmtime(tp) > r_["at"] + 10
            if not advanced and pid:
                find("PERMISSION_WAIT", wname, "urgent",
                     f"waiting on a permission prompt since {human(r_['at'])} for {r_.get('tool_name')}: {r_.get('summary', '')[:120]} (answer it in the writer's pane)")
                break
        quiet_cpu = pid and len(wm["cpu"]) == 3 and all(0 <= c < 1 for c in wm["cpu"])
        e_age = (act["value"] or {}).get("edit_age_min") if act["status"] == "ok" else None
        t_age = (tr["value"] or {}).get("age_min") if tr["status"] == "ok" else None
        if quiet_cpu and e_age is not None and e_age >= 15 and (t_age is None or t_age >= 15):
            find("QUIET_WRITER", wname, "warn",
                 f"cpu<1% over 3 cycles, edits {e_age} min, transcript {t_age if t_age is not None else 'unobserved'} min: inspect its pane or transcript before calling it stalled")

    cut = cfg.one("CLAUDE_CUTOFF")
    if cut:
        def new_claude():
            c = Config.parts(cut)
            t_cut = datetime.strptime(c[0], "%Y-%m-%d %H:%M").astimezone().timestamp()
            team, lead, hits = c[1], (c[2] if len(c) > 2 else ""), []
            if tdir and os.path.isdir(tdir):
                for f in os.listdir(tdir):
                    fp = os.path.join(tdir, f)
                    if f.endswith(".jsonl") and born(fp) > t_cut:
                        with open(fp, "rb") as fh:
                            head = fh.read(8000).decode("utf-8", "replace")
                        if f'"teamName":"{team}"' in head:
                            m = re.search(r'"agentName":"([^"]+)"', head)
                            hits.append(f"teammate {m.group(1) if m else f} at {human(born(fp))}")
                sub = os.path.join(tdir, lead, "subagents")
                if lead and os.path.isdir(sub):
                    for f in os.listdir(sub):
                        if not f.endswith(".jsonl"):
                            continue
                        fp = os.path.join(sub, f)
                        if born(fp) > t_cut:
                            hits.append(f"subagent {f[:-6]} at {human(born(fp))}")
            known = [w for w in wts.values() if w]
            cand = []
            for r in rows:
                if "claude --print" in r["args"] or re.search(r"(^|/)claude -p ", r["args"]):
                    st = datetime.strptime(r["lstart"], "%a %b %d %H:%M:%S %Y").astimezone().timestamp()
                    if st > t_cut and time.time() - st >= 60:
                        cand.append((r, st))
            cw = cwds([r["pid"] for r, _ in cand]) if cand else {}
            root = Config.path(cfg.one("PROGRAM_REPO") or "")
            for r, st in cand:
                c_ = cw.get(r["pid"], "")
                if any(c_.startswith(k) for k in known) or not root or not c_.startswith(root):
                    continue
                hits.append(f"claude --print pid {r['pid']} at {human(st)} (cwd {cw.get(r['pid'], '?')})")
            return hits
        nc = probe("claude:new-launches", new_claude)
        obs.append(nc)
        for h in nc["value"] or []:
            find("NEW_CLAUDE", h.split(" at ")[0], "warn", f"{h}, after the {Config.parts(cut)[0]} ruling that new workers launch as Codex")
    wprocs = {o["probe"].split(":")[1]: (o["value"] or {}).get("pid") for o in obs if o["probe"].endswith(":process")}
    rt = probe("jobs:route", lambda: fleet_job.route_findings(cfg, {"observations": obs}, wprocs))
    obs.append({**rt, "value": len(rt["value"] or [])})
    for f in rt["value"] or []:
        find(*f)
    for o in obs:
        if o["status"] == "error":
            find("PROBE_FAILED", o["probe"], "warn", o["error"])

    if not dry:
        with Alerts.locked(cfg) as alerts:
            seen = {alerts.observe(*f) for f in found}
            alerts.resolve_missing(seen, MONITOR_KINDS)
            alerts.renotify_and_escalate(notifier=lambda t: notify_operator(cfg, t))
            npend = len(alerts.pending())
        save_json(os.path.join(cfg.state_dir, "memory.json"), memo)
        save_json(os.path.join(cfg.state_dir, "snapshot.json"), {"at": now_iso(), "observations": obs})
        hb.update(cycle=hb.get("cycle", 0) + 1, last_cycle_at=now_iso(), duration_s=round(time.time() - t0, 1),
                  failed_probes=[o["probe"] for o in obs if o["status"] == "error"],
                  gaps=[o["probe"] for o in obs if o["status"] == "gap"], open_alerts=npend,
                  slowest=sorted(((o.get("duration_s") or 0, o["probe"]) for o in obs), reverse=True)[:3])
        save_json(hb_path, hb)
    print(f"cycle at {human()} took {time.time() - t0:.1f}s; {len(found)} finding(s)")
    for f in found:
        print(f"  {f[2].upper():6} {f[0]} {f[1]}: {f[3][:160]}")
    for o in obs:
        if o["status"] != "ok" or "--show" in sys.argv:
            print(f"  probe {o['probe']} {o['status']}: {o['error'] or o['value']}")


if __name__ == "__main__":
    main()
