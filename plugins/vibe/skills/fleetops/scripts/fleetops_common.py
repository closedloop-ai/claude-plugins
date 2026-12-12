"""Shared pieces for the fleetops monitor, inbox, health check and CI verdicts.

Config: <fleetops dir>/assignment.md ("- KEY: a | b | c" lines). State: <fleetops dir>/state/.
Every probe returns {"probe", "status": "ok"|"error"|"gap", "observed_at", "value", "error"}; a failed probe is
reported, never read as an empty result. Timestamps are generated here, never typed.
"""
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from datetime import datetime

SEVERITY_ORDER = {"urgent": 0, "warn": 1, "info": 2}


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def parse_iso(s):
    return datetime.fromisoformat(s).timestamp()


def human(ts=None):
    return datetime.fromtimestamp(ts or time.time()).astimezone().strftime("%-I:%M:%S %p %Z")


class Config:
    def __init__(self, fleetops_dir):
        self.dir = os.path.abspath(os.path.expanduser(fleetops_dir))
        path = os.path.join(self.dir, "assignment.md")
        self.lines = {}
        with open(path) as f:
            for raw in f:
                m = re.match(r"^- ([A-Z_]+):\s*(.*)$", raw.rstrip("\n"))
                if m:
                    self.lines.setdefault(m.group(1), []).append(m.group(2))
        self.state_dir = self.path(self.one("STATE_DIR") or os.path.join(self.dir, "state"))
        os.makedirs(self.state_dir, exist_ok=True)

    def all(self, key):
        return self.lines.get(key, [])

    def one(self, key):
        v = self.all(key)
        return v[0] if v else None

    @staticmethod
    def parts(value):
        return [p.strip() for p in value.split(" | ")]

    @staticmethod
    def path(p):
        return os.path.abspath(os.path.expanduser(p)) if p else p


def run(cmd, timeout=20, shell=False):
    """Run a command; return (rc, stdout, stderr). rc None means timeout or launch failure."""
    try:
        p = subprocess.run(cmd, shell=shell, capture_output=True, timeout=timeout)
        return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        return None, "", f"timeout after {timeout}s"
    except OSError as e:
        return None, "", str(e)


def probe(name, fn):
    obs = {"probe": name, "observed_at": now_iso(), "status": "ok", "value": None, "error": None}
    t0 = time.time()
    try:
        obs["value"] = fn()
    except ProbeGap as e:
        obs["status"], obs["error"] = "gap", str(e)
    except Exception as e:  # a probe failure is a finding, not a zero
        obs["status"], obs["error"] = "error", f"{type(e).__name__}: {e}"
    obs["duration_s"] = round(time.time() - t0, 2)
    return obs


class ProbeGap(Exception):
    """The probe ran but the thing it observes is not observable (missing config, no transcript)."""


