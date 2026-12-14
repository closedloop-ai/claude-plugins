#!/usr/bin/env python3
"""fleetops inbox for the orchestrator.

  fleetops-inbox.py <fleetops dir> pending            open (unacknowledged) alerts, most severe first
  fleetops-inbox.py <fleetops dir> ack <id> [<id>...] [--by NAME]
  fleetops-inbox.py <fleetops dir> wait [--timeout S] block until an alert is new or re-notified, print it, exit.
                                                       Run it as a tracked background command so its exit wakes you;
                                                       it writes state/consumer.json so the health check can tell
                                                       the operator when nobody is reading alerts.
  fleetops-inbox.py <fleetops dir> history [N]        last N alert events
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetops_common import Alerts, Config, human, load_json, now_iso, save_json  # noqa: E402


def fmt(a):
    return (f"[{a['alert_id']}] {a['severity'].upper()} {a['kind']} {a['subject']} "
            f"(open since {a['first_seen'][11:19]}, notified x{a['notify_count']}): {a['evidence']}")


def pending(cfg):
    return Alerts(cfg).pending()


def cmd_wait(cfg, timeout):
    cons_path = os.path.join(cfg.state_dir, "consumer.json")
    seen_path = os.path.join(cfg.state_dir, "consumer-seen.json")
    seen = load_json(seen_path, {})
    end = time.time() + timeout
    while time.time() < end:
        save_json(cons_path, {"pid": os.getpid(), "last_poll": now_iso(), "started_by": os.environ.get("USER", "?")})
        fresh = [a for a in pending(cfg) if seen.get(a["alert_id"]) != a["notify_count"]]
        if fresh:
            for a in fresh:
                seen[a["alert_id"]] = a["notify_count"]
            save_json(seen_path, seen)
            print(f"fleetops inbox {human()}: {len(fresh)} alert(s) need action (ack with: fleetops-inbox.py {cfg.dir} ack <id>)")
            for a in fresh:
                print(fmt(a))
            return 0
        time.sleep(5)
    print(f"fleetops inbox {human()}: no new alerts in {int(timeout / 60)} min; re-arm the wait")
    return 0


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    cfg, cmd, rest = Config(sys.argv[1]), sys.argv[2], sys.argv[3:]
    if cmd == "pending":
        rows = pending(cfg)
        print(f"{len(rows)} open alert(s) at {human()}")
        for a in rows:
            print(fmt(a))
    elif cmd == "ack":
        by = rest[rest.index("--by") + 1] if "--by" in rest else os.environ.get("FLEETOPS_ACTOR", "orchestrator")
        ids = [r for r in rest if r != "--by" and r != by]
        with Alerts.locked(cfg) as al:
            for i in ids:
                ok = al.ack(i, by)
                due = ok and al.state[i]["kind"] in Alerts.OBLIGATIONS
                print(f"{i}: {'acked' if ok else 'not open'}" + ("; still outstanding until fleet_job.py started or decline" if due else ""))
    elif cmd == "wait":
        t = float(rest[rest.index("--timeout") + 1]) if "--timeout" in rest else 3600
        return cmd_wait(cfg, t)
    elif cmd == "history":
        n = int(rest[0]) if rest else 20
        path = os.path.join(cfg.state_dir, "alerts.jsonl")
        lines = open(path).read().splitlines()[-n:] if os.path.exists(path) else []
        for line in lines:
            e = json.loads(line)
            print(f"{e['at'][11:19]} {e['event']:9} [{e['alert_id']}] {e.get('kind', '')} {e.get('subject', '')}")
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
