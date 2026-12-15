#!/usr/bin/env python3
"""Watches the watcher. Run by launchd every 60 s, separately from the monitor:  fleetops-health.py <fleetops dir>

Notifies the operator locally (rate-limited to once per 10 min per condition) when:
  - the monitor's heartbeat is older than 3 min (monitor dead, wedged, or the machine slept), or
  - alerts are open but no inbox consumer has polled in 3 min (nobody is reading them).
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetops_common import Alerts, Config, human, load_json, notify_operator, now_iso, parse_iso, save_json  # noqa: E402

STALE_S = 180
REPEAT_S = 600


def main():
    cfg = Config(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("FLEETOPS_DIR", "."))
    hp = os.path.join(cfg.state_dir, "health.json")
    h = load_json(hp, {})
    t = time.time()
    problems = []
    hb = load_json(os.path.join(cfg.state_dir, "heartbeat.json"), {})
    if not hb.get("last_cycle_at"):
        problems.append(("monitor", "the fleetops monitor has never completed a cycle"))
    else:
        age = t - parse_iso(hb["last_cycle_at"])
        if age > STALE_S:
            problems.append(("monitor", f"fleetops monitor silent {int(age / 60)} min (last cycle {hb['last_cycle_at'][11:19]})"))
        if hb.get("failed_probes"):
            problems.append(("probes", f"fleetops probes failing: {', '.join(hb['failed_probes'])[:120]}"))
    open_alerts = Alerts(cfg).pending()
    cons = load_json(os.path.join(cfg.state_dir, "consumer.json"), {})
    alive = False
    if cons.get("last_poll"):
        alive = t - parse_iso(cons["last_poll"]) <= STALE_S
    if open_alerts and not alive:
        problems.append(("consumer", f"{len(open_alerts)} fleetops alert(s) open and no one is reading the inbox "
                                     f"(oldest: {open_alerts[0]['kind']} {open_alerts[0]['subject']})"))
    for key, text in problems:
        last = h.get(f"notified_{key}")
        if not last or t - parse_iso(last) >= REPEAT_S:
            notify_operator(cfg, text)
            h[f"notified_{key}"] = now_iso()
    h["last_check"] = now_iso()
    h["problems"] = [p[1] for p in problems]
    save_json(hp, h)
    print(f"health {human()}: {'; '.join(p[1] for p in problems) or 'ok'}")


if __name__ == "__main__":
    main()
