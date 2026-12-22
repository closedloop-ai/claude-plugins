#!/usr/bin/env python3
"""One fleetops monitor cycle. Run by launchd every 60 s:  fleetops-monitor.py <fleetops dir> [--dry-run]

Probes hosts, slots and writers, turns findings into alerts in state/alerts.jsonl, resolves alerts whose condition
is gone, re-notifies and escalates unacknowledged urgent alerts, and writes state/heartbeat.json and
state/snapshot.json. Read-only toward the fleet: it never starts, stops or steers anything.
"""
import json
import os
import re
import shlex
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fleet_job  # noqa: E402
from fleetops_common import (Alerts, Config, Lock, ProbeGap, human, load_json, notify_operator, now_iso, probe,  # noqa: E402
                             run, save_json)

SHELL_COMMAND = re.compile(r"^(?:\S*/)?(?:bash|dash|sh|zsh)(?:\s+-[a-zA-Z]+)*?\s+-[a-zA-Z]*c[a-zA-Z]*\s+(.+)$", re.S)
TEST_SCRIPT = re.compile(r"^(?:test|build|typecheck)(?::[\w:.-]+)?$")
DIRECT_RUNNERS = {"vitest", "jest", "pytest", "py.test", "tsgo"}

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
# The machine stack slot publishes a PID for shell holders. A Vibe
# lease can outlive its launcher.
if [ -d /tmp/cl-e2e.lock ]; then
  p=$(cat /tmp/cl-e2e.lock/pid 2>/dev/null)
  case "$p" in
    ''|*[!0-9]*) echo "BUSY E2E slot held" ;;
    *) if ps -p "$p" >/dev/null 2>&1; then echo "BUSY E2E slot held"; fi ;;
  esac
fi
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.docker/bin"
if command -v docker >/dev/null 2>&1; then
  if compose=$(docker ps --filter status=running --filter label=com.docker.compose.project -q); then
    if [ -n "$compose" ]; then echo "BUSY running Compose project"; fi
  else
    echo COMPOSE_ERROR
  fi
