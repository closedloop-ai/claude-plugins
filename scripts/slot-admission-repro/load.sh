#!/bin/bash
# Repeats one test file until it is stopped. Appends its runs and failing test names, with any slot warning, to a log.
file=$1 log=$2 runs=0
while :; do
  out=$(mktemp)
  node --test "$file" >"$out" 2>&1; status=$?
  runs=$((runs + 1))
  { echo "run $runs of $(basename "$file"): exit $status"
    [ "$status" -eq 0 ] || grep -E '^ *✖ |not match the regular|Warning \[FLEET_LANE_UNADMITTED\]' "$out" | sort -u | cut -c1-700 | head -12
  } >>"$log"
  rm -f "$out"
done
