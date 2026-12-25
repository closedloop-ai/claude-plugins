#!/usr/bin/env bash
# Usage: fleet.sh <orchDir> <local|remote|cloud> session <turn|steer|last|end|interrupt|reload|fresh|recover-marker> <name> [--runtime codex|claude] [--experiment <search phrase>] [codex-session.mjs or claude-session.mjs options]
#        fleet.sh <orchDir> local helper <turn|result> <name> [codex-disjoint-helper.mjs options]
#        fleet.sh <orchDir> <local|remote> slot <lockName> <owner> <dir> [--full-corpus] [--expected-head <sha>] [--containerized-e2e-build|--compose-e2e] [--capture <spec.json>] [--shipped-plugin-script <skills-relative path> | --installed-plugin-script <plugin-relative path>] <command...>
#        fleet.sh <orchDir> <local|remote> slot heavy <owner> <dir> --detach <options and command...> | slot-status [run-id or unique prefix]
#        fleet.sh <orchDir> <local|remote> slot heavy <owner> <dir> --exclusive [--run-report <checkout-relative file>] <options and command...>
#        fleet.sh <orchDir> remote review [--plugin-root <expected target-host root>] <codex-reviewer.mjs arguments>
#        fleet.sh <orchDir> <local|remote> cleanup | launch-check <tmux-pane-id> | slot-waiters | slot-queue | slot-prioritize <pid> <reason> | local stop-owned <pid> | remote stop-owned <pid> <owner>
#        fleet.sh <orchDir> remote plugin-update
#        fleet.sh <orchDir> remote scratch-run <name> <owner> <ticket> <session worktree> <proof worktree> <ttl-seconds> <compose file>
#        fleet.sh <orchDir> remote scratch-renew <name> <owner token> <ttl-seconds>
# Heavy and medium slots run load-check.sh and refuse (exit 4) above MAX_LOAD_PER_CORE;
# a remote call whose shipment fails to unpack or install on REMOTE_HOST exits 74 before any command runs; both are retryable.
# LOCAL_HEAVY_BARRED=1 refuses every local heavy slot (exit 78), even with FLEET_FORCE_HERE.
# New writer turns, retries and remote reviews consult current rulings before launching (exit 76 on refusal).
# A new remote writer that started but failed its launch check (launch-check.mjs) exits 3; steer it, never start it again.
# `--runtime claude` drives a headless Claude Code writer (claude-session.mjs) through the same record, marker and board
# row as a Codex one; before its turn the target machine's Claude usage reading is checked, and a failed or stale one
# only warns with a recommended route (usage-state.mjs route).
# --exclusive (heavy only) fences both tiers for a timing run, as --capture does.
# --measurement <ticket> <attempt> (heavy only) records the start and warns on budget findings.
# slot-status records the other heavy-slot holders it sees while the run holds its slot (coTenants in its JSON).
# A --capture slot warns and records repeat baselines and budget findings in <orchDir>/captures, then continues.
# An unresolvable ref exits 79. The ledger records the capture's outcome when it ends.
# <orchDir> is a fleet home (its active program) or a program dir; codex-fleet-monitor/scripts/work-dir.mjs
# resolves it and loads config.env (references/setup.md); without the REMOTE_* keys only `local` works.
# `remote` publishes the scripts it needs, and a session's prompt file (with its <prompt>.evidence/ folder), as one
# immutable generation behind <REMOTE_STATE_DIR>/.fleet-orchestrator.current, pins each call to that generation
# on REMOTE_HOST over ssh and runs them there in REMOTE_SHELL. Each call also clears a few old generations that no
# process or session record names (fleet-atomic-install.sh).
# An ordinary heavy slot accepts argv or a single quoted shell command.
# --installed-plugin-script runs a script of the vibe plugin installed on the target (remote: the one its Codex or its
# Claude lists, refused with 78 unless one of them is this plugin's version), for a script that needs more of the plugin than one shipped file.
set -euo pipefail

usage() {
  sed -n '2,6p' "$0" | sed 's/^# //' >&2
  exit 2
}

[ $# -ge 3 ] || usage
orch=$1 where=$2 action=$3
shift 3
[ -d "$orch" ] || { echo "fleet: no orchestration dir $orch" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
skills=$(cd "$here/../.." && pwd)
if [ "$where" = local ] && [ "$action" = stop-owned ]; then
  [ "$#" -eq 1 ] || usage
  orch=$(cd "$orch" && pwd -P)
  exec node "$skills/../hooks/kill-guard.mjs" stop "$1" "$orch"
fi
# The remote host runs the vibe of this one's own name (vibe or vibe-generic), as its Codex or Claude lists it.
own_plugin=$(jq -er '.name' "$skills/../.codex-plugin/plugin.json") || exit 2
[[ "$own_plugin" =~ ^[a-z0-9-]+$ ]] || { echo "fleet: unexpected plugin name $own_plugin" >&2; exit 2; }
remote_vibe_root='$(codex plugin list --json | jq -er '\''.installed[] | select(.name == "'"$own_plugin"'" and .installed == true and .enabled == true) | .source.path'\'' | head -n 1)'
# Prints the remote shell line that sets remote_root to an enabled install of version $1, Codex's first, then Claude's.
# When neither matches it says which versions it found, ends with "$2" and runs $3.
remote_root_gate() {
  local codex_query='.installed[] | select(.name == $plugin and .installed == true and .enabled == true) | "Codex " + .source.path'
  local claude_query='.[] | select((.id // "" | startswith($plugin + "@")) and .enabled != false) | "Claude " + (.installPath // "")'
  local query found
  query="jq -r --arg plugin $own_plugin"
  found='awk '\''NF { printf "%s%s %s", (n++ ? ", " : ""), $1, $2 } END { if (!n) printf "no enabled install" }'\'
  printf '%s' "remote_installs=\$({ codex plugin list --json </dev/null 2>/dev/null | $query $(printf %q "$codex_query") 2>/dev/null; claude plugin list --json </dev/null 2>/dev/null | $query $(printf %q "$claude_query") 2>/dev/null; } | while read -r harness root; do printf '%s %s %s\\n' \"\$harness\" \"\$(jq -er .version \"\$root/.codex-plugin/plugin.json\" 2>/dev/null || echo unknown)\" \"\$root\"; done); "
  printf '%s' "remote_root=\$(printf '%s\\n' \"\$remote_installs\" | awk -v version=$(printf %q "$1") '\$2 == version { sub(/^[^ ]+ [^ ]+ /, \"\"); print; exit }'); "
  printf '%s' "test -n \"\$remote_root\" || { printf 'fleet: remote vibe plugin is missing or not version %s (found %s); %s\\n' $(printf %q "$1") \"\$(printf '%s\\n' \"\$remote_installs\" | $found)\" $(printf %q "$2") >&2; $3; }; "
}
env_lines=$(node "$skills/codex-fleet-monitor/scripts/work-dir.mjs" sh "$orch") || exit 2
eval "$env_lines"
orch=$W
case "$where" in
  local) ;;
  cloud) [ "$action" = session ] || usage ;;
  remote)
    if [ "$action" != session ] || [ "${1:-}" != recover-marker ]; then
      : "${REMOTE_HOST:?set REMOTE_HOST in $orch/config.env}" "${REMOTE_STATE_DIR:?set REMOTE_STATE_DIR in $orch/config.env}"
      remote_store=$REMOTE_STATE_DIR/.fleet-orchestrator
      remote_dir=$remote_store.current
      remote_runtime=$REMOTE_STATE_DIR/.fleet-orchestrator-runtime
    fi
    ;;
  *) usage ;;
esac

ship=(codex-fleet-monitor/scripts/liveness.mjs fleet-orchestrator/scripts/launch-check.mjs fleet-orchestrator/scripts/turn-end-check.mjs codex-fleet-monitor/scripts/watcher.mjs codex-fleet-monitor/scripts/thread-sidebar.mjs codex-fleet-monitor/scripts/work-dir.mjs fleet-orchestrator/scripts/codex-session.mjs fleet-orchestrator/scripts/claude-session.mjs fleet-orchestrator/scripts/incident.mjs fleet-orchestrator/scripts/incident-preflight.mjs fleet-orchestrator/scripts/fleet-remote-evidence.mjs fleet-orchestrator/scripts/skill-freshness.mjs fleet-orchestrator/scripts/writer-launch.mjs vibe/scripts/owned-state.mjs vibe/scripts/capture-guard.mjs fleet-orchestrator/scripts/slot-lock.sh fleet-orchestrator/scripts/load-check.sh fleet-orchestrator/scripts/request-visual.mjs fleet-orchestrator/scripts/fleet-admission.sh fleet-orchestrator/scripts/fleet-atomic-install.sh fleet-orchestrator/scripts/fleet-plugin-preflight.mjs)
ship=("${ship[@]/#/skills/}" lib/fleet-orchestrator/scripts/codex-argv.mjs)
ship+=(skills/fleet-orchestrator/scripts/slot-run.mjs)
extra=()