class Lock:
    def __init__(self, path):
        self.f = open(path, "w")

    def try_acquire(self):
        try:
            fcntl.flock(self.f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False

    def release(self):
        """Closing the file drops the flock."""
        self.f.close()


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def save_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


class Alerts:
    """alerts.jsonl is the append-only event log; alerts-state.json is the current view.

    Every writer (monitor, CI poller, inbox ack) mutates state only inside `with Alerts.locked(cfg) as a:`, which
    takes an exclusive flock, re-reads the file, and saves on exit, so no writer overwrites another's ack.
    """

    @classmethod
    @contextlib.contextmanager
    def locked(cls, cfg):
        with open(os.path.join(cfg.state_dir, "alerts.lock"), "w") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            a = cls(cfg)
            yield a
            a.save()

    def __init__(self, cfg):
        self.log = os.path.join(cfg.state_dir, "alerts.jsonl")
        self.state_path = os.path.join(cfg.state_dir, "alerts-state.json")
        self.state = load_json(self.state_path, {})

    OBLIGATIONS = frozenset({"PLACEMENT_OPPORTUNITY", "MISSING_LAUNCH", "HOST_IDLE"})
    REOPEN_ACKED_S = 120

    @staticmethod
    def alert_id(kind, subject):
        return hashlib.sha1(f"{kind}|{subject}".encode()).hexdigest()[:10]

    def _event(self, event, aid, **fields):
        rec = {"at": now_iso(), "event": event, "alert_id": aid, **fields}
        with open(self.log, "a") as f:
            f.write(json.dumps(rec, sort_keys=True) + "\n")

    def observe(self, kind, subject, severity, evidence):
        aid = self.alert_id(kind, subject)
        a = self.state.get(aid)
        now = now_iso()
        if a is None or a["state"] == "resolved":
            self.state[aid] = {"alert_id": aid, "kind": kind, "subject": subject, "severity": severity,
                               "first_seen": now, "last_seen": now, "state": "open", "evidence": evidence,
                               "notify_count": 1, "last_notified": now, "escalated_at": None}
            self._event("open", aid, kind=kind, subject=subject, severity=severity, evidence=evidence)
        else:
            a.update(last_seen=now, evidence=evidence, severity=severity)
            d = a.get("disposition")
            due = parse_iso(d["until"]) if d else parse_iso(a.get("acked_at") or now) + self.REOPEN_ACKED_S
            if a["state"] == "acked" and kind in self.OBLIGATIONS and time.time() >= due:
                a.pop("disposition", None)
                a.update(state="open", notify_count=a["notify_count"] + 1, last_notified=now)
                self._event("reopen", aid, kind=kind, subject=subject, count=a["notify_count"],
                            why=f"{d['how']} {d.get('code', '')} expired and the opportunity is still observed" if d else
                            "acknowledged but the opportunity is still observed; start the work or decline it with a code")
        return aid

    def dispose(self, aid, how, by, hold_s, **fields):
        """Record a start or decline on an obligation: it holds for hold_s, then reopens if still observed."""
        now = now_iso()
        until = datetime.fromtimestamp(time.time() + hold_s).astimezone().isoformat(timespec="seconds")
        d = {"how": how, "by": by, "at": now, "until": until, **fields}
        self.state[aid].update(state="acked", acked_at=now, acked_by=by, disposition=d)
        self._event(how, aid, by=by, **fields)
        return d

    def resolve_missing(self, seen_ids, kinds):
        for aid, a in self.state.items():
            if a["state"] in ("open", "acked") and a["kind"] in kinds and aid not in seen_ids:
                a["state"], a["resolved_at"] = "resolved", now_iso()
                self._event("resolved", aid, kind=a["kind"], subject=a["subject"])

    def ack(self, aid, by):
        a = self.state.get(aid)
        if not a or a["state"] != "open":
            return False
        a["state"], a["acked_at"], a["acked_by"] = "acked", now_iso(), by
        self._event("ack", aid, by=by)
        return True

    def renotify_and_escalate(self, renotify_s=120, escalate_s=300, notifier=None):
        t = time.time()
        for aid, a in self.state.items():
            if a["state"] != "open" or a["severity"] != "urgent":
                continue
            if t - parse_iso(a["last_notified"]) >= renotify_s:
                a["notify_count"] += 1
                a["last_notified"] = now_iso()
                self._event("renotify", aid, kind=a["kind"], subject=a["subject"], count=a["notify_count"])
            if not a.get("escalated_at") and t - parse_iso(a["first_seen"]) >= escalate_s:
                a["escalated_at"] = now_iso()
                self._event("escalate", aid, kind=a["kind"], subject=a["subject"])
                if notifier:
                    notifier(f"{a['kind']}: {a['subject']} (unacknowledged {int((t - parse_iso(a['first_seen'])) / 60)} min)")

    def pending(self):
        rows = [a for a in self.state.values() if a["state"] == "open"]
        return sorted(rows, key=lambda a: (SEVERITY_ORDER.get(a["severity"], 9), a["first_seen"]))

    def save(self):
        save_json(self.state_path, self.state)


def notify_operator(cfg, text):
    """Local desktop notification (terminal-notifier, else osascript); always recorded in notifications.log."""
    title = f"fleetops {os.path.basename(os.path.dirname(cfg.dir)) or 'fleet'}"
    tool = shutil.which("terminal-notifier")
    if tool:
        run([tool, "-title", title, "-message", text, "-sound", "default"], timeout=10)
    elif shutil.which("osascript"):
        run(["osascript", "-e", f"display notification {json.dumps(text)} with title {json.dumps(title)}"], timeout=10)
    with open(os.path.join(cfg.state_dir, "notifications.log"), "a") as f:
        f.write(f"{now_iso()} {text}\n")
