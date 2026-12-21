#!/usr/bin/env bash
# Usage: load-check.sh [--evaluate <load1> <cores>]. Exits 4 when load or memory queues the run.
# FLEET_FORCE_HERE=1 runs a bounded overload here only with an operator-set FLEET_FORCE_REASON.
# A load above four times the core count is never admitted. --evaluate exposes the pure policy for tests;
# fleet.sh never passes it, so heavy and medium slots read the executing host.
set -euo pipefail

check_memory() {
  local pressure free_percent ram processes vm share max_share pid executable pid_count=0
  local pids=() vm_pids=() refused=0
  if [ "$(uname -s)" != Darwin ]; then
    echo "load-check: host memory pressure and Docker VM memory readings unavailable on $(hostname)" >&2
    return 0
  fi
  pressure=$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null) || pressure=
  case "$pressure" in
    1)
      free_percent=$(sysctl -n kern.memorystatus_level 2>/dev/null) || free_percent=
      if ! [[ "$free_percent" =~ ^([0-9]|[1-9][0-9]|100)$ ]]; then
        echo "load-check: host free-memory reading unavailable on $(hostname)" >&2
      elif [ "$free_percent" -lt 10 ]; then
        echo "load-check: host free memory is ${free_percent}% on $(hostname), below 10%; queueing this check until memory is available" >&2
        refused=4
      fi ;;
    2|4)
      local level=warning
      [ "$pressure" = 2 ] || level=critical
      echo "load-check: host memory pressure is $level on $(hostname); queueing this check until pressure subsides" >&2
      refused=4 ;;
    *) echo "load-check: host memory pressure reading unavailable on $(hostname)" >&2 ;;
  esac

  # Read the VM from the host so a hung Docker daemon cannot stall admission.
  if processes=$(ps -ww -ax -o pid= -o comm= 2>/dev/null); then
    while read -r pid executable; do
      case "${executable##*/}" in
        com.docker.virtualization|com.docker.krun|com.docker.vmm|com.docker.hyperkit) ;;
        hyperkit) [[ "$executable" == */Docker.app/*/hyperkit ]] || continue ;;
        com.apple.Virtualization.VirtualMachine)
          # Apple's XPC service also hosts non-Docker VMs. Match Docker's open disk.
          lsof -b -w -p "$pid" -Fn 2>/dev/null | awk '/^n.*\/Docker\.(raw|qcow2)$/ { found=1 } END { exit !found }' || continue ;;
        *) continue ;;
      esac
      pids+=(-pid "$pid")
      vm_pids+=("$pid")
      pid_count=$((pid_count + 1))
    done <<<"$processes"
  fi
  if [ "$refused" -eq 4 ]; then
    report_docker_restart ${vm_pids[@]+"${vm_pids[@]}"}
    return 4
  fi
  ram=$(sysctl -n hw.memsize 2>/dev/null) || ram=
  if [ "$pid_count" -eq 0 ] || ! [[ "$ram" =~ ^[1-9][0-9]*$ ]] ||
    ! vm=$(LC_ALL=C top -l 1 -F -R "${pids[@]}" -stats pid,mem 2>/dev/null); then
    echo "load-check: Docker VM memory reading unavailable on $(hostname)" >&2
    return 0
  fi
  max_share=${MAX_DOCKER_VM_MEMORY_PERCENT:-75}
  if ! awk -v max="$max_share" 'BEGIN { exit !(max ~ /^[0-9]+([.][0-9]+)?$/ && max > 0 && max <= 100) }'; then
    echo "load-check: invalid MAX_DOCKER_VM_MEMORY_PERCENT; using 75%" >&2
    max_share=75
  fi
  # MEM is the footprint. CMPRS can overlap it and exceed the host compressor total.
  # Require a readable footprint for every matched VM before comparing with host RAM.
  share=$(LC_ALL=C awk -v ram="$ram" -v expected="$pid_count" -v max="$max_share" '
    function bytes(value,   unit, scale) {
      sub(/[+-]$/, "", value)
      if (value !~ /^[0-9]+([.][0-9]+)?[BKMGT]?$/) return -1
      unit = substr(value, length(value), 1)
      scale = index("BKMGT", unit)
      return (value + 0) * 1024 ^ (scale > 0 ? scale - 1 : 0)
    }
    $1 ~ /^[0-9]+$/ && NF == 2 {
      footprint = bytes($2)
      if (footprint > 0) { total += footprint; count++ }
    }
    END {
      if (count != expected) exit 1
      if (100 * total / ram > max) printf "%.1f", 100 * total / ram
    }
  ' <<<"$vm") || {
    echo "load-check: Docker VM memory reading unavailable on $(hostname)" >&2
    return 0
  }
  if [ -n "$share" ]; then
    echo "load-check: Docker VM footprint is ${share}% of host RAM on $(hostname), over ${max_share}%; queueing this check until memory is available" >&2
    report_docker_restart "${vm_pids[@]}"
    return 4
  fi
}

# RSS is resident KiB. The admission threshold still uses footprint; compressed memory is not added to either.
report_docker_restart() {
  [ "$#" -gt 0 ] || { echo "load-check: Docker VM resident memory unavailable" >&2; return 0; }
  local pid rss total=0 valid=1
  for pid in "$@"; do
    rss=$(LC_ALL=C ps -p "$pid" -o rss= 2>/dev/null) || rss=
    if [[ "$rss" =~ ^[[:space:]]*([0-9]+)[[:space:]]*$ ]]; then
      total=$((total + 10#${BASH_REMATCH[1]}))
    else valid=0; fi
  done
  if [ "$valid" = 1 ]; then
    LC_ALL=C awk -v kb="$total" 'BEGIN { printf "load-check: Docker VM resident memory is %.2f GiB (%d KiB)\n", kb / 1048576, kb }' >&2
  else echo "load-check: Docker VM resident memory unavailable" >&2; fi
  if [ "$restart" = allowed ]; then
    echo "load-check: the standing cleanup ruling allows restarting Docker here to release its VM memory" >&2
  else echo "load-check: restarting Docker to release its VM memory needs the operator" >&2; fi
}

restart=operator
restart_args=()
if [ "${1:-}" = --docker-restart-allowed ]; then
  restart=allowed
  restart_args=(--docker-restart-allowed)
  shift
fi
if [ "${1:-}" = --wait-seconds ]; then
  [ "$#" -eq 2 ] && [[ "$2" =~ ^[1-9][0-9]*$ ]] || exit 2
  deadline=$((SECONDS + $2))
  cadence=${SLOT_LOCK_POLL_SECONDS:-20}
  [[ "$cadence" =~ ^[1-9][0-9]*$ ]] || cadence=20
  while :; do
    reason=0
    bash "$0" ${restart_args[@]+"${restart_args[@]}"} || reason=$?
    [ "$reason" -eq 4 ] || exit "$reason"
    left=$((deadline - SECONDS))
    [ "$left" -gt 0 ] || exit 4
    if [ "$left" -lt "$cadence" ]; then sleep "$left"; else sleep "$cadence"; fi
  done
fi
if [ "${1:-}" = --evaluate ]; then
  [ "$#" -eq 3 ] || { echo "Usage: load-check.sh [--evaluate <load1> <cores>]" >&2; exit 2; }
  reading="$2 $3"
elif [ "$#" -eq 0 ]; then
  if [ -r /proc/loadavg ]; then load=$(cut -d' ' -f1 /proc/loadavg); else load=$(sysctl -n vm.loadavg | awk '{print $2}'); fi
  reading="$load $(getconf _NPROCESSORS_ONLN)"
else
  echo "Usage: load-check.sh [--evaluate <load1> <cores>]" >&2
  exit 2
fi
read -r load cores <<<"$reading"
max=${MAX_LOAD_PER_CORE:-1.5}
hard=4
if [ "${FLEET_FORCE_HERE:-}" = 1 ] && [ -z "${FLEET_FORCE_REASON:-}" ]; then
  echo "load-check: FLEET_FORCE_HERE=1 requires an operator-set reason; refusing load $load on $cores cores" >&2
  exit 4
fi
if awk -v l="$load" -v c="$cores" -v h="$hard" 'BEGIN { exit !(c > 0 && l / c > h) }'; then
  echo "load-check: load $load on $cores cores is over the hard ceiling of $hard per core on $(hostname); refusing even with FLEET_FORCE_HERE=1" >&2
  exit 4
fi
if awk -v l="$load" -v c="$cores" -v m="$max" 'BEGIN { exit !(c > 0 && l / c > m) }'; then
  if [ "${FLEET_FORCE_HERE:-}" = 1 ]; then
    echo "load-check: load $load on $cores cores is over $max per core; running here because FLEET_FORCE_HERE=1; force reason: $FLEET_FORCE_REASON" >&2
  else
    echo "load-check: load $load on $cores cores is over $max per core on $(hostname); run this heavy check on the other machine (fleet.sh <orchDir> local|remote slot heavy ...)" >&2
    exit 4
  fi
fi
if [ "$#" -eq 0 ]; then check_memory; fi