# Runs a shell command line on REMOTE_HOST after unpacking the shipped scripts (and `extra`) into remote_dir.
run_remote() {
  local outer stage files status=0 remote_stage_prefix pinned_command mirror='' skip='' item
  local transport=(ssh -o ConnectTimeout=10 -o ServerAliveInterval=15)
  if [ -n "${2:-}" ]; then
    transport=(node "$skills/vibe/scripts/run-bounded.mjs" "$2" "${transport[@]}" -o BatchMode=yes)
  fi
  remote_stage_prefix=$(printf %q "$remote_store.ship")
  pinned_command=${1//"$remote_dir"/'$FLEET_SHIPPED_ROOT'}
  # Prompts, their evidence and the rulings are also copied to the stable store, where briefs name them; each
  # generation holds only its own shipment, so the next one would hide them.
  for item in ${extra[@]+"${extra[@]}"}; do
    if [ -n "$skip" ]; then skip=; continue; fi
    if [ "$item" = -C ]; then skip=1; continue; fi
    mirror+=" $(printf %q "$item")"
  done
  if [ -n "$mirror" ]; then mirror="mkdir -p $(printf %q "$remote_store") && (cd \"\$FLEET_SHIPPED_ROOT\" && cp -R$mirror $(printf %q "$remote_store")/) || exit 74; "; fi
  outer="stage=$remote_stage_prefix.\$\$; rm -rf \"\$stage\" && mkdir -p \"\$stage\" && tar -C \"\$stage\" -xf - && FLEET_SHIPPED_ROOT=\$(bash \"\$stage/plugins/vibe/skills/fleet-orchestrator/scripts/fleet-atomic-install.sh\" \"\$stage\" $(printf %q "$remote_store")) || exit 74; export FLEET_SHIPPED_ROOT; $mirror${REMOTE_SHELL:-zsh -lic} $(printf %q "$pinned_command")"
  # The shipped scripts go laid out as a checkout (plugins/vibe), which shared/ship-plugins.mjs stages.
  stage=$(node "$skills/../shared/ship-plugins.mjs" "${ship[@]}") || return 2
  files=$(cat "$stage/files")
  # shellcheck disable=SC2086 # plugin file paths have no spaces; each line is one path
  COPYFILE_DISABLE=1 tar -chf - -C "$stage" files $files ${extra[@]+"${extra[@]}"} |
    "${transport[@]}" "$REMOTE_HOST" "$outer" || status=$?
  rm -rf "$stage"
  return "$status"
}

# Read settled outcomes for the exact attempt before inferring ownership from saved state.
remote_writer_evidence() {
  local marker_name=$1 attempt=$2 state_path journal_path rejected_path preflight_path evidence_script probe
  state_path=$(printf %q "$REMOTE_STATE_DIR/$marker_name.json")
  journal_path=$(printf %q "$REMOTE_STATE_DIR/$marker_name.launch.json")
  rejected_path=$(printf %q "$REMOTE_STATE_DIR/$marker_name.preflight-rejected.json")
  preflight_path=$(printf %q "$REMOTE_STATE_DIR/$marker_name.preflight.$attempt.json")
  evidence_script=$(printf %q "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/fleet-remote-evidence.mjs")
  probe="command -v jq >/dev/null 2>&1 || exit 127; if test -f $rejected_path && jq -e --arg attempt $(printf %q "$attempt") '.attempt == \$attempt and .stage == \"preflight-rejected\"' $rejected_path >/dev/null 2>&1; then printf rejected; elif test -f $state_path && test ! -L $state_path && jq -e '(.threadId | type) == \"string\" and (.cwd | type) == \"string\" and (.threadId | length) > 0 and (.cwd | length) > 0' $state_path >/dev/null 2>&1; then if test -f $rejected_path && jq -e --arg attempt $(printf %q "$attempt") '.attempt == \$attempt and .stage == \"brief-retained\"' $rejected_path >/dev/null 2>&1; then printf retained; else printf present; fi; elif test -e $state_path || test -L $state_path; then printf uncertain; elif test -e $journal_path || test -L $journal_path; then node $evidence_script journal $journal_path $state_path $preflight_path $(printf %q "$attempt"); else node $evidence_script preflight-probe $preflight_path $(printf %q "$attempt") $state_path $journal_path; fi"
  run_remote "$probe"
}

# Publish complete pending ownership as a final marker only after remote success or recovery.
publish_remote_marker() {
  local pending=$1 marker=$2 stage
  stage=$(mktemp "${marker}.XXXXXX") || return 1
  if ! jq -c '{host,stateDir}' "$pending" > "$stage"; then rm -f "$stage"; return 1; fi
  if ! mv "$stage" "$marker"; then rm -f "$stage"; return 1; fi
  rm "$pending"
}

# A complete pending record survives a successful remote launch even if final publication fails.
# Recover it only after checking the target's saved writer state or exact pre-start refusal.
recover_remote_marker() {
  local marker_name=$1
  local pending="$orch/sessions/$marker_name.remote.pending.json"
  local marker="$orch/sessions/$marker_name.remote.json"
  if [ -L "$pending" ] || [ ! -f "$pending" ]; then
    echo "fleet: no prepared remote marker for $marker_name" >&2
    return 2
  fi
  local owner_pid owner_started attempt actual_started
  owner_pid=$(jq -er '.owner.pid | select(type == "number" and . > 1)' "$pending") || return 2
  owner_started=$(jq -er '.owner.started | select(type == "string" and length > 0)' "$pending") || return 2
  attempt=$(jq -er '.owner.attempt | select(type == "string" and length > 0)' "$pending") || return 2
  actual_started=$(ps -o lstart= -p "$owner_pid" 2>/dev/null) || actual_started=
  if [ -n "$actual_started" ] && [ "$actual_started" = "$owner_started" ]; then
    echo "fleet: remote dispatch is still in flight for $marker_name; prepared marker retained" >&2
    return 1
  fi
  local recorded_host recorded_state_dir
  recorded_host=$(jq -er '.host | select(type == "string" and length > 0)' "$pending") || return 2
  recorded_state_dir=$(jq -er '.stateDir | select(type == "string" and startswith("/") and length > 1)' "$pending") || return 2
  local REMOTE_HOST="$recorded_host" REMOTE_STATE_DIR="$recorded_state_dir" remote_store="$recorded_state_dir/.fleet-orchestrator" remote_dir="$recorded_state_dir/.fleet-orchestrator.current" remote_runtime="$recorded_state_dir/.fleet-orchestrator-runtime"
  local state
  state=$(remote_writer_evidence "$marker_name" "$attempt") || { echo "fleet: could not check remote writer state; prepared marker retained" >&2; return 1; }
  if [ "$state" = present ] || [ "$state" = retained ]; then
    if ! publish_remote_marker "$pending" "$marker"; then
      echo "fleet: remote writer exists but local marker publication failed; retry remote session recover-marker $marker_name" >&2
      return 1
    fi
  elif [ "$state" = rejected ] || [ "$state" = prepared ] || [ "$state" = preflight-dead ]; then
    rm "$pending"
  else
    echo "fleet: remote writer state reply was not recognized; prepared marker retained" >&2
    return 1
  fi
}

has_option() {
  local word
  for word in ${args[@]+"${args[@]}"}; do
    case "$word" in "$1" | "$1"=*) return 0 ;; esac
  done
  return 1
}

# Record a fresh thread's worktree, host, runtime and initial ticket before dispatch.
admit_writer_turn() {
  local name=$1 prompt=$2 tree=$3 ticket=$4 runtime=${5:-codex} reason=${6:-}
  local admission=(--launch-brief "$prompt" --where "$where" --runtime "$runtime")
  [ -z "$tree" ] || admission+=(--worktree "$tree")
  [ -z "$ticket" ] || admission+=(--tickets "$ticket")
  [ -z "$reason" ] || admission+=(--priority-reason "$reason")
  if [ "$where" != cloud ]; then
    local cloud_command
    cloud_command=$(printf '%q ' "$here/fleet.sh" "$orch" cloud session turn "$name" --runtime "$runtime" --prompt-file "$prompt")
    if [ -n "$tree" ]; then cloud_command+="$(printf '%q ' --cwd "$tree")"; fi
    if [ -n "$ticket" ]; then cloud_command+="$(printf '%q ' --ticket "$ticket")"; fi
    if [ -n "$reason" ]; then cloud_command+="$(printf '%q ' --priority-reason "$reason")"; fi
    admission+=(--cloud-command "${cloud_command% }")
  fi
  node "$here/board.mjs" "$orch" writer "$name" "${admission[@]}" >/dev/null
}

# Follow-ups are sent before any board lookup. The note never changes the assignment.
note_writer_priority() {
  local name=$1 prompt=$2 ticket=$3 reason=$4
  local note=()
  [ -f "$orch/board.json" ] || return 0
  jq -e '.priority != null' "$orch/board.json" >/dev/null 2>&1 || return 0
  [ -z "$prompt" ] || note+=(--launch-brief "$prompt")
  [ -z "$ticket" ] || note+=(--tickets "$ticket")
  [ -z "$reason" ] || note+=(--priority-reason "$reason")
  node "$here/board.mjs" "$orch" priority-note "$name" ${note[@]+"${note[@]}"} >/dev/null ||
    echo "fleet: WARN could not check follow-up priority for $name" >&2
}

# A Claude takeover or fresh keeps the writer's board row; only its runtime changes. A failed update warns.
mark_writer_runtime() {
  [ -f "$orch/board.json" ] || return 0
  jq -e --arg name "$1" --arg runtime "$runtime" '.writers[$name] and (.writers[$name].runtime // "codex") != $runtime' "$orch/board.json" >/dev/null 2>&1 || return 0
  node "$here/board.mjs" "$orch" writer "$1" --runtime "$runtime" >/dev/null ||
    echo "fleet: WARN could not record $1 as a $runtime writer on the board; run board.mjs $orch writer $1 --runtime $runtime" >&2
}

# A started writer is listed in the watcher's sessions.txt once, as `<where> <name>`; a line naming it already stays.
watch_writer() {
  local file=$orch/sessions.txt
  if [ -f "$file" ] && awk -v w="$where" -v n="$1" '$1 == w && $2 == n { found = 1 } END { exit !found }' "$file"; then return 0; fi
  { if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then echo; fi; echo "$where $1"; } >> "$file" ||
    echo "fleet: WARN could not list $1 in $file for the watcher; add the line: $where $1" >&2
}

# Pass only the four knowledge documents and their sync snapshot over the configured fleet transport.
remote_knowledge() {
  local action=$1 packet=${2:-} helper=$3 program=$4 home=$5 command
  command=$(printf '%q ' node --input-type=module - "$action" "$program" "$home")
  {
    cat "$helper"
    printf '\nrunKnowledgeCli(process.argv.slice(2), '
    if [ -n "$packet" ]; then cat "$packet"; else printf 'null'; fi
    printf ');\n'
  } | ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$command")"
}

# Import remote edits first, then install the merged copy on the owning host.
sync_remote_knowledge() (
  local stage helper="$skills/../lib/fleet-orchestrator/scripts/program-knowledge.mjs" program
  stage=$(mktemp -d "${TMPDIR:-/tmp}/fleet-knowledge.XXXXXX") || exit 77
  trap 'rm -f "$stage/snapshot.json" "$stage/merged.json"; rmdir "$stage"' EXIT
  program=$(dirname "$REMOTE_STATE_DIR")
  remote_knowledge snapshot "" "$helper" "$program" "${REMOTE_FLEET_HOME:-$program}" > "$stage/snapshot.json" &&
    node "$helper" prepare "$orch" "${FLEET_HOME:-$orch}" "$stage/snapshot.json" > "$stage/merged.json" &&
    remote_knowledge apply "$stage/merged.json" "$helper" "$program" "${REMOTE_FLEET_HOME:-$program}"
)