fi
echo END
'''


MONITOR_KINDS = {"LOCAL_HEAVY", "UNBOUNDED_TESTS", "STALE_LOCK", "TIMING_OVERLAP", "HOST_IDLE", "WRITER_EXITED", "QUIET_WRITER",
                 "PROBE_FAILED", "PLACEMENT_OPPORTUNITY", "MISSING_LAUNCH", "CAPABILITY_RECHECK", "NEW_CLAUDE", "JOB_NOT_RUNNING",
                 "PERMISSION_WAIT", "WRITER_WITHOUT_JOBS"}
WRITER_JOB_GRACE_S = 600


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
        if rc != 0 or "END" not in out.splitlines():
            raise RuntimeError(f"ssh rc={rc} {err.strip()[:200]}")
        v: dict[str, Any] = {"slots": [], "stack_activity": []}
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
            elif f[0] == "BUSY":
                v["stack_activity"].append(line.removeprefix("BUSY "))
            elif f[0] == "COMPOSE_ERROR":
                raise RuntimeError(f"could not read running Compose projects: {err.strip()[:200]}")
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
    rc, out, err = run(["git", "--no-optional-locks", "-C", wt, "status", "--porcelain=v1", "-z"], timeout=20)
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
CLOUD_DISPATCH_RE = re.compile(r"""^(?:\S*/)?claude\s+-p\s+['"]?Call RemoteTrigger exactly once\b""")
CODEX_PROCESS = re.compile(r"^(?:\S*/)?codex(?:\s|$)")
CLAUDE_PRINT_PROCESS = re.compile(r"^(?:\S*/)?claude\s+(?:--print|-p)(?:\s|$)")


def is_remote_dispatch(args):
    """Recognize remote launchers whose arguments can contain test commands that run elsewhere."""
    command = args.strip()
    return bool(REMOTE_DISPATCH_RE.search(command) or CLOUD_DISPATCH_RE.match(command))


def test_process(args):
    """Classify executable positions in ps output, including shell command bodies."""
    body = SHELL_COMMAND.match(args.strip())
    if body:
        script = body[1]
        if script[0] == script[-1] and script[0] in "\x22\x27":
            script = script[1:-1]
        return any(check_argv(argv) for argv in shell_commands(script))
    try:
        return check_argv(shlex.split(args))
    except ValueError:
        return False


# Preserve shell words with embedded quotes (such as --query="pytest && vitest").
SHELL_TOKEN = re.compile(r"""[^\S\n]+|\n|<<<|<<-|<<|[;&|()]|(?:[^\s;&|()<>\\'"\x60]+|\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\x60[^\x60]*\x60)+|[<>]""")


def shell_commands(script):
    """Read executable positions and consume here-document text as input redirection."""
    argv, heredocs, delimiter, at = [], [], None, 0
    while at < len(script):
        token = SHELL_TOKEN.match(script, at)
        if not token:
            return
        at = token.end()
        word = token.group()
        if word == "\n" or word in ";&|()":
            yield argv
            argv = []
            if word == "\n":
                for marker, tabs in heredocs:
                    while at < len(script):
                        end = script.find("\n", at)
                        line = script[at:] if end < 0 else script[at:end]
                        at = len(script) if end < 0 else end + 1
                        if (line.lstrip("\t") if tabs else line) == marker:
                            break
                heredocs.clear()
        elif word in {"<<", "<<-"}:
            delimiter = word
        elif word == "\\\n" or word.isspace():
            continue
        elif delimiter:
            try:
                heredocs.append(("".join(shlex.split(word)), delimiter == "<<-"))
            except ValueError:
                return
            delimiter = None
        elif word.startswith("#"):
            end = script.find("\n", at)
            at = len(script) if end < 0 else end
        else:
            argv.append(word)
    yield argv


def check_argv(argv):
    """Interpret wrappers by their own syntax, never scan an arbitrary command's arguments."""
    while argv:
        program = os.path.basename(argv[0].strip("\x22\x27"))
        rest = iter(argv[1:])
        if program in DIRECT_RUNNERS:
            return True
        if program in {"playwright", "turbo", "dagger"}:
            return next(rest, "") == {"playwright": "test", "turbo": "run", "dagger": "call"}[program]
        if re.fullmatch(r"python(?:[23](?:\.\d+)?)?", program):
            for arg in rest:
                if arg == "-m":
                    return next(rest, "") == "pytest"
                if arg in {"-W", "-X", "--check-hash-based-pycs"}:
                    next(rest, None)
                elif arg == "-c" or not arg.startswith("-"):
                    return False
            return False
        if program == "node":
            for arg in rest:
                if arg == "--test":
                    return True
                if arg in {"-e", "--eval", "-p", "--print"} or arg.startswith(("--eval=", "--print=")):
                    return False
                if arg in {"-r", "--require", "--import", "--loader", "--experimental-loader"}:
                    next(rest, None)
                elif not arg.startswith("-"):
                    entry = Path(arg)
                    return (entry.name.split(".")[0] in {"vitest", "jest", "tsgo"}
                            or entry.parts[-2:] == ("playwright", "cli.js") and next(rest, "") == "test")
            return False
        if program in {"npm", "pnpm", "uv"}:
            for arg in rest:
                if arg in {"--dir", "-C", "--prefix", "--filter", "-F", "--project", "--package", "--directory"}:
                    next(rest, None)
                elif not arg.startswith("-"):
                    break
            else:
                return False
            if program == "uv" and arg == "run":
                argv = [item for item in rest if not item.startswith("-")]
                continue
            if program in {"npm", "pnpm"}:
                if arg in {"exec", "dlx"}:
                    argv = list(rest)
                    if argv[:1] == ["--"]:
                        argv = argv[1:]
                    continue
                if program == "pnpm" and arg in {"playwright", "turbo", "dagger"}:
                    argv = [arg, *rest]
                    continue
                script = next(rest, "") if arg in {"run", "run-script"} else arg
                return bool(TEST_SCRIPT.fullmatch(script)) or script in DIRECT_RUNNERS
            return False
        if program in {"exec", "env", "command"} or re.match(r"^[a-zA-Z_][\w]*=", argv[0]):
            argv = list(rest)
            continue
        return False
    return False


def writer_liveness(ps_ok, pid, ever_seen):
    """seen | exited | absent | unknown. A failed ps probe makes liveness unknown, never exited."""
    if not ps_ok:
        return "unknown"
    if pid:
        return "seen"
    return "exited" if ever_seen else "absent"


def board_writers(program):
    """Read active board writers with their execution location."""
    try:
        with open(os.path.join(program, "board.json")) as stream:
            board = json.load(stream)
    except FileNotFoundError:
        return {}
    return {name: [name, row.get("runtime") or "codex", row.get("worktree"), row.get("where")]
            for name, row in (board.get("writers") or {}).items() if isinstance(row, dict)
            and not row.get("retiredAt")
            and str(row.get("status", "")).strip().upper() != "DONE"}


def missing_writer_jobs(memo, live_writers, declared_writers, now):
    """Track a verified run of missing jobs for each live process, resetting on restarts or declarations."""
    previous = memo.get("missing_jobs", {})
    current, findings = {}, []
    for name, identity in live_writers.items():
        if name in declared_writers:
            continue
        saved = previous.get(name, {})
        since = saved["since"] if saved.get("identity") == identity else now
        current[name] = {"identity": identity, "since": since}
        if now - since >= WRITER_JOB_GRACE_S:
            findings.append(("WRITER_WITHOUT_JOBS", name, "warn",
                             f"live for {int((now - since) / 60)} min without declared jobs; declare them with fleet_job.py expand --writer {name} --writer-kind <kind>"))
    memo["missing_jobs"] = current
    return findings


CODEX_TURN_EVENTS = {"task_started": "inProgress", "turn_started": "inProgress",
                     "task_complete": "completed", "turn_complete": "completed", "turn_aborted": "interrupted"}


def codex_turn_state(program: str, writer: str) -> dict[str, str] | None:
    """Bind a fleet writer's latest managed turn to its Codex lifecycle evidence."""
    if not re.fullmatch(r"[\w-][\w.-]*", writer):
        return None
    state = load_json(os.path.join(program, "sessions", f"{writer}.json"), {})
    turns = state.get("turns") or []
    if not turns:
        return None
    turn = turns[-1]
    turn_id, thread = turn.get("turnId"), state.get("threadId")
    if not isinstance(turn_id, str) or not turn_id:
        return None
    if isinstance(turn.get("status"), str):
        return {"id": turn_id, "status": turn["status"]}
    if not isinstance(thread, str) or not re.fullmatch(r"[\da-fA-F-]{36}", thread):
        return None
    # fleet.sh saves turn identity when it launches. Codex writes the actual
    # outcome at the tail of the matching thread's rollout.
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    event_tokens = tuple(f'"{event}"'.encode() for event in CODEX_TURN_EVENTS)
    for rollout in (home / "sessions").glob(f"*/*/*/rollout-*-{thread}.jsonl"):
        with rollout.open("rb") as stream:
            end = stream.seek(0, os.SEEK_END)
            stream.seek(max(0, end - 256 * 1024))
            for line in reversed(stream.read().splitlines()):
                if b'"event_msg"' not in line or not any(token in line for token in event_tokens):
                    continue
                try:
                    row = json.loads(line)
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                event = row.get("payload") or {}
                kind = event.get("type")
                status = CODEX_TURN_EVENTS.get(kind) if isinstance(kind, str) else None
                if row.get("type") == "event_msg" and status:
                    return {"id": turn_id, "status": status if event.get("turn_id") == turn_id else "unknown"}
    return {"id": turn_id, "status": "unknown"}


class RemoteHostUnreachable(Exception):
    """A confirmed SSH transport failure, rather than an unavailable writer probe."""


def fleet_status_script():
    """Find the live fleet plugin when launchd runs the copied monitor outside a plugin tree."""
    relative = Path("skills/fleet-orchestrator/scripts/fleet.sh")
    bundled = Path(__file__).resolve().parents[3] / relative
    if bundled.is_file():
        return bundled
    rc, output, _ = run(["codex", "plugin", "list", "--json"], timeout=5)
    if rc != 0:
        raise ProbeGap("the installed fleet status script could not be located")
    try:
        installed = json.loads(output).get("installed", [])
        for name in ("vibe", "vibe-generic"):
            for plugin in installed:
                if plugin.get("name") != name or plugin.get("installed") is not True or plugin.get("enabled") is not True:
                    continue
                root = (plugin.get("source") or {}).get("path")
                if isinstance(root, str) and os.path.isabs(root) and (script := Path(root) / relative).is_file():
                    return script
    except (ValueError, AttributeError, TypeError):
        pass
    raise ProbeGap("the installed fleet status script is unavailable")


def remote_writer_activity(program, writer, worktree, marker):
    """Read Codex lifecycle via fleet's status command and inspect the worktree on its owning host."""
    # Read the managed turn ID separately: a completed turn can have no assistant message.
    state_file = os.path.join(marker["stateDir"], f"{writer}.json")
    commands = ["cat " + shlex.quote(state_file)]
    if worktree and os.path.isabs(worktree):
        git = "git -C " + shlex.quote(worktree)
        commands.append(f"""printf '\\nFLEETOPS_WORKTREE\\n'; {git} log -1 --format='%h %ct' &&
            GIT_OPTIONAL_LOCKS=0 {git} status --porcelain=v1 -z""")
    rc, data, _ = run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", marker["host"],
                       " && ".join(commands)], timeout=15)
    if rc == 255:
        raise RemoteHostUnreachable("SSH could not reach the remote writer's host")
    if rc is None:
        raise ProbeGap("the remote writer state read timed out")
    state_rc = rc
    state, _, activity = data.partition("\nFLEETOPS_WORKTREE\n")
    try:
        saved = json.loads(state)
        turns = saved.get("turns") or [{}]
        turn_id = turns[-1].get("turnId")
    except (ValueError, AttributeError, IndexError):
        raise ProbeGap("remote managed session state is unavailable") from None
    rc, output, detail = run(["bash", str(fleet_status_script()), program, "remote", "session", "last", writer,
                         "--runtime", "codex", "--count", "1"], timeout=30)
    if rc == 255 and "SSH transport failed (exit 255)" in detail:
        raise RemoteHostUnreachable("SSH could not reach the remote writer's host")
    if rc != 0:
        raise ProbeGap("the fleet status reader timed out" if rc in {None, 124} else "the fleet status reader is unavailable for this writer")
    summary = next((line.split() for line in output.splitlines() if line.startswith(writer + " ")), [])
    if len(summary) < 2:
        raise ProbeGap("remote session status has no lifecycle summary")
    reported = re.search(r"^--- turn (\S+) " + re.escape(summary[1]) + r"$", output, re.M)
    known = {row.get("turnId") for row in turns if isinstance(row, dict) and isinstance(row.get("turnId"), str)}
    # last can return an older assistant message when the current turn produced none.
    # A message from a turn missing in the saved state leaves the result unverified.
    turn = {"id": turn_id, "status": summary[1]} if isinstance(turn_id, str) and turn_id and (
        not reported or reported[1] in known) else None
    head, _, changes = activity.partition("\n")
    fields = head.split()
    tree = None
    if state_rc == 0 and len(fields) == 2:
        entries = iter(changes.rstrip("\0").split("\0")) if changes else iter(())
        dirty = 0
        for entry in entries:
            dirty += 1
            if any(kind in "RC" for kind in entry[:2]):
                next(entries, None)
        tree = {"head": fields[0], "edit_age_min": None, "dirty": dirty}
    return turn, tree


def remote_marker(program, writer):
    """Use the route recorded when the remote writer was launched."""
    if not re.fullmatch(r"[\w-][\w.-]*", writer):
        return {}
    marker = load_json(os.path.join(program, "sessions", writer + ".remote.json"), {})
    if not isinstance(marker, dict) or not isinstance(marker.get("host"), str) or not isinstance(marker.get("stateDir"), str):
        return {}
    return marker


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
    program = Config.path(cfg.one("PROGRAM_DIR")) or os.path.dirname(cfg.dir)
    board = probe("writers:board", lambda: board_writers(program))
    obs.append({**board, "value": len(board["value"] or {})})
    board_rows = board["value"] or {}
    remote_writers = {name: row for name, row in board_rows.items() if row[3] == "remote"}
    writers = {name: row for name, row in board_rows.items() if name not in remote_writers}
    writers.update((w[0], w) for line in cfg.all("WRITER") if len(w := Config.parts(line)) >= 2 and w[0] not in remote_writers)
    writers = list(writers.values())
    wts = {w[0]: Config.path(w[2]) for w in writers if len(w) > 2}
    tests = [r for r in rows if not is_remote_dispatch(r["args"]) and test_process(r["args"])]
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
    remote_hosts = {}
    for m in cfg.all("MACHINE"):
        p = Config.parts(m)
        name, host, e2e = p[0], p[1], (p[2] if len(p) > 2 else "")
        o = probe_remote(cfg, name, host, e2e)
        obs.append(o)
        remote_hosts[host] = (name, (o["error"] or "").startswith("RuntimeError: ssh rc=255 "))
        hm = memo["hosts"].setdefault(name, {})
        if o["status"] != "ok":
            hm.pop("idle_since", None)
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
        if v["slots"] and all(s["state"] == "FREE" for s in v["slots"]) and not fleet_job.host_stack_activity(v):
            hm.setdefault("idle_since", t0)
            mins = (t0 - hm["idle_since"]) / 60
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
    # Resolve process working directories once for the entire board.
    candidates = [r for r in rows if (CODEX_PROCESS.search(r["args"]) or CLAUDE_PRINT_PROCESS.search(r["args"]))
                  and not is_remote_dispatch(r["args"])] if any(wts.values()) else []
    writer_cwds = cwds([r["pid"] for r in candidates])
    live_writers = {}
    for w in writers:
        wname, rt, wt = w[0], w[1], Config.path(w[2]) if len(w) > 2 else None
        codex = rt.startswith("codex")
        turn = {}
        if codex:
            status = probe(f"writer:{wname}:turn", lambda: codex_turn_state(program, wname))
            obs.append(status)
            turn = status["value"] or {}
            if turn.get("status") == "completed":
                # A one-shot inbox event stays open until acknowledged, even if
                # another turn has already started at the next monitor cycle.
                find("TURN_COMPLETED", f"{wname} turn {turn['id']}", "warn", f"{wname} completed a Codex turn; read its result")
        pid, cpu = None, None
        hit = []
        if rt == "claude" or rt.startswith("claude-agent"):
            hit = [r for r in rows if re.search(rf"--agent-name {re.escape(wname)}(\s|$)", r["args"])]
        if not hit and wt and not rt.startswith("claude-agent"):
            pattern = CODEX_PROCESS if rt.startswith("codex") else CLAUDE_PRINT_PROCESS
            hit = [r for r in candidates if writer_cwds.get(r["pid"]) == wt and pattern.search(r["args"])]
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
        if codex and turn.get("status") == "inProgress":
            live = "seen"
            live_writers[wname] = ["turn", turn["id"]]
        elif codex and turn.get("status") == "completed":
            live = "completed"
        else:
            # A shared App Server can run Codex turns without a process rooted in
            # the writer's worktree. A missing local PID alone does not prove exit.
            definitive = turn.get("status") in {"failed", "interrupted"} if codex else pst["status"] == "ok"
            live = "seen" if pid else writer_liveness(definitive, None, wm.get("ever_seen"))
            if pid:
                live_writers[wname] = [pid, hit[0]["lstart"]]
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
    # Remote rows never go through local PID, transcript, or worktree observations.
    unreachable = {host for host, (_, transport_failed) in remote_hosts.items() if transport_failed}
    for name, (_, runtime, worktree, _) in remote_writers.items():
        if not runtime.startswith("codex"):
            continue
        marker = remote_marker(program, name)
        if not marker:
            obs.append({"probe": f"writer:{name}:turn", "status": "gap", "value": None, "error": "remote route is unavailable"})
            continue
        host = marker["host"]
        if host in unreachable:
            continue
        result = probe(f"writer:{name}:remote", lambda: remote_writer_activity(program, name, worktree, marker))
        if (result["error"] or "").startswith("RemoteHostUnreachable:"):
            unreachable.add(host)
            label = remote_hosts.get(host, ("remote host", None))[0]
            obs.append({**result, "probe": f"host:{label}", "error": "remote writer status probe is unreachable"})
            continue
        turn, activity = result["value"] or (None, None)
        obs.extend(({**result, "probe": f"writer:{name}:turn", "value": turn},
                    {**result, "probe": f"writer:{name}:worktree", "value": activity,
                     "status": "ok" if activity else "gap", "error": None if activity else "remote worktree activity is unavailable"}))
        if turn and turn["status"] == "completed":
            find("TURN_COMPLETED", f"{name} turn {turn['id']}", "warn", f"{name} completed a Codex turn; read its result")
        elif turn and turn["status"] == "inProgress":
            live_writers[name] = ["turn", turn["id"]]

    def job_findings():
        records = fleet_job.jobs(cfg)
        findings = fleet_job.route_findings(cfg, {"observations": obs}, live_writers, records=records)
        return findings + missing_writer_jobs(memo, live_writers, {j["writer"] for j in records}, t0)

    rt = probe("jobs:route", job_findings)
    if rt["status"] != "ok":
        memo.pop("missing_jobs", None)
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
