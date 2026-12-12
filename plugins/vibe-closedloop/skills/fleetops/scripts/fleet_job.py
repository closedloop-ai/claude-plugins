#!/usr/bin/env python3
"""Job records and a computed routing report. Whoever assigns or launches work records it; nobody hand-edits a list.

  fleet_job.py <fleetops dir> declare --id ID --writer W --kind timing|lane|e2e|review|other --requires a,b [--purpose TEXT]
  fleet_job.py <fleetops dir> ready    --id ID --head SHA       (only once the head the job runs on exists)
  fleet_job.py <fleetops dir> queued   --id ID [--after OTHER_ID]  (runnable once OTHER_ID finished with a pass)
  fleet_job.py <fleetops dir> started  --id ID --backend NAME [--run-id RUN]
  fleet_job.py <fleetops dir> finished --id ID [--result pass|fail]
  fleet_job.py <fleetops dir> blocked  --id ID --reason TEXT
  fleet_job.py <fleetops dir> expand   --writer W --writer-kind KIND [--round R] [--when e2e,...]
                                        declares the kind's template jobs as queued after R/source (R defaults to W); a
                                        `when` step applies only when named, else it stays declared. Idempotent.
  fleet_job.py <fleetops dir> source   --round R --head SHA   (R/source passes, so R's queued jobs become runnable)
  fleet_job.py <fleetops dir> decline  ALERT_ID --code CODE --reason TEXT [--by NAME] [--minutes N]
  fleet_job.py <fleetops dir> actions  every start and decline recorded against an alert
  fleet_job.py <fleetops dir> list
  fleet_job.py <fleetops dir> route    ranked eligible backends per ready or queued job, with rejection reasons; a job
                                        whose `after` job has not passed is never eligible and reserves nothing

Backends and capabilities come from assignment.md:
  - BACKEND: name | provides (comma list) | type (local|machine|cloud|ci)
  - EXCEPTION: backend | requirement | reason | observed_at (YYYY-MM-DD HH:MM) | expires_at
An expired exception means the capability is unknown and must be re-probed; it never silently means "no".
Templates: JOB_TEMPLATES (a JSON file) in assignment.md, else templates/job-templates.json.

A PLACEMENT_OPPORTUNITY, MISSING_LAUNCH or HOST_IDLE alert stays outstanding until `started` (its job, or any job on
the idle host) or `decline` disposes of it. A disposition holds for 10 min (decline --minutes N), then the alert
reopens if the monitor still observes it.
"""
import json
import os
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetops_common import Alerts, Config, load_json, now_iso, parse_iso  # noqa: E402

COLS = ("id", "writer", "kind", "requires", "purpose", "head", "state", "ready_at", "backend", "run_id",
        "started_at", "finished_at", "result", "reason", "after", "updated_at")
ACTION_COLS = ("at", "alert_id", "kind", "subject", "disposition", "code", "reason", "actor", "until")
DECLINE_CODES = ("WAIT_INPUT", "EXCLUSIVE_RESERVED", "OPERATOR_HOLD", "ALREADY_COVERED", "CAPACITY_UNKNOWN",
                 "NOT_WORTH_STARTING", "NO_APPROVED_WORK")
NOT_A_REASON = {"ack", "acked", "waiting", "later"}
DISPOSITION_HOLD_S = 600
TEMPLATES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "templates", "job-templates.json")


def db(cfg):
    c = sqlite3.connect(os.path.join(cfg.state_dir, "jobs.sqlite"))
    c.row_factory = sqlite3.Row
    c.execute(f"create table if not exists jobs ({', '.join(c_ + (' primary key' if c_ == 'id' else '') for c_ in COLS)})")
    c.execute(f"create table if not exists actions ({', '.join(ACTION_COLS)})")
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


def host_stack_activity(value: dict) -> list[str]:
    """Give idle detection and placement the same evidence of active E2E work."""
    return value.get("stack_activity") or (["E2E processes active"] if value.get("e2e", 0) > 0 else [])


def route(cfg, snapshot=None, *, records=None):
    snap = snapshot or load_json(os.path.join(cfg.state_dir, "snapshot.json"), {})
    hosts = {o["probe"].split(":", 1)[1]: o for o in snap.get("observations", []) if o["probe"].startswith("host:")}
    by_id = {j["id"]: j for j in (jobs(cfg) if records is None else records)}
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
                    if activity := host_stack_activity(o["value"]):
                        why.extend(activity)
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