session() {
  [ $# -ge 2 ] || usage
  local command=$1 name=$2 i prompt= target_cwd= ticket= plugin_root expected_version locked= experiment_args=() runtime=codex session_script=codex-session.mjs
  shift 2
  if [[ ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    echo "fleet: session name must be letters, digits, dot, dash or underscore" >&2
    return 2
  fi
  if [ "${1:-}" = --fleet-remote-locked ]; then locked=1; shift; fi
  # Keep one local decision maker for this name from pending admission through
  # remote result handling. The OS releases this lock even after SIGKILL.
  if [ "$where" = remote ] && { [ "$command" = turn ] || [ "$command" = fresh ] || [ "$command" = recover-marker ]; } && [ -z "$locked" ]; then
    mkdir -p "$orch/sessions"
    local lock="$orch/sessions/$name.remote.lock" lock_status
    if command -v lockf >/dev/null 2>&1; then
      if lockf -k -t 0 "$lock" bash "$0" "$orch" remote session "$command" "$name" --fleet-remote-locked "$@"; then return 0; else lock_status=$?; fi
    elif command -v flock >/dev/null 2>&1; then
      if flock -n -E 75 "$lock" bash "$0" "$orch" remote session "$command" "$name" --fleet-remote-locked "$@"; then return 0; else lock_status=$?; fi
    else
      echo "fleet: this host needs lockf or flock to serialize remote session ownership" >&2
      return 2
    fi
    if [ "$lock_status" -eq 75 ]; then
      echo "fleet: remote dispatch or recovery is still in flight for $name; prepared marker retained" >&2
    fi
    return "$lock_status"
  fi
  args=()
  local runtime_given= priority_reason=
  while [ $# -gt 0 ]; do
    case "$1" in
      --runtime) runtime=${2:-}; runtime_given=1; shift; [ $# -eq 0 ] || shift ;;
      --runtime=*) runtime=${1#--runtime=}; runtime_given=1; shift ;;
      --priority-reason) [ "$#" -ge 2 ] || usage; priority_reason=$2; shift 2 ;;
      --priority-reason=*) priority_reason=${1#--priority-reason=}; shift ;;
      *) args+=("$1"); shift ;;
    esac
  done
  # A writer already recorded as Claude (its local record, or a remote writer's board row) keeps that runtime.
  if [ -z "$runtime_given" ]; then
    if [ "$where" = local ] && jq -e '.runtime == "claude"' "${LOCAL_STATE_DIR:-$orch/sessions}/$name.json" >/dev/null 2>&1; then runtime=claude
    elif [ "$where" = cloud ] && jq -e --arg name "$name" '.writers[$name].runtime == "claude"' "$orch/board.json" >/dev/null 2>&1; then runtime=claude
    elif [ "$where" = remote ] && jq -e --arg name "$name" '.writers[$name].runtime == "claude" and .writers[$name].where == "remote"' "$orch/board.json" >/dev/null 2>&1; then runtime=claude
    fi
  fi
  case "$runtime" in
    codex) ;;
    claude) session_script=claude-session.mjs ;;
    *) echo "fleet: --runtime must be codex or claude" >&2; return 2 ;;
  esac
  if [ "$where" = cloud ]; then
    if [ -n "$priority_reason" ]; then args+=(--priority-reason "$priority_reason"); fi
    exec node "$here/fleet-cloud-writer.mjs" "$orch" "$command" "$name" "$runtime" ${args[@]+"${args[@]}"}
  fi
  if [ "$command" = turn ] && [ "$runtime" = codex ]; then
    if [ -n "${CODEX_MODEL:-}" ] && ! has_option --model; then args+=(--model "$CODEX_MODEL"); fi
    if [ -n "${CODEX_EFFORT:-}" ] && ! has_option --effort; then args+=(--effort "$CODEX_EFFORT"); fi
  fi
  if [ "$runtime" = claude ]; then
    if [ "$command" = turn ]; then
      if [ -n "${CLAUDE_MODEL:-}" ] && ! has_option --model; then args+=(--model "$CLAUDE_MODEL"); fi
      if [ -n "${CLAUDE_EFFORT:-}" ] && ! has_option --effort; then args+=(--effort "$CLAUDE_EFFORT"); fi
    fi
    if [ "$command" = turn ] || [ "$command" = fresh ]; then
      if [ -n "${CLAUDE_PERMISSION_MODE:-}" ] && ! has_option --permission-mode; then args+=(--permission-mode "$CLAUDE_PERMISSION_MODE"); fi
      if [ -n "${CLAUDE_ALLOWED_TOOLS:-}" ] && ! has_option --allowed-tools; then args+=(--allowed-tools "$CLAUDE_ALLOWED_TOOLS"); fi
      # A failed or stale reading of that machine's Claude usage warns and names a route; the turn goes ahead.
      node "$skills/codex-fleet-monitor/scripts/usage-state.mjs" route "$orch" --runtime claude --machine "$where" >&2 || true
    fi
  fi
  for i in "${!args[@]}"; do
    case "${args[$i]}" in
      --prompt-file) prompt=${args[$((i + 1))]:-} ;;
      --prompt-file=*) prompt=${args[$i]#--prompt-file=} ;;
      --cwd) target_cwd=${args[$((i + 1))]:-} ;;
      --cwd=*) target_cwd=${args[$i]#--cwd=} ;;
      --ticket) ticket=${args[$((i + 1))]:-} ;;
      --ticket=*) ticket=${args[$i]#--ticket=} ;;
      --experiment) experiment_args=(--experiment "${args[$((i + 1))]:-}") ;;
      --experiment=*) experiment_args=("${args[$i]}") ;;
    esac
  done
  if [ "$where" = remote ]; then
    case "$command" in
      turn|steer|fresh) sync_remote_knowledge || return $? ;;
    esac
  fi
  # Look up current rulings for new writers and retried turns.
  local rulings_action=
  if [ "$command" = turn ]; then
    if [ "$where" = local ] && [ ! -s "${LOCAL_STATE_DIR:-$orch/sessions}/$name.json" ]; then rulings_action=worker; fi
    if [ "$where" = remote ] && [ ! -f "$orch/sessions/$name.remote.json" ]; then rulings_action=worker; fi
  elif [ "$command" = fresh ] || { [ "$command" = reload ] && has_option --retry; }; then
    rulings_action=retry
  fi
  if [ -n "$rulings_action" ]; then
    node "$skills/handoff/scripts/rulings-check.mjs" --require --orch-dir "$orch" --action "$rulings_action" --target "$name${ticket:+,$ticket}" --launch "session $command" --worktree "$target_cwd" || return 76
  fi
  plugin_root=$(cd "$skills/.." && pwd)
  if has_option --plugin-root; then
    echo "fleet: --plugin-root is bound to the target host installation, not a session override" >&2
    exit 2
  fi
  if has_option --fleet-program; then
    echo "fleet: --fleet-program is bound to this fleet target" >&2; exit 2
  fi
  if has_option --fleet-context; then
    echo "fleet: --fleet-context comes from this program's configuration" >&2; exit 2
  fi
  if [ -n "$FLEET_PROGRAM" ] && { [ "$command" = turn ] || [ "$command" = fresh ] || [ "$command" = steer ]; }; then
    local brief_host=${REMOTE_HOST:-} brief_context
    brief_context=$(jq -nc --arg program "$FLEET_PROGRAM" --arg host "${brief_host##*@}" \
      --arg codeModel "${CODEX_WORKER_MODEL:-}" --arg explorerModel "${CODEX_EXPLORER_MODEL:-}" \
      '{program:$program,remoteHost:$host} +
       (if $codeModel == "" then {} else {codeModel:$codeModel} end) +
       (if $explorerModel == "" then {} else {explorerModel:$explorerModel} end)')
    args+=(--fleet-context "$brief_context")
  fi
  if [ "$command" = end ] || [ "$command" = interrupt ]; then
    if [ "$where" = local ]; then args+=(--fleet-program "$orch")
    else args+=(--fleet-program "$(dirname "$REMOTE_STATE_DIR")")
    fi
  fi
  expected_version=$(jq -er '.version' "$plugin_root/.codex-plugin/plugin.json")
  if [ "$command" = recover-marker ]; then
    if [ "$where" != remote ] || [ "${#args[@]}" -ne 0 ]; then
      echo "fleet: recover-marker needs remote session and a name only" >&2
      return 2
    fi
    recover_remote_marker "$name"
    return
  fi
  if [ "$where" = local ]; then
    local state=${LOCAL_STATE_DIR:-$orch/sessions}
    if [ "$command" = last ] && [ ! -s "$state/$name.json" ] && [ -f "$orch/disjoint-helpers/$name/turn.json" ]; then
      exec node "$here/codex-disjoint-helper.mjs" "$orch" last "$name"
    fi
    # Board admission refuses an overlapping writer before any installed-plugin check can mask that refusal.
    local followup=
    if [ "$command" = turn ] && [ ! -s "$state/$name.json" ]; then
      admit_writer_turn "$name" "$prompt" "$target_cwd" "$ticket" "$runtime" "$priority_reason" || return
    elif [ -s "$state/$name.json" ]; then
      followup=1
    fi
    case "$command" in
      turn|steer|reload|fresh)
        if ! plugin_root=$(node "$here/$session_script" verified-plugin-root); then
          echo "fleet: cannot verify the active Codex plugin. Stop any owned retry with fleet.sh <program> local stop-owned <recorded-pid>. Update or enable the target Codex installation, then run fleet.sh <program> local session reload <name>. If reload cannot complete, use session fresh with a resume brief." >&2
          return 2
        fi
        ;;
    esac
    mkdir -p "$state"
    if [ -n "$prompt" ] && [ "$command" != fresh ]; then
      [ -f "$prompt" ] || { echo "fleet: no prompt file $prompt" >&2; exit 2; }
      local bootstrap=()
      if [ "$command" = turn ]; then bootstrap=(--bootstrap); fi
      node "$here/skill-freshness.mjs" "$orch" "$prompt" --runtime "$runtime" --command "$command" --actor-state "$state/$name.json" --plugin-root "$plugin_root" --worktree "${target_cwd:-$orch}" ${bootstrap[@]+"${bootstrap[@]}"} ${experiment_args[@]+"${experiment_args[@]}"} >/dev/null
    fi
    if [ "${#experiment_args[@]}" -gt 0 ] || { [ "$runtime" = claude ] && [[ "$command" =~ ^(turn|steer|fresh)$ ]]; }; then args+=(--fleet-program "$(cd "$orch" && pwd -P)"); fi
    case "$command" in turn|steer|reload|fresh) args+=(--plugin-root "$plugin_root") ;; esac
    # A turn or fresh is listed for the watcher only once its session script took it.
    case "$command" in
      turn|fresh)
        node "$here/$session_script" "$command" "$state" "$name" ${args[@]+"${args[@]}"} || return $?
        if [ -n "$followup" ]; then note_writer_priority "$name" "$prompt" "$ticket" "$priority_reason"; fi
        mark_writer_runtime "$name"
        watch_writer "$name"
        return 0
        ;;
    esac
    exec node "$here/$session_script" "$command" "$state" "$name" ${args[@]+"${args[@]}"}
  fi
  if [ -n "$prompt" ]; then
    extra=(-C "$(cd "$(dirname "$prompt")" && pwd)" "$(basename "$prompt")")
    # finding-brief.mjs puts a finding's evidence in <prompt>.evidence/, which the writer must be able to open.
    if [ -d "$prompt.evidence" ]; then extra+=("$(basename "$prompt").evidence"); fi
    for i in "${!args[@]}"; do
      case "${args[$i]}" in
        --prompt-file) args[$((i + 1))]=$remote_dir/$(basename "$prompt") ;;
        --prompt-file=*) args[$i]=--prompt-file=$remote_dir/$(basename "$prompt") ;;
      esac
    done
  fi
  # The standing and program rulings are a shared spec, not resume-log status. Mirror
  # both whenever work is sent to another host.
  if [ "${#experiment_args[@]}" -eq 0 ] && [ -f "$orch/rulings.md" ]; then extra+=("-C" "$orch" "rulings.md"); fi
  if [ -n "$FLEET_HOME" ] && [ -f "$FLEET_HOME/standing-rulings.md" ]; then extra+=("-C" "$FLEET_HOME" "standing-rulings.md"); fi
  if [ "${#experiment_args[@]}" -gt 0 ]; then
    args+=(--fleet-program "$remote_dir")
  fi
  local remote_root
  remote_root='$('$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/$session_script" verified-plugin-root)')'
  local cli=codex cli_label='Codex CLI'
  if [ "$runtime" = claude ]; then cli=claude; cli_label='Claude Code'; fi
  # Check the target shell before its plugin lookup, so a missing CLI cannot be
  # hidden by a later mocked or successful node command.
  local codex_check="command -v $cli >/dev/null 2>&1 || { printf 'fleet: $cli CLI is missing on remote host %s (PATH=%s); install $cli_label on that host and make it available in REMOTE_SHELL\\n' $(printf %q "$REMOTE_HOST") \"\$PATH\" >&2; exit 127; }; "
  # A Claude writer's status is read from its own logs; the read needs only Node.
  if [ "$runtime" = claude ] && [ "$command" = last ]; then codex_check=; fi
  if [ "$command" = last ]; then
    # A status read needs the daemon and shipped client, independent of the target's installed plugin.
    local deadline=25 last_status=0 cause
    run_remote "${codex_check}exec $(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/$session_script" last "$REMOTE_STATE_DIR" "$name" ${args[@]+"${args[@]}"})" "$deadline" || last_status=$?
    case "$last_status" in
      0) return 0 ;;
      74) cause="could not install the status reader on the remote host" ;;
      124) cause="remote status read exceeded ${deadline}s" ;;
      127) cause="Codex CLI or Node is missing on the remote host" ;;
      255) cause="SSH transport failed (exit 255)" ;;
      *) cause="remote status reader exited $last_status; see the error above" ;;
    esac
    echo "fleet: $name unreachable on $REMOTE_HOST: $cause" >&2
    return "$last_status"
  fi
  local preflight=
  if [ -n "$prompt" ] && [ "$command" != fresh ]; then
    local remote_bootstrap= preflight_dir=remote
    if [ "$command" = turn ]; then remote_bootstrap=--bootstrap; fi
    if [ "${#experiment_args[@]}" -gt 0 ]; then preflight_dir=$remote_dir; fi
    preflight="node $(printf %q "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/skill-freshness.mjs") $(printf %q "$preflight_dir") $(printf %q "$remote_dir/$(basename "$prompt")") --runtime $(printf %q "$runtime") --command $(printf %q "$command") --actor-state $(printf %q "$REMOTE_STATE_DIR/$name.json") --plugin-root \"\$remote_root\" --expected-version $(printf %q "$expected_version") --worktree $(printf %q "${target_cwd:-$orch}") $remote_bootstrap"
    if [ "${#experiment_args[@]}" -gt 0 ]; then preflight+=" $(printf '%q ' "${experiment_args[@]}")"; fi
  fi
  local plugin_arg=
  case "$command" in turn|steer|reload|fresh) plugin_arg=' --plugin-root "$remote_root"' ;; esac
  # The remote host has no chat of this lead's, so a new writer there gets the lead's binding with the launch.
  if [ "$command" = turn ]; then
    local lead_provider
    lead_provider=$(node "$skills/vibe/scripts/provider.mjs" show) || { echo "fleet: could not read this lead's provider binding" >&2; return 2; }
    plugin_arg+=" --lead-provider $(printf %q "$lead_provider")"
  fi
  local pending= marker= legacy= attempt= owner_started= remote_command= stage= resumed=
  if [ "$command" = fresh ]; then
    marker="$orch/sessions/$name.remote.json"
    pending="$orch/sessions/$name.remote.pending.json"
    if [ -L "$marker" ] || [ ! -f "$marker" ] || [ -e "$pending" ] || [ -L "$pending" ] ||
      ! jq -e --arg host "$REMOTE_HOST" --arg stateDir "$REMOTE_STATE_DIR" '.host == $host and .stateDir == $stateDir' "$marker" >/dev/null; then
      echo "fleet: fresh needs an existing writer owned on this remote target without a pending launch" >&2
      return 2
    fi
  fi
  # Publish complete ownership atomically before a remote turn can create a writer.
  # An incomplete private staging file never claims the pending name or blocks a retry.
  if [ "$command" = turn ]; then
    mkdir -p "$orch/sessions"
    pending="$orch/sessions/$name.remote.pending.json"
    marker="$orch/sessions/$name.remote.json"
    legacy="$orch/sessions/$name.remote.pending"
    if [ -e "$legacy" ] || [ -L "$legacy" ]; then
      echo "fleet: legacy prepared remote owner exists; preserve it and audit that dispatch before another turn" >&2
      return 2
    fi
    if [ -L "$marker" ] || { [ -e "$marker" ] && [ ! -f "$marker" ]; }; then
      echo "fleet: existing remote marker is not a regular file" >&2
      return 2
    fi
    if [ -f "$marker" ] && ! jq -e --arg host "$REMOTE_HOST" --arg stateDir "$REMOTE_STATE_DIR" '.host == $host and .stateDir == $stateDir' "$marker" >/dev/null; then
      echo "fleet: existing remote marker points to a different host or state directory; preserve that writer and use another name" >&2
      return 2
    fi
    if [ -e "$pending" ] || [ -L "$pending" ]; then
      echo "fleet: prepared remote marker already exists or cannot be created; run remote session recover-marker $name" >&2
      return 2
    fi
    if [ ! -f "$marker" ]; then
      admit_writer_turn "$name" "$prompt" "$target_cwd" "$ticket" "$runtime" "$priority_reason" || return
    fi
    if [ -f "$marker" ]; then resumed=1; fi
    owner_started=$(ps -o lstart= -p "$$" 2>/dev/null) || owner_started=
    if [ -z "$owner_started" ]; then
      echo "fleet: local dispatch identity is unavailable; writer not started" >&2
      return 2
    fi
    attempt="$$-$(date +%s)-$RANDOM"
    stage=$(mktemp "$orch/sessions/.${name}.remote.pending.XXXXXX") || return 2
    if ! jq -nc --arg host "$REMOTE_HOST" --arg stateDir "$REMOTE_STATE_DIR" --argjson pid "$$" --arg started "$owner_started" --arg attempt "$attempt" '{host:$host,stateDir:$stateDir,owner:{pid:$pid,started:$started,attempt:$attempt}}' > "$stage"; then
      rm -f "$stage"
      echo "fleet: local remote owner could not be staged; writer not started" >&2
      return 2
    fi
    if ! ln "$stage" "$pending"; then
      rm -f "$stage"
      echo "fleet: prepared remote owner already exists or cannot be published; run remote session recover-marker $name" >&2
      return 2
    fi
    if [ -L "$pending" ] || [ ! -f "$pending" ] || ! jq -e --arg attempt "$attempt" '.owner.attempt == $attempt' "$pending" >/dev/null; then
      rm -f "$stage"
      echo "fleet: published pending owner did not match this attempt; writer not started" >&2
      return 2
    fi
    rm "$stage"
  fi
  remote_command=$codex_check
  case "$command" in turn|steer|reload|fresh) remote_command+="remote_root=$remote_root || exit 2; " ;; esac
  if [ "$command" = turn ]; then
    local rejected_path preflight_claim evidence_script receipt
    rejected_path=$(printf %q "$REMOTE_STATE_DIR/$name.preflight-rejected.json")
    preflight_claim=$(printf %q "$REMOTE_STATE_DIR/$name.preflight.$attempt.json")
    evidence_script=$(printf %q "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/fleet-remote-evidence.mjs")
    receipt="receipt_stage=\$(mktemp $(printf %q "$REMOTE_STATE_DIR/$name.preflight-rejected.json.XXXXXX")) || exit 1; jq -nc --arg attempt $(printf %q "$attempt") '{attempt:\$attempt,stage:\"preflight-rejected\"}' > \"\$receipt_stage\" || { rm -f \"\$receipt_stage\"; exit 1; }; mv \"\$receipt_stage\" $rejected_path || { rm -f \"\$receipt_stage\"; exit 1; }; rm -f $preflight_claim"
    remote_command="node $evidence_script preflight-begin $preflight_claim $(printf %q "$attempt") \"\$\$\" || exit 1; command -v $cli >/dev/null 2>&1 || { printf 'fleet: $cli CLI is missing on remote host %s (PATH=%s); install $cli_label on that host and make it available in REMOTE_SHELL\\n' $(printf %q "$REMOTE_HOST") \"\$PATH\" >&2; $receipt; exit 127; }; remote_root=$remote_root; remote_status=\$?; if [ \"\$remote_status\" -ne 0 ] || [ -z \"\$remote_root\" ]; then $receipt; exit 2; fi; "
    if [ -n "$preflight" ]; then remote_command+="$preflight; remote_status=\$?; if [ \"\$remote_status\" -ne 0 ]; then $receipt; exit \"\$remote_status\"; fi; "; fi
    # A dead dispatch's prepared journal is safe to clear only at the next
    # admitted turn; recovery leaves it intact as repeatable no-start proof.
    local remote_state_path remote_journal_path
    remote_state_path=$(printf %q "$REMOTE_STATE_DIR/$name.json")
    remote_journal_path=$(printf %q "$REMOTE_STATE_DIR/$name.launch.json")
    remote_command+="if test ! -e $remote_state_path && test ! -L $remote_state_path && test -e $remote_journal_path && [ \"\$(node $evidence_script journal $remote_journal_path $remote_state_path '' '')\" = prepared ]; then rm $remote_journal_path || { $receipt; exit 1; }; fi; "
    remote_command+="node $evidence_script preflight-launch $preflight_claim $(printf %q "$attempt") \"\$\$\" || exit 1; exec $(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/$session_script" "$command" "$REMOTE_STATE_DIR" "$name" ${args[@]+"${args[@]}"})$plugin_arg --fleet-claim $preflight_claim"
  else
    if [ -n "$preflight" ]; then remote_command+="test -n \"\$remote_root\" && $preflight && "; fi
    remote_command+="$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/$session_script" "$command" "$REMOTE_STATE_DIR" "$name" ${args[@]+"${args[@]}"})$plugin_arg"
  fi
  local launch_status=0
  if [ "${#experiment_args[@]}" -gt 0 ]; then
    ship_remote_experiment "$remote_command" "$prompt" "${experiment_args[0]}" "${experiment_args[1]:-}" "${target_cwd:-$orch}" "$command" || launch_status=$?
  else
    run_remote "$remote_command" || launch_status=$?
  fi
  if [ "$launch_status" -eq 0 ]; then
    if [ "$command" = turn ]; then
      if ! publish_remote_marker "$pending" "$marker"; then
        echo "fleet: remote writer started but local marker publication failed; run remote session recover-marker $name" >&2
        return 1
      fi
    fi
    case "$command" in turn|fresh) mark_writer_runtime "$name"; watch_writer "$name" ;; esac
    if [ -n "$resumed" ]; then note_writer_priority "$name" "$prompt" "$ticket" "$priority_reason"; fi
    if [ "$command" = turn ]; then
      # A new writer's first tool call must finish: a hook waiting on a GUI session once held one for 14 minutes.
      # launch-check.mjs reads an App Server thread; a Claude writer's first turn is read with session last.
      if [ -z "$resumed" ] && [ "$runtime" = codex ]; then
        local launch_status=0
        run_remote "node $(printf %q "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/launch-check.mjs") codex $(printf %q "$REMOTE_STATE_DIR") $(printf %q "$name")" || launch_status=$?
        if [ "$launch_status" -eq 1 ]; then
          echo "fleet: $name started on $REMOTE_HOST but failed its launch check (the LAUNCH line names the hook); fix that hook there and steer the writer, never start it again" >&2
          return 3
        elif [ "$launch_status" -ne 0 ]; then
          echo "fleet: $name started on $REMOTE_HOST; its launch check could not run (exit $launch_status); read it with session last $name" >&2
        fi
      fi
    fi
  else
    if [ "$command" = turn ]; then
      local remote_evidence=
      if remote_evidence=$(remote_writer_evidence "$name" "$attempt") && { [ "$remote_evidence" = rejected ] || [ "$remote_evidence" = prepared ] || [ "$remote_evidence" = preflight-dead ]; }; then
        rm "$pending"
      elif [ "$remote_evidence" = retained ]; then
        if ! publish_remote_marker "$pending" "$marker"; then
          echo "fleet: brief retained but marker publication failed; run remote session recover-marker $name" >&2
        fi
      elif [ -f "$pending" ] && [ ! -L "$pending" ]; then
        echo "fleet: remote result is unconfirmed; prepared marker retained; run remote session recover-marker $name" >&2
      else
        echo "fleet: remote result is unconfirmed and no prepared marker remains; read the writer with session last $name" >&2
      fi
    fi
    return "$launch_status"
  fi
}

