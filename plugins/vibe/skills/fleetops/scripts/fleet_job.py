#!/usr/bin/env python3
"""Job records and a computed routing report. Whoever assigns or launches work records it; nobody hand-edits a list.

  fleet_job.py <fleetops dir> declare --id ID --writer W --kind timing|lane|e2e|review|other --requires a,b [--purpose TEXT]
  fleet_job.py <fleetops dir> ready    --id ID --head SHA       (only once the head the job runs on exists)
  fleet_job.py <fleetops dir> queued   --id ID [--after OTHER_ID]  (runnable once OTHER_ID finished with a pass)
  fleet_job.py <fleetops dir> started  --id ID --backend NAME [--run-id RUN]
  fleet_job.py <fleetops dir> finished --id ID [--result pass|fail]
  fleet_job.py <fleetops dir> blocked  --id ID --reason TEXT
  fleet_job.py <fleetops dir> list
  fleet_job.py <fleetops dir> route    ranked eligible backends per ready or queued job, with rejection reasons; a job
                                        whose `after` job has not passed is never eligible and reserves nothing

Backends and capabilities come from assignment.md:
  - BACKEND: name | provides (comma list) | type (local|machine|cloud|ci)
  - EXCEPTION: backend | requirement | reason | observed_at (YYYY-MM-DD HH:MM) | expires_at
An expired exception means the capability is unknown and must be re-probed; it never silently means "no".
"""
import os
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetops_common import Config, load_json, now_iso, parse_iso  # noqa: E402

COLS = ("id", "writer", "kind", "requires", "purpose", "head", "state", "ready_at", "backend", "run_id",
        "started_at", "finished_at", "result", "reason", "after", "updated_at")


def db(cfg):
    c = sqlite3.connect(os.path.join(cfg.state_dir, "jobs.sqlite"))
    c.row_factory = sqlite3.Row
    c.execute(f"create table if not exists jobs ({', '.join(c_ + (' primary key' if c_ == 'id' else '') for c_ in COLS)})")
    return c


def jobs(cfg, states=None):
    with closing(db(cfg)) as c:
        rows = [dict(r) for r in c.execute("select * from jobs order by updated_at")]
    return [r for r in rows if not states or r["state"] in states]


def upsert(cfg, jid, **fields):
    fields["updated_at"] = now_iso()
    with closing(db(cfg)) as c:
        if c.execute("select 1 from jobs where id=?", (jid,)).fetchone():
            c.execute(f"update jobs set {', '.join(f'{k}=?' for k in fields)} where id=?", (*fields.values(), jid))
        else:
            fields["id"] = jid
            c.execute(f"insert into jobs ({', '.join(fields)}) values ({', '.join('?' for _ in fields)})", tuple(fields.values()))
        c.commit()


def backends(cfg):
    out = []
    for line in cfg.all("BACKEND"):
        p = Config.parts(line)
        out.append({"name": p[0], "provides": {x.strip() for x in p[1].split(",") if x.strip()}, "type": p[2] if len(p) > 2 else "machine"})
    return out


def exceptions(cfg):
    out = []
    for line in cfg.all("EXCEPTION"):
        p = Config.parts(line)
        exp = datetime.strptime(p[4], "%Y-%m-%d %H:%M").astimezone().timestamp() if len(p) > 4 and p[4] else None
        out.append({"backend": p[0], "requirement": p[1], "reason": p[2], "observed_at": p[3] if len(p) > 3 else "", "expires": exp})
    return out


