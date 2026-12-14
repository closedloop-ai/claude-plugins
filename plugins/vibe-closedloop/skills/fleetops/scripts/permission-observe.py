#!/usr/bin/env python3
"""Observe-only PermissionRequest hook. Opt-in: the plugin never registers it; `fleetops-setup.py permission-hook`
prints the settings entry an operator may add.

Appends one line per permission prompt to ~/.local/state/fleetops/permission-requests.jsonl (or
FLEETOPS_PERMISSION_LOG) so the fleet monitor can raise PERMISSION_WAIT when a writer is waiting on one. It never
blocks, never decides, prints nothing and always exits 0.
"""
import json
import os
import sys
import time

DEFAULT_LOG = "~/.local/state/fleetops/permission-requests.jsonl"

try:
    data = json.load(sys.stdin)
    rec = {
        "at": time.time(),
        "session_id": data.get("session_id"),
        "transcript_path": data.get("transcript_path"),
        "cwd": data.get("cwd"),
        "tool_name": data.get("tool_name"),
        "summary": json.dumps(data.get("tool_input", ""))[:200],
    }
    path = os.path.expanduser(os.environ.get("FLEETOPS_PERMISSION_LOG") or DEFAULT_LOG)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as f:
        f.write(json.dumps(rec) + "\n")
except Exception:
    pass
sys.exit(0)