# Freeze the two files before recording the attempt. The lead and the shipped
# writer search the same bytes, and later status shipments use their usual files.
ship_remote_experiment() {
  local status=0 snapshot inputs=$orch file
  local extra=("${extra[@]+"${extra[@]}"}")
  snapshot=$(mktemp -d "${TMPDIR:-/tmp}/vibe-experiment-inputs.XXXXXX") || snapshot=''
  if [ -n "$snapshot" ]; then
    inputs=$snapshot
    for file in rulings.md experiments.md; do
      if [ -f "$orch/$file" ]; then
        cp "$orch/$file" "$snapshot/$file" || echo "fleet: could not snapshot experiment input $file" >&2
      fi
    done
  else
    echo "fleet: could not stage an experiment snapshot; using current program inputs" >&2
  fi
  for file in rulings.md experiments.md; do
    if [ -f "$inputs/$file" ]; then extra+=("-C" "$inputs" "$file"); fi
  done
  run_remote "$1" || status=$?
  node "$here/fleet-run-record.mjs" experiment "$orch" remote "$2" "$3" "$4" "$5" "$6" "$inputs" >/dev/null || true
  if [ -n "$snapshot" ]; then rm -rf "$snapshot"; fi
  return "$status"
}

capture_id=''
capture_run=''
capture_ticket=''
capture_commit=''
capture_timing=''
capture_dir=''
capture_remote_pid=''
capture_reports='[]'
# Stops a remote capture: a stop marker keeps a remote line that has not started its slot from starting it, and TERM goes
# to the pid recorded last (the remote shell, which becomes slot-lock, then the command wrapper once the slot admits it).
capture_stop_remote() {
  [ -n "$capture_remote_pid" ] || return 0
  local file stop
  file=$(printf %q "$capture_remote_pid")
  stop=$(printf %q "$capture_remote_pid.stop")
  run_remote "mkdir -p $(printf %q "$remote_runtime") && touch $stop; p=\$(sed -n '1p' $file 2>/dev/null); started=\$(sed -n '2p' $file 2>/dev/null); case \"\$p\" in ''|*[!0-9]*) ;; *) actual=\$(LC_ALL=C ps -o lstart= -p \"\$p\" | sed 's/^ *//;s/ *\$//'); [ \"\$p\" -gt 1 ] && [ -n \"\$started\" ] && [ \"\$actual\" = \"\$started\" ] && kill -TERM \"\$p\" 2>/dev/null ;; esac; true" >/dev/null 2>&1 || true
}
# Records how an admitted capture ended, with the seconds its command ran inside the slot (never the queue wait).
capture_end() {
  [ -n "$capture_id" ] || return 0
  local seconds='' timed=() ended baseline report_file='' outcome=$1
  if [ -n "$capture_timing" ]; then
    if [ "$where" = local ]; then
      seconds=$(cat "$capture_timing" 2>/dev/null) || seconds=''
      rm -f "$capture_timing"
    else
      # A capture command that recorded this same capture there may have recorded a failure.
      seconds=$(run_remote "node $(printf %q "$remote_dir/plugins/vibe/skills/vibe/scripts/capture-guard.mjs") status --repo $(printf %q "$capture_dir") --ticket $(printf %q "$capture_ticket") --id $(printf %q "$capture_id") 2>/dev/null; cat $(printf %q "$capture_timing") 2>/dev/null; rm -f $(printf %q "$capture_timing") $(printf %q "${capture_remote_pid:-$capture_timing}") $(printf %q "${capture_remote_pid:-$capture_timing}.stop")" 2>/dev/null) || seconds=''
      case "$seconds" in *'"status":"failed"'*) [ "$outcome" != 0 ] || outcome=1 ;; esac
      seconds=${seconds##*$'\n'}
    fi
  fi
  if [[ "$seconds" =~ ^[0-9]+$ ]]; then timed=(--seconds "$seconds"); fi
  # A local capture's entry is mirrored in its clone's own ledger, so end updates both.
  if [ "$where" = local ]; then timed+=(--repo "$capture_dir"); fi
  ended=$(node "$skills/vibe/scripts/capture-guard.mjs" end --fleet-dir "$orch" --ledger "$orch/captures" --ticket "$capture_ticket" --id "$capture_id" --status "$outcome" ${timed[@]+"${timed[@]}"}) || ended=''
  if [ "$where" = remote ] && baseline=$(jq -ec '.mainEntry // empty' <<<"$ended"); then
    run_remote "printf '%s' $(printf %q "$baseline") | node $(printf %q "$remote_dir/plugins/vibe/skills/vibe/scripts/capture-guard.mjs") mirror-main --repo $(printf %q "$capture_dir") --ticket $(printf %q "$capture_ticket")" >/dev/null ||
      echo "fleet: the completed main capture for $capture_ticket could not be mirrored to its writer clone" >&2
  fi
  if [ "$capture_reports" != '[]' ]; then
    report_file=$(mktemp "${TMPDIR:-/tmp}/vibe-capture-reports.XXXXXX") || report_file=''
    if [ -n "$report_file" ]; then
      collect_slot_reports "$capture_dir" "$capture_reports" >"$report_file" || true
    else
      echo "fleet: could not stage the declared capture reports" >&2
    fi
  fi
  node "$here/fleet-run-record.mjs" capture "$orch" "$where" "$capture_id" "$capture_commit" "$capture_ticket" "$1" "$seconds" "$ended" "$report_file" >/dev/null || true
  if [ -n "$report_file" ]; then rm -f "$report_file"; fi
  capture_id=''
}