def dependency(j, by_id):
    """(waiting_on, since): waiting_on is None once the job's `after` job finished with a pass; since is when it became runnable."""
    since = j["ready_at"] or j["updated_at"]
    p = by_id.get(j["after"]) if j["after"] else None
    if j["after"] and not p:
        waiting_on = f"waiting on {j['after']} (no such job recorded)"
    elif p and p["state"] != "finished":
        waiting_on = f"waiting on {p['id']} ({p['state']})"
    elif p and p["result"] == "fail":
        waiting_on = f"blocked: {p['id']} finished with a failure"
    elif p and p["result"] != "pass":
        waiting_on = f"waiting on {p['id']} (finished with no recorded result; record finished --result pass|fail)"
    else:
        waiting_on = None
    stamps = [t for t in (since, p and p["finished_at"]) if t]
    return waiting_on, (max(stamps, key=parse_iso) if stamps else None)


def route(cfg, snapshot=None):
    snap = snapshot or load_json(os.path.join(cfg.state_dir, "snapshot.json"), {})
    hosts = {o["probe"].split(":", 1)[1]: o for o in snap.get("observations", []) if o["probe"].startswith("host:")}
    by_id = {j["id"]: j for j in jobs(cfg)}
    running = [j for j in by_id.values() if j["state"] == "running"]
    exc = exceptions(cfg)
    report = []
    waiting = [j for j in by_id.values() if j["state"] in ("ready", "queued")]
    deps = {j["id"]: dependency(j, by_id) for j in waiting}
    excl = {}
    for j in waiting:
        if "exclusive" in (j["requires"] or "") and deps[j["id"]][0] is None:
            excl.setdefault("machine", []).append(j["id"])
    for j in waiting:
        req = {x.strip() for x in (j["requires"] or "").split(",") if x.strip()}
        dep_why, since = deps[j["id"]]
        cands = []
        for b in backends(cfg):
            why = [f"lacks {r}" for r in sorted(req - b["provides"]) if r != "exclusive"]
            for e in exc:
                if e["backend"] == b["name"] and (e["requirement"] in req or e["requirement"] == j["kind"]):
                    if e["expires"] and e["expires"] < time.time():
                        why.append(f"UNKNOWN: exception '{e['reason']}' expired, re-probe")
                    else:
                        why.append(f"exception: {e['reason']} (seen {e['observed_at']})")
            cap = "unmeasured"
            if b["type"] == "machine":
                o = hosts.get(b["name"])
                if not o or o["status"] != "ok":
                    cap = "unknown (probe failed)"
                    why.append("capacity unknown")
                else:
                    slots = o["value"]["slots"]
                    free = sum(1 for s in slots if s["state"] == "FREE")
                    held = [s for s in slots if s["state"] in ("HELD", "INITIALIZING", "STALE")]
                    cap = f"{free}/{len(slots)} slots free"
                    if "exclusive" in req and held:
                        why.append(f"exclusive needs the whole machine; {len(held)} slot(s) held")
                    elif free == 0:
                        why.append("no free slot")
                    if "exclusive" in req and any(r["backend"] == b["name"] and r["kind"] == "timing" for r in running):
                        why.append("another timing job is running there")
            elif b["type"] == "local" and "light" not in req and req:
                why.append("heavy-barred for this work")
            conflict = b["type"] == "machine" and "exclusive" not in req and [x for x in excl.get("machine", []) if x != j["id"]]
            if conflict and not why:
                cap += f"; would hold up exclusive {', '.join(conflict)}"
            if dep_why:
                why.insert(0, dep_why)
            cands.append({"backend": b["name"], "eligible": not why, "capacity": cap, "why_not": why, "conflict": bool(conflict)})
        report.append({"job": j, "runnable": dep_why is None, "runnable_since": since, "waiting_on": dep_why,
                       "candidates": sorted(cands, key=lambda c: (not c["eligible"], c.get("conflict", False), c["backend"]))})
    return report


