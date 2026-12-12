---
name: fleetops
description: Fleet monitoring for an orchestrator running several writer agents across machines, cloud runs and CI. Deterministic code (a launchd monitor, an acknowledged alert inbox, mechanical CI verdicts, job records with a computed routing report) watches the fleet so nothing depends on an LLM remembering to look. Load it to set the monitor up for a program, to operate the inbox as the orchestrator, or to act as the on-demand reviewer that answers APPROVE or OBJECT on a hold, cancel, reorder or unblock. Program specifics live in the program's assignment.md, never here.
---

# fleetops

The fleet stays observable when every LLM session forgets, loses context or never wakes up. Code watches. Agents decide.

## Parts (`scripts/`)

| Tool | Runs | Does |
|---|---|---|
| `fleetops-monitor.py <dir>` | launchd, every 60 s | Probes hosts, slot locks (HELD, FREE, INITIALIZING, STALE by live pid), writers (process, CPU over 3 cycles, transcript age, worktree edits) and recorded jobs. Writes `state/heartbeat.json`, `state/snapshot.json` and alerts. A failed probe is a `PROBE_FAILED` alert, never a zero. |
| `ci_verdict.py <dir> poll` | launchd, every 120 s | Judges every completed job of each watched run from its log (turbo `Failed:` and task counts, test failures, node:test counts, checked-out SHA), never from the badge. Emits LANE_FAILED, WRONG_HEAD, EVIDENCE_MISSING and RUN_VERDICT. The repo is `CI_REPO`, else `PROGRAM_REPO`'s origin remote. |
| `fleetops-health.py <dir>` | launchd, every 60 s | Notifies the operator when the monitor's heartbeat is older than 3 min, or when alerts are open and no `wait` has polled in 3 min. |
| `fleetops-inbox.py <dir> pending \| ack <id> \| wait \| history` | orchestrator | The acknowledged alert inbox. `wait` blocks until an alert is new or re-notified, prints it and exits; run it as a tracked background command so its exit wakes you. Urgent alerts re-notify at 2 min and escalate to the operator's desktop at 5 min. An ack is not a disposition: a PLACEMENT_OPPORTUNITY, MISSING_LAUNCH or HOST_IDLE still observed 2 min after its ack reopens; start the work (`fleet_job.py started`) or `fleet_job.py decline <id> --code <CODE> --reason <one line>`. |
| `ci_verdict.py <dir> watch <run> --head SHA [...]` | orchestrator | Adds a run for the poller to judge. |
| `fleet_job.py <dir> declare \| ready \| queued \| started \| finished \| blocked \| expand \| source \| decline \| actions \| list \| route` | whoever assigns or launches work | Job records in `state/jobs.sqlite`. `board.mjs writer --writer-kind <kind>` runs `expand` (the kind's expected jobs from `templates/job-templates.json`, queued after the writer's source head) and `--ready <sha>` runs `source`. `route` ranks every backend for every ready or queued job, with rejection reasons; a job queued `--after` another is runnable only once that job finished with a pass, and until then reserves nothing. It shows expired capability exceptions as UNKNOWN (re-probe) and conflicts with exclusive jobs. The monitor turns it into PLACEMENT_OPPORTUNITY, MISSING_LAUNCH and CAPABILITY_RECHECK alerts. |

Alert kinds:
- **Hosts and writers:** LOCAL_HEAVY, UNBOUNDED_TESTS, STALE_LOCK, TIMING_OVERLAP (urgent), HOST_IDLE, WRITER_EXITED, QUIET_WRITER (inspect the pane; it never claims a prompt exists), PERMISSION_WAIT (urgent, only with the opt-in hook), NEW_CLAUDE.
- **Probes:** PROBE_FAILED.
- **CI runs:** LANE_FAILED and WRONG_HEAD (urgent), EVIDENCE_MISSING, RUN_VERDICT, RUN_FAILED (`CI_AUTO_WATCH`).
- **Jobs:** PLACEMENT_OPPORTUNITY, MISSING_LAUNCH, CAPABILITY_RECHECK, JOB_NOT_RUNNING.

## Set up a program

1. Copy `templates/assignment.md` into `<program>/fleetops/assignment.md` and fill it in.
2. Run `scripts/fleetops-monitor.py <dir> --dry-run --show` and confirm every probe is ok against a known positive (a live slot holder, a writer you know is editing).
3. Run `scripts/fleetops-setup.py launchagents <dir> --label-prefix <prefix>` to review the three agents (monitor, ci, health), then again with `--out <LaunchAgents dir>`. It copies the scripts to `<dir>/bin`, resolves python3 now, and prints the `launchctl bootstrap` lines; loading them is the operator's step. Rerun it after a plugin update to refresh `<dir>/bin`.
4. Optional: `scripts/fleetops-setup.py permission-hook <dir>` prints an observe-only PermissionRequest hook that feeds PERMISSION_WAIT. It is off unless the operator adds it to a settings file; the plugin never registers it.
5. The orchestrator keeps one tracked `fleetops-inbox.py <dir> wait --timeout 3600` armed at all times, and records jobs with `fleet_job.py` and CI runs with `ci_verdict.py watch` when it assigns them.

## On-demand reviewer

When the orchestrator asks for a verdict on a hold, cancel, reorder or unblock, read `state/snapshot.json`, `fleet_job.py <dir> route`, and the open alerts. Answer APPROVE or OBJECT with evidence from those, in one message. Quote times from the files, never typed. Do not rediscover the fleet by hand.

## Changing this system

When a miss repeats, change the code or the alert so the miss cannot recur unnoticed. Add a regression fixture for it (`scripts/fixtures/ci/`, `scripts/test_fleetops_*.py`). Do not add prose rules.