# Admits a declared capture through capture-guard.mjs, using ref facts read where the worktree lives.
capture_begin() {
  local spec=$1 dir=$2 owner=$3 ref facts_out admitted
  local facts_args=(--repo "$dir")
  if [ "$where" = remote ]; then
    ref=$(jq -er '.ref | select(type == "string" and length > 0)' "$spec") || usage
    facts_out=$(run_remote "node $(printf %q "$remote_dir/plugins/vibe/skills/vibe/scripts/capture-guard.mjs") facts --repo $(printf %q "$dir") --ref $(printf %q "$ref")") || return
    facts_args=(--facts "${facts_out##*$'\n'}")
  fi
  admitted=$(node "$skills/vibe/scripts/capture-guard.mjs" begin --fleet-dir "$orch" --spec "$spec" --ledger "$orch/captures" --rulings "$orch/rulings.md" --owner "$owner" --pid "$$" "${facts_args[@]}") || return
  capture_ticket=$(jq -er '.ticket' <<<"$admitted") || return 2
  capture_id=$(jq -er '.id' <<<"$admitted") || return 2
  # The command gets this capture's identity, so a capture-guard.mjs call of its own does not count it again.
  capture_run=$(jq -c '.run // empty' <<<"$admitted") || capture_run=
  capture_commit=$(jq -r '.sha // empty' <<<"$admitted") || capture_commit=
  capture_dir=$dir
  trap 'capture_end $?' EXIT
  # A signal ends the run as failed: the EXIT trap then records the entry with this status.
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
}

# Route only a known admission refusal. Preserve its status even if telemetry cannot be written.
report_cloud_slot_refusal() {
  local code=$1
  shift
  node "$skills/../lib/fleet-orchestrator/scripts/cloud-slot-routing.mjs" \
    "$orch" "$owner" "$dir" "$where" "$code" "$skills/vibe/scripts/cloud-worker.mjs" "$@" || true
}

# Read the tree in the checkout that will actually run the lane. Worktrees of
# the same commit must agree even when their paths differ across hosts.
slot_source_tree() {
  local dir=$1 tree probe
  if [ "$where" = local ]; then
    tree=$(git -C "$dir" rev-parse 'HEAD^{tree}' 2>/dev/null) || tree=non-git
  else
    # A marker keeps anything the login shell prints out of the tree.
    probe="printf '\\nfleet-tree='; git -C $(printf %q "$dir") rev-parse 'HEAD^{tree}' 2>/dev/null || printf 'non-git\\n'"
    tree=$(ssh -o ConnectTimeout=10 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$probe")" | sed -n 's/^fleet-tree=//p') || {
      echo "fleet: could not read the source tree on the remote host; heavy lane not started" >&2
      return 78
    }
  fi
  case "$tree" in
    non-git) printf 'non-git:%s\n' "$dir" ;;
    *) [[ "$tree" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || {
      echo "fleet: invalid source tree for heavy admission" >&2
      return 78
    }
    printf '%s\n' "$tree" ;;
  esac
}

# Check in the slot, immediately before invoking the lane, so a long queue cannot stale the checkout proof.
# Once a payload starts, its exit cannot masquerade as one of fleet's pre-start refusal statuses.
verify_slot_head='expected=$1; shift; test "$(git rev-parse HEAD 2>/dev/null)" = "$expected" || {
  printf "fleet: lane HEAD does not match %s; lane not started\n" "$expected" >&2
  exit 78
}; "$@" <&0 &
payload=$!
trap '\''kill -TERM "$payload" 2>/dev/null; wait "$payload"; exit 143'\'' TERM
trap '\''kill -INT "$payload" 2>/dev/null; wait "$payload"; exit 130'\'' INT
trap '\''kill -HUP "$payload" 2>/dev/null; wait "$payload"; exit 129'\'' HUP
wait "$payload"
status=$?
case "$status" in
  4|74|75|78|79) printf "fleet: started lane returned reserved exit %s; recording lane failure\n" "$status" >&2; exit 1 ;;
  *) exit "$status" ;;
esac'

