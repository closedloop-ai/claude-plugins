#!/usr/bin/env python3
"""Set fleetops up for one program. Nothing here loads, starts or registers anything.

  fleetops-setup.py launchagents <fleetops dir> --label-prefix PREFIX [--out DIR] [--python PATH]
      Without --out, prints the three launchd agents (monitor every 60 s, ci every 120 s, health every 60 s) and
      writes nothing. With --out, copies these scripts to <fleetops dir>/bin (so a plugin update cannot pull them
      out from under a running agent), writes <out>/<PREFIX>.{monitor,ci,health}.plist and prints the
      launchctl bootstrap lines for the operator to run.
  fleetops-setup.py permission-hook <fleetops dir> [--python PATH]
      Prints the opt-in PermissionRequest hook entry for permission-observe.py. It never edits a settings file.

python3 is resolved when this runs (--python, else python3 on PATH, else this interpreter), never assumed.
"""
import json
import os
import plistlib
import re
import shlex
import shutil
import sys
from pathlib import Path
from xml.parsers.expat import ExpatError

HERE = os.path.dirname(os.path.abspath(__file__))
AGENTS = (("monitor", "fleetops-monitor.py", (), 60), ("ci", "ci_verdict.py", ("poll",), 120), ("health", "fleetops-health.py", (), 60))
RUNTIME = ("fleetops_common.py", "fleetops-monitor.py", "fleetops-inbox.py", "fleetops-health.py", "ci_verdict.py", "fleet_job.py",
           "permission-observe.py")
LABEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SYSTEM_PATH = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")


def resolve_python(explicit=None):
    found = explicit or shutil.which("python3") or sys.executable
    if not found or not os.access(found, os.X_OK):
        raise SystemExit(f"no runnable python3 (tried {found!r}); pass --python")
    return os.path.abspath(found)


def agent_path(python):
    dirs = [os.path.dirname(python)] + [os.path.dirname(p) for p in (shutil.which(t) for t in ("gh", "git", "ssh", "codex", "node", "jq")) if p]
    out = []
    for d in dirs + list(SYSTEM_PATH):
        if d not in out:
            out.append(d)
    return ":".join(out)


def plists(fleetops_dir, prefix, python, home=None):
    """{file name: plist dict} for the three agents; scripts run from <fleetops dir>/bin."""
    if not LABEL.match(prefix):
        raise SystemExit(f"label prefix {prefix!r} must be letters, digits, dots, dashes or underscores")
    bindir, state = os.path.join(fleetops_dir, "bin"), os.path.join(fleetops_dir, "state")
    env = {"PATH": agent_path(python), "HOME": home or os.path.expanduser("~")}
    out = {}
    for name, script, extra, interval in AGENTS:
        label = f"{prefix}.{name}"
        out[f"{label}.plist"] = {
            "Label": label,
            "ProgramArguments": [python, os.path.join(bindir, script), fleetops_dir, *extra],
            "StartInterval": interval,
            "RunAtLoad": True,
            "EnvironmentVariables": env,
            "StandardOutPath": os.path.join(state, f"launchd-{name}.log"),
            "StandardErrorPath": os.path.join(state, f"launchd-{name}.err"),
        }
    return out


def install_scripts(fleetops_dir):
    bindir = os.path.join(fleetops_dir, "bin")
    os.makedirs(bindir, exist_ok=True)
    for name in RUNTIME:
        shutil.copy2(os.path.join(HERE, name), os.path.join(bindir, name))
    return bindir


def installed_agents(fleetops_dir: str, launch_dir: str) -> dict:
    """Read this program's plists and preserve its installed label prefix when staging replacements."""
    directory = Path(fleetops_dir).resolve()
    scripts = {script for _, script, _, _ in AGENTS} | {"fleetops-tick.sh", "fleetops-landscape.sh"}
    legacy, prefixes = [], set()
    for file in sorted(Path(launch_dir).glob("*.plist")):
        try:
            with file.open("rb") as stream:
                agent = plistlib.load(stream)
        except (OSError, ValueError, ExpatError, plistlib.InvalidFileException):
            continue
        if not isinstance(agent, dict) or not isinstance(agent.get("ProgramArguments"), list):
            continue
        args = [Path(arg).resolve() for arg in agent["ProgramArguments"] if isinstance(arg, str) and os.path.isabs(arg)]
        if directory not in args and not any(directory in arg.parents for arg in args):
            continue
        script = next((arg for arg in args if arg.name in scripts), None)
        if not script:
            continue
        if script.parent != directory / "bin":
            legacy.append(file.name)
        label = agent.get("Label", file.stem)
        prefix, _, role = label.rpartition(".") if isinstance(label, str) else ("", "", "")
        if LABEL.fullmatch(prefix) and role in {"monitor", "ci", "health"}:
            prefixes.add(prefix)
    return {"legacy": legacy, "prefix": next(iter(prefixes)) if len(prefixes) == 1 else None}


def hook_entry(fleetops_dir, python):
    command = shlex.join([python, os.path.join(fleetops_dir, "bin", "permission-observe.py")])
    return {"hooks": {"PermissionRequest": [{"matcher": ".*", "hooks": [{"type": "command", "command": command, "timeout": 3}]}]}}


def main(argv):
    def opt(k, d=None):
        return argv[argv.index(k) + 1] if k in argv else d

    if len(argv) == 3 and argv[0] == "inspect-launchagents":
        print(json.dumps(installed_agents(argv[1], argv[2])))
        return 0
    if len(argv) < 2 or argv[0] not in ("launchagents", "permission-hook"):
        print(__doc__)
        return 2
    fleetops_dir = os.path.abspath(os.path.expanduser(argv[1]))
    if not os.path.isfile(os.path.join(fleetops_dir, "assignment.md")):
        print(f"{fleetops_dir} has no assignment.md; copy templates/assignment.md there first", file=sys.stderr)
        return 2
    python = resolve_python(opt("--python"))
    if argv[0] == "permission-hook":
        print("Opt-in, observe-only. Add this to a Claude settings file only if you want PERMISSION_WAIT alerts;")
        print(f"`launchagents --out` installs the script it runs into {os.path.join(fleetops_dir, 'bin')}.")
        print(json.dumps(hook_entry(fleetops_dir, python), indent=2))
        return 0
    prefix = opt("--label-prefix")
    if not prefix:
        print("--label-prefix is required", file=sys.stderr)
        return 2
    agents = plists(fleetops_dir, prefix, python)
    out = opt("--out")
    if not out:
        for name, body in agents.items():
            print(f"--- {name} (dry run; nothing written)")
            print(plistlib.dumps(body).decode())
        return 0
    out = os.path.abspath(os.path.expanduser(out))
    os.makedirs(out, exist_ok=True)
    os.makedirs(os.path.join(fleetops_dir, "state"), exist_ok=True)
    print(f"scripts copied to {install_scripts(fleetops_dir)}")
    for name, body in agents.items():
        with open(os.path.join(out, name), "wb") as f:
            plistlib.dump(body, f)
    print("Written, not loaded. To load them, the operator runs:")
    for name in agents:
        print(f"  launchctl bootstrap gui/$(id -u) {shlex.quote(os.path.join(out, name))}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