def route_findings(cfg, snapshot, writer_procs, *, records=None):
    """Monitor hook: PLACEMENT_OPPORTUNITY and MISSING_LAUNCH, from the computed route, not from prose."""
    out = []
    snap_hosts = {o["probe"].split(":", 1)[1]: o for o in (snapshot or {}).get("observations", []) if o["probe"].startswith("host:")}
    btype = {b["name"]: b["type"] for b in backends(cfg)}
    records = jobs(cfg) if records is None else records
    for j in records:
        if j["state"] != "running" or btype.get(j["backend"]) != "machine" or not j["started_at"]:
            continue
        o = snap_hosts.get(j["backend"])
        if not o or o["status"] != "ok":
            continue
        owners = [s.get("owner", "") for s in o["value"]["slots"] if s["state"] in ("HELD", "INITIALIZING")]
        if (time.time() - parse_iso(j["started_at"])) / 60 >= 3 and not any(j["writer"] in w or j["id"] in w for w in owners):
            out.append(("JOB_NOT_RUNNING", j["id"], "urgent",
                        f"recorded running on {j['backend']} since {j['started_at'][11:16]}, but no {j['backend']} slot holder belongs to {j['writer']} (ended or died: read its status, then record finished/failed)"))
    for r in route(cfg, snapshot, records=records):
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


def templates(cfg):
    path = Config.path(cfg.one("JOB_TEMPLATES")) or TEMPLATES
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise ValueError(f"job templates unreadable at {path} ({e}); set JOB_TEMPLATES in assignment.md") from e


def expand(cfg, writer, writer_kind, rnd=None, when=()):
    """Declare a writer's expected jobs from its kind's template in one transaction; rows that exist are kept as they are."""
    steps = templates(cfg).get(writer_kind)
    if steps is None:
        raise ValueError(f"unknown writer kind {writer_kind}; known: {', '.join(sorted(templates(cfg)))}")
    rnd, now = rnd or writer, now_iso()
    anchor = f"{rnd}/source"
    rows = [{"id": anchor, "writer": writer, "kind": "source", "requires": "", "state": "declared", "updated_at": now,
             "purpose": f"{writer_kind} source head; record it with: fleet_job.py source --round {rnd} --head SHA"}]
    for s in steps:
        rows.append({"id": f"{rnd}/{s['step']}", "writer": writer, "kind": s.get("kind", "lane"), "requires": s.get("requires", ""),
                     "purpose": s.get("purpose", ""), "state": "queued" if s.get("when") in (None, *when) else "declared",
                     "after": f"{rnd}/{s['after']}" if s.get("after") else anchor, "updated_at": now})
    added = []
    with closing(db(cfg)) as c:
        for r in rows:
            if c.execute(f"insert or ignore into jobs ({', '.join(r)}) values ({', '.join('?' for _ in r)})", tuple(r.values())).rowcount:
                added.append(r["id"])
        c.commit()
    return added, [r["id"] for r in rows]


def record_source(cfg, rnd, head):
    """Pass R/source on HEAD and set HEAD on R's waiting jobs; False when R was never expanded."""
    anchor, now = f"{rnd}/source", now_iso()
    with closing(db(cfg)) as c:
        if not c.execute("select 1 from jobs where id=?", (anchor,)).fetchone():
            return False
        c.execute("update jobs set state='finished', result='pass', head=?, finished_at=?, updated_at=? where id=?", (head, now, now, anchor))
        c.execute("update jobs set head=?, updated_at=? where substr(id, 1, ?)=? and state in ('queued', 'declared') and id<>?",
                  (head, now, len(rnd) + 1, f"{rnd}/", anchor))
        c.commit()
    return True


def record_action(cfg, alert, disposition, actor, until, code="", reason=""):
    row = {"at": now_iso(), "alert_id": alert["alert_id"], "kind": alert["kind"], "subject": alert["subject"],
           "disposition": disposition, "code": code, "reason": reason, "actor": actor, "until": until}
    with closing(db(cfg)) as c:
        c.execute(f"insert into actions ({', '.join(row)}) values ({', '.join('?' for _ in row)})", tuple(row.values()))
        c.commit()