slot() {
  [ $# -ge 4 ] || usage
  local name=$1 owner=$2 dir=$3 slots=1 check= typed= preflight= stack= stack_ticket= lock_option= plugin_entry= installed_entry= capture= admitted= full_corpus= expected_head= lane_recipe=
  local detached= after_run= slot_context= wait_load= exclusive= wait_args=() declared_reports=() report_json='[]'
  local measurement_ticket= measurement_attempt= measurement_execution= measurement=
  shift 3
  if [ "${1:-}" = --detach ]; then detached=1; shift; fi
  if [ "${1:-}" = --fleet-admitted ]; then admitted=1; shift; fi
  if [ "${1:-}" = --wait-load ]; then wait_load=1; shift; fi
  if [ -n "$detached$wait_load" ] && [ "$name" != heavy ]; then usage; fi
  local admission_args=("$@")
  if [ -n "$detached" ] && [ "${1:-}" = --after-run ]; then
    after_run=${2:-}; [ -n "$after_run" ] || usage; shift 2
    admission_args=("$@")
  fi
  while :; do
    case "${1:-}" in
      --full-corpus) full_corpus=1; shift ;;
      --lane-recipe) lane_recipe=${2:-}; [ -n "$lane_recipe" ] || usage; shift 2 ;;
      --expected-head)
        expected_head=${2:-}
        [[ "$expected_head" =~ ^[0-9a-f]{40}$ ]] || usage
        shift 2
        ;;
      --stack-ticket) stack_ticket=${2:-}; [ -n "$stack_ticket" ] || usage; shift 2 ;;
      --compose-e2e) stack=1; shift ;;
      --containerized-e2e-build) typed=1; shift ;;
      --shipped-plugin-script)
        plugin_entry=${2:-}; shift 2 2>/dev/null || usage
        if ! [[ "$plugin_entry" =~ ^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*\.mjs$ ]] \
          || [[ "/$plugin_entry/" == *"/../"* ]] || [[ "/$plugin_entry/" == *"/./"* ]]; then
          echo "fleet: shipped plugin script must be a skills-relative mjs path" >&2
          return 2
        fi
        ship+=("skills/$plugin_entry")
        ;;
      --installed-plugin-script)
        installed_entry=${2:-}; shift 2 2>/dev/null || usage
        if ! [[ "$installed_entry" =~ ^(lib|skills)/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*\.mjs$ ]] \
          || [[ "/$installed_entry/" == *"/../"* ]] || [[ "/$installed_entry/" == *"/./"* ]]; then
          installed_entry=invalid
        fi
        ;;
      --run-report) [ -n "${2:-}" ] || usage; declared_reports+=("$2"); shift 2 ;;
      --measurement)
        [ "$name" = heavy ] && [[ "${2:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] && [[ "${3:-}" =~ ^[1-9][0-9]*$ ]] || usage
        measurement_ticket=$2; measurement_attempt=$3; shift 3
        ;;
      --capture) { [ -n "${2:-}" ] && [ -f "$2" ]; } || usage; capture=$2; shift 2 ;;
      --exclusive) [ "$name" = heavy ] || usage; exclusive=1; shift ;;
      *) break ;;
    esac
  done
  if [ "${#declared_reports[@]}" -gt 0 ]; then
    report_json=$(jq -cn '$ARGS.positional' --args "${declared_reports[@]}") || report_json='[]'
  fi
  if [ -n "$detached" ] && [ -n "$capture" ]; then
    echo "fleet: --capture uses the attached slot to record its result" >&2
    return 2
  fi
  if [ -n "$detached" ] && { [ "$where" = local ] || [ -n "$admitted" ]; }; then
    local program="$orch" ticket="$stack_ticket"
    if [ "$where" = remote ]; then program=$(dirname "$REMOTE_STATE_DIR"); fi
    if [ -z "$ticket" ] && [ -f "$orch/board.json" ]; then
      ticket=$(jq -r --arg owner "$owner" '(.writers[$owner].tickets // []) | join(",")' "$orch/board.json" 2>/dev/null) || ticket=
    fi
    slot_context=$(jq -nc --arg program "$program" --arg owner "$owner" --arg ticket "${ticket:-unassigned}" \
      --arg machine "$where" --arg after "$after_run" '{program:$program, owner:$owner, ticket:$ticket, machine:$machine, after:$after}')
  fi
  if [ -n "$detached" ] && [ "$where" = local ]; then
    local description
    description=$(printf '%q ' "$@")
    exec node "$here/slot-run.mjs" start "$orch/.fleet-slot-runs" --label "$owner" --context "$slot_context" --describe "$dir" "$description" --reports "$report_json" bash "$0" "$orch" local slot "$name" "$owner" "$dir" --wait-load "${admission_args[@]}"
  fi
  if [ -n "$wait_load$detached" ]; then wait_args=(--wait-seconds 1800); fi
  if [ -n "$installed_entry" ] && { [ "$installed_entry" = invalid ] || [ -n "$plugin_entry" ]; }; then
    echo "fleet: installed plugin script must be a lib/ or skills/ mjs path, without --shipped-plugin-script" >&2
    return 2
  fi
  if [ -n "$lane_recipe" ]; then
    if { [ "$name" != heavy ] && [ "$name" != medium ]; } || [ "$#" -ne 0 ] || [ -n "$plugin_entry$installed_entry$capture$stack$typed$full_corpus" ]; then
      echo "fleet: a lane recipe replaces argv in a heavy or medium slot" >&2
      return 2
    fi
    installed_entry=skills/vibe/scripts/native-fleet-witness.mjs
    set -- "$lane_recipe"
  fi
  [ $# -ge 1 ] || usage
  if [ -n "$measurement_ticket" ] && [ -n "$capture$lane_recipe" ]; then
    echo "fleet: --measurement takes an ordinary heavy payload" >&2
    return 2
  fi
  if [ "$name" = heavy ]; then
    local admission_kind=ordinary tree lane_key joined=" $* "
    if [ -n "$full_corpus" ] \
      || { [[ "$joined" == *"plugins/vibe/evals/codex/run.py"* ]] && [[ "$joined" != *" --case "* ]]; }; then
      admission_kind=full-corpus
    fi
    tree=$(slot_source_tree "$dir") || return "$?"
    # Use the original argv boundaries and the logical entry path. Transport
    # wrappers, capture paths, and the host's installed root aren't lane names.
    local entry=
    if [ -n "$plugin_entry" ]; then entry="skills/$plugin_entry"; fi
    if [ -n "$installed_entry" ]; then entry=$installed_entry; fi
    local lane_args=("$@")
    if [ -n "$lane_recipe" ]; then
      lane_args=()
      lane_key=$(node "$skills/vibe/scripts/native-fleet-witness.mjs" identity "$lane_recipe") || return "$?"
    elif [ "$entry" = skills/vibe/scripts/lane-run-witness.mjs ] && [ "$1" = slot-run ] && [ "$#" -eq 5 ]; then
      lane_args=("$1" "$5")
    fi
    if [ -z "$lane_recipe" ]; then lane_key=$(printf '%s\0' "$entry" "${lane_args[@]}" | shasum -a 256 | awk '{print $1}'); fi
    if [ -z "$admitted" ]; then
      local launch_flags=()
      if [ -n "$detached" ]; then launch_flags+=(--detach); fi
      launch_flags+=(--fleet-admitted)
      if [ -n "$wait_load" ]; then launch_flags+=(--wait-load); fi
      if [ -n "$after_run" ]; then launch_flags+=(--after-run "$after_run"); fi
      exec bash "$here/fleet-admission.sh" "$orch" "$owner" "$tree" "$admission_kind" "$lane_key" \
        bash "$0" "$orch" "$where" slot "$name" "$owner" "$dir" "${launch_flags[@]}" "${admission_args[@]}"
    fi
    local admission_key lock_pid
    admission_key=$(printf '%s\0' "$owner" "$tree" "$lane_key" | shasum -a 256 | awk '{print $1}')
    if ! IFS= read -r lock_pid <"$orch/.fleet-admission/work-$admission_key.lock/pid" || [ "$lock_pid" != "$PPID" ]; then
      echo "fleet: heavy-slot re-entry requires the live coordinator admission" >&2
      return 78
    fi
    if [ -z "$measurement_ticket" ] && [ -z "$capture$lane_recipe" ] &&
        { [ -n "$full_corpus" ] || [[ "$joined" == *"plugins/vibe/evals/codex/run.py"* ]]; }; then
      measurement_ticket=$stack_ticket
      if [ -z "$measurement_ticket" ] && [ -f "$orch/board.json" ]; then
        measurement_ticket=$(jq -r --arg owner "$owner" '(.writers[$owner].tickets // []) | select(length == 1) | first' "$orch/board.json") || measurement_ticket=
      fi
      measurement_attempt=1
      if [ -z "$measurement_ticket" ]; then echo "fleet: WARN no measurement ticket; use --measurement <ticket> <attempt>" >&2; fi
    fi
    if [ -n "$measurement_ticket" ]; then
      measurement_execution=$(node -e 'process.stdout.write(crypto.randomUUID())') || return
      local ledger_dir=
      if [ "$where" = local ]; then ledger_dir=$orch; fi
      measurement=$(jq -nc --arg ticket "$measurement_ticket" --argjson attempt "$measurement_attempt" \
        --arg id "$measurement_execution" --arg program "$ledger_dir" '{ticket:$ticket,attempt:$attempt,executionId:$id,program:$program}')
    fi
  fi
  local wrapped_slot=
  if [ -z "$lane_recipe" ] && { [ "$name" = heavy ] || {
    [ "$name" = medium ] && [ "$plugin_entry" = fleet-orchestrator/scripts/exact-tree-check.mjs ];
  }; }; then wrapped_slot=$name; fi
  local command_args=("$@")
  if [ -n "$plugin_entry" ]; then command_args=(node "$skills/$plugin_entry" "$@"); fi
  if [ -n "$installed_entry" ]; then command_args=(node "$skills/../$installed_entry" "$@"); fi
  if [ -n "$capture" ]; then
    capture_reports=$report_json
    capture_begin "$capture" "$dir" "$owner" || exit
  fi
  if [ -n "$capture_ticket" ]; then
    if [ -n "$stack_ticket" ] && [ "$stack_ticket" != "$capture_ticket" ]; then
      echo "fleet: originating ticket differs from the admitted capture" >&2
      return 2
    fi
    stack_ticket=$capture_ticket
  fi
  if [ -n "$typed" ] || node "$skills/vibe/scripts/e2e-lock.mjs" intent "${command_args[@]}" >/dev/null; then preflight=1; stack=1; fi
  if [ -z "$stack" ] && node "$skills/vibe/scripts/e2e-lock.mjs" stack-intent "${command_args[@]}" >/dev/null; then stack=1; fi
  # Decide ownership before capture changes the executable. The explicit launcher keeps its original lease arguments.
  local explicit_entry=${command_args[1]:-}
  if [[ "$explicit_entry" != /* ]]; then explicit_entry="$dir/$explicit_entry"; fi
  if [[ ${command_args[0]##*/} == node && ${command_args[2]:-} == run ]] &&
      { [[ "$plugin_entry" == "vibe/scripts/e2e-lock.mjs" ]] || { [[ "$where" == local ]] && [[ "$explicit_entry" -ef "$skills/vibe/scripts/e2e-lock.mjs" ]]; }; }; then
    stack=1
    if [ -n "$preflight" ]; then lock_option=--disk-node; fi
  elif [ -n "$preflight" ]; then lock_option=--preflight-node
  elif [ -n "$stack" ]; then lock_option=--stack-node
  fi
  if [ -n "$capture" ]; then
    # The command writes its own run time once the slot admits it, so the measured rate excludes the queue wait.
    if [ "$where" = local ]; then
      capture_timing=$(mktemp "$orch/captures/.fleet-capture-time.XXXXXX")
      command_args=(node "$here/capture-command.mjs" "$capture_timing" "" "${command_args[@]}")
    else
      capture_timing="$remote_runtime/capture-time-$$-$RANDOM"
      capture_remote_pid="$remote_runtime/capture-pid-$$-$RANDOM"
      ship+=("skills/fleet-orchestrator/scripts/capture-command.mjs")
    fi
  fi
  if [ "$name" = heavy ]; then
    if [ "$where" = local ]; then slots=${HEAVY_SLOTS:-}; else slots=${REMOTE_HEAVY_SLOTS:-}; fi
    check=1
  elif [ "$name" = medium ]; then
    slots= # Use the host slot-lock's medium capacity.
    check=1
  fi
  local admission_note= cloud_route= refusal_code=0
  if [ "$name" = heavy ] && [ -z "$stack$capture$exclusive$detached$wait_load" ]; then cloud_route=1; fi
  if [ "${FLEET_FORCE_HERE:-}" = 1 ] && [ -n "${FLEET_FORCE_REASON:-}" ]; then
    admission_note="force reason: ${FLEET_FORCE_REASON:-}"
  fi
  local restart_args=() ruling="${FLEET_HOME:-$orch}/standing-rulings.md"
  if [ -n "$check" ] && [ -f "$ruling" ] &&
      [ "$(node "$here/docker-restart-ruling.mjs" "$ruling" "$where")" = allowed ]; then
    restart_args=(--docker-restart-allowed)
  fi
  if [ "$where" = local ]; then
    # A placement order, not a load reading, so FLEET_FORCE_HERE cannot lift it.
    if [ "$name" = heavy ] && [ "${LOCAL_HEAVY_BARRED:-}" = 1 ]; then
      echo "fleet: LOCAL_HEAVY_BARRED=1 in config.env bars heavy work on this machine; run it with fleet.sh <orchDir> remote slot heavy <owner> <dir> <command...>" >&2
      if [ -n "$cloud_route" ]; then report_cloud_slot_refusal 78 "${command_args[@]}"; fi
      exit 78
    fi
    if [ -n "$wrapped_slot" ] && ! node "$here/heavy-payload.mjs" --preflight --cwd "$dir" "${command_args[@]}"; then
      if [ -n "$cloud_route" ]; then report_cloud_slot_refusal 78 "${command_args[@]}"; fi
      exit 78
    fi
    cd "$dir"
    if [ -n "$check" ]; then
      MAX_LOAD_PER_CORE=${MAX_LOAD_PER_CORE:-1.5} MAX_DOCKER_VM_MEMORY_PERCENT=${MAX_DOCKER_VM_MEMORY_PERCENT:-75} \
        bash "$here/load-check.sh" ${restart_args[@]+"${restart_args[@]}"} ${wait_args[@]+"${wait_args[@]}"} || refusal_code=$?
      if [ "$refusal_code" -ne 0 ]; then
        if [ -n "$cloud_route" ] && [ "$refusal_code" -eq 4 ]; then report_cloud_slot_refusal 4 "${command_args[@]}"; fi
        return "$refusal_code"
      fi
    fi
    local slot_args=()
    if [ -n "$slots" ]; then slot_args+=(--slots "$slots"); fi
    slot_args+=(${wait_args[@]+"${wait_args[@]}"})
    if [ "$name" = heavy ]; then slot_args+=(--queue-scope "$orch"); fi
    local slot_name=$name
    if [ -n "$capture$exclusive" ]; then slot_name=heavy; slot_args+=(--exclusive); fi
    if [ -n "$exclusive" ] && [ -z "$capture" ]; then slot_args+=(--drain-command); fi
    if [ -n "$stack_ticket" ]; then slot_args+=(--stack-ticket "$stack_ticket"); fi
    if [ -n "$expected_head" ]; then slot_args+=(--stack-head "$expected_head"); fi
    if [ -n "$admission_note" ]; then slot_args+=(--admission-note "$admission_note"); fi
    if [ -n "$lock_option" ]; then slot_args+=("$lock_option" "$skills/vibe/scripts/e2e-lock.mjs"); fi
    if [ -n "$wrapped_slot" ]; then
      if [ "$wrapped_slot" = medium ]; then command_args=(--medium "${command_args[@]}"); fi
      if [ -n "$measurement" ]; then command_args=(--measurement "$measurement" "${command_args[@]}"); fi
      command_args=(node "$here/heavy-payload.mjs" "${command_args[@]}")
    fi
    if [ -n "$expected_head" ]; then
      command_args=(sh -c "$verify_slot_head" fleet-verify-head "$expected_head" bash "$here/slot-lock.sh" --run-payload "${command_args[@]}")
    fi
    export FLEET_HOME
    if [ -z "$capture" ]; then
      if [ "$name" != heavy ] || [ -n "${FLEET_SLOT_RUN_DIR:-}" ]; then
        exec bash "$here/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"} "$name" "$owner" "${command_args[@]}"
      fi
      local local_head
      local_head=$(git rev-parse HEAD 2>/dev/null) || local_head=
      record_attached_slot "$local_head" "$(printf '%q ' "$@")" "$dir" "$report_json" bash "$here/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"} "$slot_name" "$owner" "${command_args[@]}"
      return
    fi
    slot_args+=(--drain-command)
    # Kept as a child so a signal to this script stops slot-lock (which stops the command and frees the slot) before the entry is recorded failed.
    VIBE_CAPTURE_RUN=$capture_run bash "$here/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"} "$slot_name" "$owner" "${command_args[@]}" <&0 &
    local slot_pid=$!
    trap 'kill -TERM "$slot_pid" 2>/dev/null; wait "$slot_pid"; exit 143' TERM
    trap 'kill -TERM "$slot_pid" 2>/dev/null; wait "$slot_pid"; exit 130' INT
    trap 'kill -TERM "$slot_pid" 2>/dev/null; wait "$slot_pid"; exit 129' HUP
    wait "$slot_pid"
    return
  fi
  local gate='' remote_line='' remote_pid_part='' remote_scripts=$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts
  local required=(slot-lock.sh) script present=
  local remote_pid_first='' cloud_marker='' refusal_action='exit' cloud_prepare=''
  if [ -n "$cloud_route" ]; then
    cloud_marker="$remote_runtime/cloud-refusal-$$-$RANDOM"
    refusal_action=cloud_refuse
    # The exact per-call witness distinguishes admission from a payload that returns the same code.
    cloud_prepare="cloud_refuse() { code=\$1; case \$code in 4|78) (umask 077; mkdir -p $(printf %q "$remote_runtime") && printf '%s\n' \"\$code\" >$(printf %q "$cloud_marker")) ;; esac; exit \"\$code\"; }; "
  fi
  if [ -n "$capture" ]; then
    # The pid is recorded before the gate and the load check, so a stop reaches every stage; the marker covers the rest.
    remote_pid_first="mkdir -p $(printf %q "$remote_runtime"); { printf '%s\n' \$\$; LC_ALL=C ps -o lstart= -p \$\$ | sed 's/^ *//;s/ *\$//'; } > $(printf %q "$capture_remote_pid"); "
    remote_pid_part="[ ! -e $(printf %q "$capture_remote_pid.stop") ] && exec "
  fi
  if [ -n "$check" ]; then
    required+=(load-check.sh)
    gate="MAX_LOAD_PER_CORE=$(printf %q "${REMOTE_MAX_LOAD_PER_CORE:-${MAX_LOAD_PER_CORE:-1.5}}") MAX_DOCKER_VM_MEMORY_PERCENT=$(printf %q "${REMOTE_MAX_DOCKER_VM_MEMORY_PERCENT:-${MAX_DOCKER_VM_MEMORY_PERCENT:-75}}") FLEET_FORCE_HERE=$(printf %q "${FLEET_FORCE_HERE:-}") FLEET_FORCE_REASON=$(printf %q "${FLEET_FORCE_REASON:-}") $(printf '%q ' bash "$remote_scripts/load-check.sh" ${restart_args[@]+"${restart_args[@]}"} ${wait_args[@]+"${wait_args[@]}"})&& "
    if [ -n "$cloud_route" ]; then gate="${gate% && } || cloud_refuse \$?; "; fi
  fi
  # A stale or partial shipment must refuse with its own code; bash's 127 reads like the command itself was missing.
  for script in "${required[@]}"; do
    present+="test -f $(printf %q "$remote_scripts/$script") || { printf 'fleet: remote %s is missing; %s slot refused\\n' $(printf %q "$script") $(printf %q "$name") >&2; $refusal_action 78; }; "
  done
  local slot_args=()
  if [ -n "$slots" ]; then slot_args+=(--slots "$slots"); fi
  slot_args+=(${wait_args[@]+"${wait_args[@]}"})
  if [ -n "${REMOTE_FLEET_HOME:-}" ]; then present+="export FLEET_HOME=$(printf %q "$REMOTE_FLEET_HOME"); "; fi
  if [ "$name" = heavy ]; then slot_args+=(--queue-scope "$orch"); fi
  local slot_name=$name
  if [ -n "$capture$exclusive" ]; then slot_name=heavy; slot_args+=(--exclusive); fi
  if [ -n "$exclusive" ] && [ -z "$capture" ]; then slot_args+=(--drain-command); fi
  if [ -n "$stack_ticket" ]; then slot_args+=(--stack-ticket "$stack_ticket"); fi
  if [ -n "$expected_head" ]; then slot_args+=(--stack-head "$expected_head"); fi
  if [ -n "$admission_note" ]; then slot_args+=(--admission-note "$admission_note"); fi
  local remote_command_args=("${command_args[@]}")
  if [ -n "$installed_entry" ]; then
    local installed_version
    installed_version=$(jq -er '.version' "$skills/../.codex-plugin/plugin.json")
    # remote_root is exported so the script path resolves where slot-lock starts the command.
    present+=$(remote_root_gate "$installed_version" "$installed_entry not started" "$refusal_action 78")
    present+=" export remote_root; "
    present+="test -f \"\$remote_root\"/$(printf %q "$installed_entry") || { printf 'fleet: remote vibe plugin is missing %s; lane not started\\n' $(printf %q "$installed_entry") >&2; $refusal_action 78; }; "
    remote_command_args=(sh -c 'exec node "$remote_root/$0" "$@"' "$installed_entry" "$@")
  fi
  if [ -n "$plugin_entry" ]; then
    local expected_vibe remote_preflight remote_entry remote_base
    expected_vibe=$(jq -er '.version' "$skills/../.codex-plugin/plugin.json")
    remote_preflight="$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/fleet-plugin-preflight.mjs"
    remote_entry="$remote_dir/plugins/vibe/skills/$plugin_entry"
    remote_base=(node "$remote_entry" "$@")
    remote_command_args=("${remote_base[@]}")
    present+="node $(printf %q "$remote_preflight") $(printf %q "$remote_dir") $(printf %q "$expected_vibe") || $refusal_action 78; "
  fi
  if [ -n "$wrapped_slot" ]; then
    ship+=("skills/fleet-orchestrator/scripts/heavy-payload.mjs")
    present+="test -f $(printf %q "$remote_scripts/heavy-payload.mjs") || { printf 'fleet: remote display boundary is missing; lane not started\n' >&2; $refusal_action 78; }; "
    present+="node $(printf '%q ' "$remote_scripts/heavy-payload.mjs" --preflight --cwd "$dir" "${remote_command_args[@]}")|| $refusal_action 78; "
    if [ "$wrapped_slot" = medium ]; then remote_command_args=(--medium "${remote_command_args[@]}"); fi
    if [ -n "$measurement" ]; then remote_command_args=(--measurement "$measurement" "${remote_command_args[@]}"); fi
    remote_command_args=(node "$remote_scripts/heavy-payload.mjs" "${remote_command_args[@]}")
  fi
  if [ -n "$expected_head" ]; then
    remote_command_args=(sh -c "$verify_slot_head" fleet-verify-head "$expected_head" bash "$remote_scripts/slot-lock.sh" --run-payload "${remote_command_args[@]}")
  fi
  if [ -n "$capture" ]; then
    slot_args+=(--drain-command)
    present+="export VIBE_CAPTURE_RUN=$(printf %q "$capture_run"); "
    remote_command_args=(node "$remote_scripts/capture-command.mjs" "$capture_timing" "$capture_remote_pid" "${remote_command_args[@]}")
  fi
  if [ -n "$lock_option" ]; then
    local remote_gate
    remote_gate="$(remote_root_gate "$(jq -er '.version' "$skills/../.codex-plugin/plugin.json")" "heavy build not started" "exit 78") "
    remote_line="${remote_pid_first}${present}${remote_gate}cd $(printf %q "$dir") && $gate${remote_pid_part}$(printf '%q ' bash "$remote_scripts/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"})$lock_option \"\$remote_root/skills/vibe/scripts/e2e-lock.mjs\" $(printf '%q ' "$slot_name" "$owner" "${remote_command_args[@]}")"
  else
    if [ -n "$cloud_route" ]; then
      remote_line="${cloud_prepare}${present}cd $(printf %q "$dir") || exit \$?; $gate$(printf '%q ' bash "$remote_scripts/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"} "$slot_name" "$owner" "${remote_command_args[@]}")"
    else
      remote_line="${remote_pid_first}${present}cd $(printf %q "$dir") && $gate${remote_pid_part}$(printf '%q ' bash "$remote_scripts/slot-lock.sh" ${slot_args[@]+"${slot_args[@]}"} "$slot_name" "$owner" "${remote_command_args[@]}")"
    fi
  fi
  if [ -n "$measurement" ]; then
    node "$here/fleet-run-record.mjs" measurement-reserve "$orch" "$measurement"
    if [ -n "$detached" ]; then
      slot_context=$(jq -c --argjson value "$measurement" '.measurement = $value' <<< "$slot_context")
    fi
  fi
  if [ -n "$detached" ]; then
    # The remote coordinator owns this admission for the lifetime of the detached run.
    local remote_admission="$remote_runtime/admission-$(printf '%s' "$orch" | shasum -a 256 | awk '{print $1}')"
    local detached_command description
    description=$(printf '%q ' "$@")
    detached_command=$(printf '%q ' node "$remote_scripts/slot-run.mjs" start "$remote_runtime/slot-runs" --label "$owner" --context "$slot_context" --describe "$dir" "$description" --reports "$report_json" \
      bash "$remote_scripts/fleet-admission.sh" "$remote_admission" "$owner" "$tree" "$admission_kind" "$lane_key" bash -c "$remote_line")
    mkdir -p "$orch/.fleet-slot-runs"
    touch "$orch/.fleet-slot-runs/remote-watch"
    run_remote "$detached_command"
    return
  fi
  if [ -z "$capture" ]; then
    if [ "$name" = heavy ]; then
      local remote_head_line="if head=\$(git -C $(printf %q "$dir") rev-parse HEAD 2>/dev/null); then printf 'FLEET_RUN_HEAD %s\n' \"\$head\" >&2; fi; "
      record_attached_slot "$expected_head" "$(printf '%q ' "$@")" "$dir" "$report_json" run_remote "$remote_head_line$remote_line" || refusal_code=$?
    else
      run_remote "$remote_line" || refusal_code=$?
    fi
    if [ -n "$cloud_marker" ] && { [ "$refusal_code" -eq 4 ] || [ "$refusal_code" -eq 78 ]; }; then
      local marker received
      marker=$(printf %q "$cloud_marker")
      received=$(ssh -o ConnectTimeout=10 "$REMOTE_HOST" "if test -f $marker && test ! -L $marker; then cat $marker; rm -f -- $marker; fi") || received=
      if [ "$received" = "$refusal_code" ]; then report_cloud_slot_refusal "$refusal_code" "${command_args[@]}"; fi
    fi
    return "$refusal_code"
  fi
  # Kept as a child so a signal here stops the remote slot (slot-lock stops the command and frees the slot) and the entry
  # records the remote exit: failed only when the command was stopped.
  run_remote "$remote_line" <&0 &
  local remote_job=$!
  trap 'capture_stop_remote; wait "$remote_job"; exit $?' TERM INT HUP
  wait "$remote_job"
}