def route_findings(cfg, snapshot, writer_procs):
    """Monitor hook: PLACEMENT_OPPORTUNITY and MISSING_LAUNCH, from the computed route, not from prose."""
    out = []
    snap_hosts = {o["probe"].split(":", 1)[1]: o for o in (snapshot or {}).get("observations", []) if o["probe"].startswith("host:")}
    btype = {b["name"]: b["type"] for b in backends(cfg)}
    for j in jobs(cfg, ("running",)):
        if btype.get(j["backend"]) != "machine" or not j["started_at"]:
            continue
        o = snap_hosts.get(j["backend"])
        if not o or o["status"] != "ok":
            continue
        owners = [s.get("owner", "") for s in o["value"]["slots"] if s["state"] in ("HELD", "INITIALIZING")]
        if (time.time() - parse_iso(j["started_at"])) / 60 >= 3 and not any(j["writer"] in w or j["id"] in w for w in owners):
            out.append(("JOB_NOT_RUNNING", j["id"], "urgent",
                        f"recorded running on {j['backend']} since {j['started_at'][11:16]}, but no {j['backend']} slot holder belongs to {j['writer']} (ended or died: read its status, then record finished/failed)"))
    for r in route(cfg, snapshot):
        j = r["job"]
        if not r["runnable"] or not r["runnable_since"]:
            continue
        mins = (time.time() - parse_iso(r["runnable_since"])) / 60
        elig = [c for c in r["candidates"] if c["eligible"]]
        if elig and mins >= 5:
            out.append(("PLACEMENT_OPPORTUNITY", j["id"], "warn",
                        f"ready {int(mins)} min; eligible now: " + ", ".join(f"{c['backend']} ({c['capacity']})" for c in elig)))
        if mins >= 10 and not writer_procs.get(j["writer"]):
            out.append(("MISSING_LAUNCH", j["id"], "warn", f"ready {int(mins)} min and writer {j['writer']} has no live turn"))
        if not elig:
            unknown = [c for c in r["candidates"] if any(w.startswith("UNKNOWN") for w in c["why_not"])]
            if unknown:
                out.append(("CAPABILITY_RECHECK", j["id"], "info", "; ".join(f"{c['backend']}: {c['why_not'][0]}" for c in unknown)))
    return out


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        print(__doc__)
        return 2
    opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d  # noqa: E731
    cfg, cmd, jid = Config(a[0]), a[1], opt("--id")
    if cmd == "declare":
        upsert(cfg, jid, writer=opt("--writer"), kind=opt("--kind", "other"), requires=opt("--requires", ""),
               purpose=opt("--purpose", ""), state="declared")
    elif cmd == "ready":
        upsert(cfg, jid, state="ready", head=opt("--head"), ready_at=now_iso())
    elif cmd == "queued":
        upsert(cfg, jid, state="queued", after=opt("--after"))
    elif cmd == "started":
        upsert(cfg, jid, state="running", backend=opt("--backend"), run_id=opt("--run-id"), started_at=now_iso())
    elif cmd == "finished":
        upsert(cfg, jid, state="finished", result=opt("--result"), finished_at=now_iso())
    elif cmd == "blocked":
        upsert(cfg, jid, state="blocked", reason=opt("--reason"))
    elif cmd == "list":
        for j in jobs(cfg):
            print(f"{j['id']:28} {j['state']:9} writer={j['writer']} kind={j['kind']} requires=[{j['requires']}] head={j['head'] or '-'} "
                  f"backend={j['backend'] or '-'} run={j['run_id'] or '-'} {j['reason'] or ''}")
    elif cmd == "route":
        for r in route(cfg):
            j = r["job"]
            print(f"{j['id']} ({j['state']}, requires {j['requires']}, head {j['head'] or '-'}{', ' + r['waiting_on'] if r['waiting_on'] else ''})")
            for c in r["candidates"]:
                print(f"  {'ELIGIBLE' if c['eligible'] else 'no      '} {c['backend']:11} {c['capacity']:18} {'; '.join(c['why_not'])}")
    else:
        print(__doc__)
        return 2
    if cmd in ("declare", "ready", "queued", "started", "finished", "blocked"):
        print(f"{jid}: {cmd}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