def decline(cfg, aid, code, reason, actor, minutes):
    """Dispose of an open obligation with a reason code; None when ALERT_ID is not an outstanding obligation."""
    with Alerts.locked(cfg) as al:
        a = al.state.get(aid)
        if not a or a["state"] not in ("open", "acked") or a["kind"] not in Alerts.OBLIGATIONS:
            return None
        d = al.dispose(aid, "declined", actor, minutes * 60, code=code, reason=reason)
    record_action(cfg, a, "declined", actor, d["until"], code, reason)
    return a


def dispose_started(cfg, jid, backend, actor):
    """A recorded start closes its job's placement alerts and the idle alert of the host it started on."""
    hits = []
    with Alerts.locked(cfg) as al:
        for aid, a in list(al.state.items()):
            if a["state"] in ("open", "acked") and ((a["kind"] in ("PLACEMENT_OPPORTUNITY", "MISSING_LAUNCH") and a["subject"] == jid)
                                                    or (a["kind"] == "HOST_IDLE" and backend and a["subject"] == backend)):
                hits.append((a, al.dispose(aid, "started", actor, DISPOSITION_HOLD_S, job=jid, backend=backend or "")))
    for a, d in hits:
        record_action(cfg, a, "started", actor, d["until"], reason=f"{jid} on {backend or '-'}")
    return [a for a, _ in hits]


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        print(__doc__)
        return 2
    opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d  # noqa: E731
    cfg, cmd, jid = Config(a[0]), a[1], opt("--id")
    actor = opt("--by", os.environ.get("FLEETOPS_ACTOR", "orchestrator"))
    if cmd == "declare":
        upsert(cfg, jid, writer=opt("--writer"), kind=opt("--kind", "other"), requires=opt("--requires", ""),
               purpose=opt("--purpose", ""), state="declared")
    elif cmd == "ready":
        upsert(cfg, jid, state="ready", head=opt("--head"), ready_at=now_iso())
    elif cmd == "queued":
        upsert(cfg, jid, state="queued", after=opt("--after"))
    elif cmd == "started":
        upsert(cfg, jid, state="running", backend=opt("--backend"), run_id=opt("--run-id"), started_at=now_iso())
        for al in dispose_started(cfg, jid, opt("--backend"), actor):
            print(f"{al['alert_id']}: {al['kind']} {al['subject']} disposed by this start")
    elif cmd == "finished":
        upsert(cfg, jid, state="finished", result=opt("--result"), finished_at=now_iso())
    elif cmd == "blocked":
        upsert(cfg, jid, state="blocked", reason=opt("--reason"))
    elif cmd == "expand":
        if not opt("--writer") or not opt("--writer-kind"):
            print(__doc__)
            return 2
        try:
            added, ids = expand(cfg, opt("--writer"), opt("--writer-kind"), opt("--round"), [w for w in (opt("--when") or "").split(",") if w])
        except ValueError as e:
            print(e, file=sys.stderr)
            return 2
        print(f"{opt('--writer')}: {len(added)} job(s) declared, {len(ids) - len(added)} already recorded: {', '.join(ids)}")
    elif cmd == "source":
        rnd, head = opt("--round"), opt("--head")
        if not rnd or not head:
            print(__doc__)
            return 2
        print(f"{rnd}/source: " + (f"passed at {head}" if record_source(cfg, rnd, head) else "no such round (never expanded)"))
    elif cmd == "decline":
        code, reason = opt("--code"), (opt("--reason") or "").strip()
        if len(a) < 3 or a[2].startswith("--") or code not in DECLINE_CODES or not reason or reason.lower() in NOT_A_REASON:
            print(f"decline needs ALERT_ID, --code one of {', '.join(DECLINE_CODES)} and a one-line --reason", file=sys.stderr)
            return 2
        al = decline(cfg, a[2], code, reason, actor, float(opt("--minutes") or DISPOSITION_HOLD_S / 60))
        if not al:
            print(f"{a[2]}: not an outstanding PLACEMENT_OPPORTUNITY, MISSING_LAUNCH or HOST_IDLE alert", file=sys.stderr)
            return 1
        print(f"{a[2]}: {al['kind']} {al['subject']} declined {code}")
    elif cmd == "actions":
        with closing(db(cfg)) as c:
            for r in c.execute("select * from actions order by at"):
                print(f"{r['at'][11:19]} {r['disposition']:8} {r['kind']} {r['subject']} {r['code'] or ''} by {r['actor']}: {r['reason']}")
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