# Keep attached output streaming while collecting the same evidence as a detached slot.
record_attached_slot() {
  local commit=$1 description=$2 directory=$3 reports=$4 logs status=0
  shift 4
  logs=$(mktemp -d "${TMPDIR:-/tmp}/vibe-slot-evidence.XXXXXX") || {
    echo "fleet: could not stage slot evidence; running the slot" >&2
    "$@"
    return
  }
  if ! mkfifo "$logs/out.pipe" "$logs/err.pipe"; then
    rm -rf "$logs"
    "$@"
    return
  fi
  tee "$logs/stdout" <"$logs/out.pipe" &
  local out_tee=$!
  tee "$logs/stderr" <"$logs/err.pipe" >&2 &
  local err_tee=$!
  if [ "$where" = local ]; then
    "$@" <&0 >"$logs/out.pipe" 2>"$logs/err.pipe" &
    local lane_pid=$!
    # The standalone local slot used to exec slot-lock. Forward signals to
    # that same owned process while the wrapper holds its evidence streams.
    trap 'kill -TERM "$lane_pid" 2>/dev/null || true' TERM
    trap 'kill -INT "$lane_pid" 2>/dev/null || true' INT
    trap 'kill -HUP "$lane_pid" 2>/dev/null || true' HUP
    wait "$lane_pid" || status=$?
    if [ "$status" -ge 128 ]; then wait "$lane_pid" 2>/dev/null || true; fi
    trap - TERM INT HUP
  else
    "$@" >"$logs/out.pipe" 2>"$logs/err.pipe" || status=$?
  fi
  wait "$out_tee" "$err_tee" || true
  if [ "$where" = remote ]; then
    local observed
    observed=$(sed -n 's/^FLEET_RUN_HEAD \([a-f0-9]*\)$/\1/p' "$logs/stderr" | head -n 1)
    commit=${observed:-$commit}
  fi
  if [ "$reports" != '[]' ]; then
    collect_slot_reports "$directory" "$reports" >"$logs/reports" || true
  fi
  if [ "$where" = remote ] && [ -n "${measurement_execution:-}" ]; then
    node "$here/fleet-run-record.mjs" measurement-attached "$orch" "$measurement_execution" "$status" "$logs/stderr"
  fi
  node "$here/fleet-run-record.mjs" attached "$orch" "$where" "$status" "$commit" "$logs/stdout" "$logs/stderr" "$description" "$logs/reports" >/dev/null || true
  rm -rf "$logs"
  return "$status"
}

# Use the same bounded reader after either an attached run or a capture.
collect_slot_reports() {
  if [ "$where" = remote ]; then
    local command
    command=$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/slot-run.mjs" reports "$1" "$2")
    node "$skills/vibe/scripts/run-bounded.mjs" 15 ssh -o BatchMode=yes -o ConnectTimeout=5 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$command")"
  else
    node "$here/slot-run.mjs" reports "$1" "$2"
  fi
}

record_detached_slot() {
  local state=$1
  shift
  local id proof
  if printf '%s\n' "$state" | jq -e '.input.context.measurement != null' >/dev/null 2>&1; then
    node "$here/fleet-run-record.mjs" measurement-detached "$orch" "$state"
  fi
  id=$(printf '%s\n' "$state" | jq -er 'select(.status == "finished" or .status == "failed" or .status == "orphaned") | .id' 2>/dev/null) || return 0
  proof=$(mktemp "${TMPDIR:-/tmp}/vibe-slot-evidence.XXXXXX") || proof=
  if [ -n "$proof" ] && ! "$@" "$id" >"$proof"; then
    rm -f "$proof"
    proof=
  fi
  node "$here/fleet-run-record.mjs" detached "$orch" "$where" "$state" "$proof" >/dev/null || true
  if [ -n "$proof" ]; then rm -f "$proof"; fi
}

read_remote_slot_evidence() {
  local scripts="$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts" line
  line=$(printf '%q ' node "$scripts/slot-run.mjs" evidence "$remote_runtime/slot-runs" "$1")
  node "$skills/vibe/scripts/run-bounded.mjs" 15 ssh -o BatchMode=yes -o ConnectTimeout=5 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$line")"
}

# Poll the existing target run; the status connection never owns the slot or its command.
slot_status() {
  if [ "$#" -eq 0 ]; then slot_registry; return; fi
  [ "$#" -eq 1 ] && [[ "$1" =~ ^[a-f0-9][a-f0-9-]{3,35}$ ]] || usage
  local holders
  if [ "$where" = local ]; then
    holders=$(bash "$here/slot-lock.sh" --status heavy) || return
    local state
    state=$(node "$here/slot-run.mjs" status "$orch/.fleet-slot-runs" "$1" --holders "$holders") || return
    printf '%s\n' "$state" "$holders"
    record_detached_slot "$state" node "$here/slot-run.mjs" evidence "$orch/.fleet-slot-runs"
    return
  fi
  local scripts="$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts" line
  line="holders=\$($(printf '%q ' bash "$scripts/slot-lock.sh" --status heavy)) && $(printf '%q ' node "$scripts/slot-run.mjs" status "$remote_runtime/slot-runs" "$1" --holders)\"\$holders\" && printf '%s\\n' \"\$holders\""
  local output
  output=$(node "$skills/vibe/scripts/run-bounded.mjs" 15 ssh -o BatchMode=yes -o ConnectTimeout=5 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$line")") || return
  printf '%s\n' "$output"
  record_detached_slot "${output%%$'\n'*}" read_remote_slot_evidence
}

cleanup() {
  [ $# -eq 0 ] || usage
  [ -f "$orch/board.json" ] || { echo "fleet: no board.json in $orch" >&2; exit 2; }
  if [ "$where" = local ]; then
    exec node "$skills/vibe/scripts/e2e-lock.mjs" cleanup-sweep sweep --orch-dir "$orch" --where local --state-dir "${LOCAL_STATE_DIR:-$orch/sessions}"
  fi
  # Inventory comes from Git on the owning host. Only this host queries GitHub.
  local verdict_dir status=0 expected_version remote_root remote_sweep
  verdict_dir=$(mktemp -d "${TMPDIR:-/tmp}/fleet-cleanup.XXXXXX")
  extra+=("-C" "$orch" "board.json")
  expected_version=$(jq -er '.version' "$skills/../.codex-plugin/plugin.json")
  remote_root=$remote_vibe_root
  # Only the enabled Codex installation runs the sweep. Claude is reported for diagnosis.
  local claude_query='[.[] | select((.id // "" | startswith($plugin + "@")) and .enabled != false) | .version | strings | select(test("^[0-9]+[.][0-9]+[.][0-9]+([+.-][a-zA-Z0-9.+-]+)?$"))] | unique | select(length == 1) | .[0]'
  remote_sweep="command -v codex >/dev/null 2>&1 && remote_root=$remote_root; if test -z \"\$remote_root\"; then echo \"fleet: remote cleanup skipped: no enabled Codex $own_plugin installation\" >&2; exit 1; fi; remote_version=\$(jq -er .version \"\$remote_root/.codex-plugin/plugin.json\" 2>/dev/null); if test \"\$remote_version\" != $(printf %q "$expected_version"); then claude_version=\$(claude plugin list --json 2>/dev/null | jq -er --arg plugin $(printf %q "$own_plugin") $(printf %q "$claude_query") 2>/dev/null); echo \"fleet: remote cleanup skipped: remote Codex \${remote_version:-unknown}, remote Claude \${claude_version:-unknown}, local sweep $(printf %q "$expected_version")\" >&2; exit 1; fi; node \"\$remote_root/skills/vibe/scripts/e2e-lock.mjs\" cleanup-sweep"
  run_remote "$remote_sweep requests --orch-dir $(printf %q "$remote_dir") --where remote" > "$verdict_dir/requests.json" || status=$?
  if [ "$status" -eq 0 ]; then
    node "$skills/vibe/scripts/e2e-lock.mjs" cleanup-sweep verdicts --requests "$verdict_dir/requests.json" > "$verdict_dir/cleanup-verdicts.json" || printf '{}\n' > "$verdict_dir/cleanup-verdicts.json"
    extra+=("-C" "$verdict_dir" "cleanup-verdicts.json")
    run_remote "$remote_sweep sweep --orch-dir $(printf %q "$remote_dir") --where remote --state-dir $(printf %q "$REMOTE_STATE_DIR") --verdicts $(printf %q "$remote_dir/cleanup-verdicts.json")" || status=$?
  fi
  rm -f "$verdict_dir/requests.json" "$verdict_dir/cleanup-verdicts.json"
  rmdir "$verdict_dir"
  return "$status"
}

# The review runs with the target host's installed plugin and receives target-host paths.
remote_review() {
  [ "$where" = remote ] || usage
  local resolver reviewer_args
  local hint=()
  if [ "${1:-}" = --plugin-root ]; then
    [ "$#" -ge 3 ] && [ -n "$2" ] || usage
    hint=("$2")
    shift 2
  fi
  [ "$#" -ge 1 ] || usage
  # The reviewer's own gate reads the remote program, so a remote run is checked against this program's lookups too.
  if [ "$1" = run ]; then
    local word previous= helper= worktree= target=
    for word in "$@"; do
      case "$previous" in --helper) helper=$word ;; --worktree) worktree=$word ;; --target) target=$word ;; esac
      previous=$word
    done
    node "$skills/handoff/scripts/rulings-check.mjs" --require --orch-dir "$orch" --action review --target "${helper:-reviewer}${worktree:+,$(basename "$worktree")}${target:+,$target}" --launch review --worktree "$worktree" || return 76
  fi
  resolver=$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/codex-session.mjs" verified-plugin-root ${hint[@]+"${hint[@]}"})
  reviewer_args=$(printf '%q ' "$@")
  run_remote "root=\$($resolver) || exit 78; reviewer=\"\$root/skills/vibe/scripts/dist/codex-reviewer.mjs\"; test -f \"\$reviewer\" || { echo 'fleet: Codex reviewer is missing from the enabled target installation' >&2; exit 78; }; exec node \"\$reviewer\" $reviewer_args"
}

# Observe a terminal session on its host without evaluating a caller-provided shell command.
check_terminal_launch() {
  [ "$#" -eq 1 ] && [[ "$1" =~ ^%[0-9]+$ ]] || usage
  if [ "$where" = local ]; then exec node "$here/launch-check.mjs" pane --tmux-pane "$1"; fi
  run_remote "$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/launch-check.mjs" pane --tmux-pane "$1")"
}

# Inspect or promote a waiter in the existing registry without starting a workload or installing a shipment.
slot_registry() {
  local args count
  case "$action" in
    slot-status) args=(--status) ;;
    slot-capacity)
      [ "$#" -eq 0 ] || usage
      if [ "$where" = local ] && [ "${LOCAL_HEAVY_BARRED:-}" = 1 ]; then echo unavailable; return; fi
      args=(--capacity)
      if [ "$where" = local ]; then count=${HEAVY_SLOTS:-}; else count=${REMOTE_HEAVY_SLOTS:-}; fi
      if [ -n "$count" ]; then args+=("$count"); fi ;;
    slot-waiters)
      [ "$#" -eq 0 ] || usage
      args=(--waiters heavy "$orch")
      if [ "$where" = local ]; then count=${HEAVY_SLOTS:-}; else count=${REMOTE_HEAVY_SLOTS:-}; fi
      if [ -n "$count" ]; then args+=("$count"); fi
      ;;
    slot-queue) [ "$#" -eq 0 ] || usage; args=(--queue heavy) ;;
    slot-prioritize) [ "$#" -eq 2 ] || usage; args=(--prioritize heavy "$@") ;;
  esac
  if [ "$where" = local ]; then FLEET_HOME=$FLEET_HOME exec bash "$here/slot-lock.sh" "${args[@]}"; fi
  local remote_script line
  remote_script=$(printf %q "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/slot-lock.sh")
  line="test -f $remote_script && "
  if [ -n "${REMOTE_FLEET_HOME:-}" ]; then line+="FLEET_HOME=$(printf %q "$REMOTE_FLEET_HOME") "; fi
  line+="bash $remote_script $(printf '%q ' "${args[@]}")"
  ssh -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 "$REMOTE_HOST" "${REMOTE_SHELL:-zsh -lic} $(printf %q "$line")"
}

# Stop a process on REMOTE_HOST only when that host's slot record names it with this owner (slot-stop.mjs).
stop_owned_remote() {
  [ "$#" -eq 2 ] && [[ "$1" =~ ^[0-9]+$ ]] || usage
  ship+=(skills/fleet-orchestrator/scripts/slot-stop.mjs)
  run_remote "$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/slot-stop.mjs" "$1" "$2")"
}

# Start a scratch stack on REMOTE_HOST for a writer whose lease is held here. The lead attests the owner and ticket;
# the remote helper requires a proof worktree with the exact commit and tree. No session file is shipped.
scratch_run_remote() {
  [ "$#" -eq 7 ] || usage
  local lease
  lease=$(node "$here/helpers.mjs" "$orch" proof-session --owner "$2" --ticket "$3" --worktree "$4") || return 2
  ship+=(skills/fleet-orchestrator/scripts/helpers.mjs)
  run_remote "$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/helpers.mjs" "$REMOTE_STATE_DIR" scratch-run "$1" --owner "$2" --ticket "$3" --worktree "$5" --ttl-seconds "$6" --compose-file "$7" --carried-lease "$lease")"
}

# Extend a stack scratch_run_remote started; its ledger lives on REMOTE_HOST.
scratch_renew_remote() {
  [ "$#" -eq 3 ] || usage
  ship+=(skills/fleet-orchestrator/scripts/helpers.mjs)
  run_remote "$(printf '%q ' node "$remote_dir/plugins/vibe/skills/fleet-orchestrator/scripts/helpers.mjs" "$REMOTE_STATE_DIR" scratch-renew "$1" --owner-token "$2" --ttl-seconds "$3")"
}

# Ship only the recorded choice. The target discovers both of its installed runtimes.
remote_plugin_update() {
  [ "$where" = remote ] && [ "$#" -eq 0 ] || usage
  local approval script body reason
  approval=$(jq -ec --arg plugin "$own_plugin" 'select(.choice.choice == "update" and (.choice.targets[$plugin] | type == "string")) | {choice: {choice: .choice.choice, targets: .choice.targets}}' "$orch/plugin-version.json" 2>/dev/null) || {
    reason=$(jq -er '
      if .updateChoiceCleared then "A later check found a different release and cleared the update choice."
      elif .choice.choice == "proceed" then "The recorded choice was to proceed without updating."
      elif .choice.choice == "update" then "The recorded update choice has no usable release targets."
      elif .status == "current" then "The primary check is current and its record has no update choice."
      else "The fleet record has no update choice." end
    ' "$orch/plugin-version.json" 2>/dev/null) || reason="The fleet version record is missing or unreadable."
    echo "fleet: $reason On the target, run plugin-version.mjs check. If it reports outdated, record the operator choice with choose --choice update, then run update." >&2
    return 2
  }
  ship+=(skills/vibe/scripts/plugin-version.mjs)
  script=$(printf %q "$remote_dir/plugins/vibe/skills/vibe/scripts/plugin-version.mjs")
  body=$(printf %q "$approval")
  run_remote "umask 077; choice_file=\$(mktemp) || exit 2; trap 'rm -f "\$choice_file"' EXIT; printf '%s\n' $body > "\$choice_file" && node $script update-target --state "\$choice_file""
}

case "$action" in
  plugin-update) remote_plugin_update "$@" ;;
  stop-owned) [ "$where" = remote ] || usage; stop_owned_remote "$@" ;;
  scratch-run) [ "$where" = remote ] || usage; scratch_run_remote "$@" ;;
  scratch-renew) [ "$where" = remote ] || usage; scratch_renew_remote "$@" ;;
  session) session "$@" ;;
  helper) [ "$where" = local ] || usage; exec node "$here/codex-disjoint-helper.mjs" "$orch" "$@" ;;
  slot) slot "$@" ;;
  slot-status) slot_status "$@" ;;
  review) remote_review "$@" ;;
  cleanup) cleanup "$@" ;;
  launch-check) check_terminal_launch "$@" ;;
  slot-capacity|slot-waiters|slot-queue|slot-prioritize) slot_registry "$@" ;;
  *) usage ;;
esac
