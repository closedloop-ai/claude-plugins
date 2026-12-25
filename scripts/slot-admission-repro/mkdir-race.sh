#!/bin/bash
# Four processes create the same directory at once. Counts the rounds in which more than one was told that it did.
tool=$1 rounds=$2 dir=$(mktemp -d) exits=0 prints=0
for ((i = 1; i <= rounds; i++)); do
  for j in 1 2 3 4; do
    ("$tool" -v "$dir/$i" >"$dir/$i.$j.out" 2>/dev/null; echo $? >"$dir/$i.$j.status") &
  done
  wait
  [ "$(grep -lx 0 "$dir/$i".*.status | wc -l)" -le 1 ] || exits=$((exits + 1))
  [ "$(find "$dir" -maxdepth 1 -name "$i.*.out" -size +0 | wc -l)" -le 1 ] || prints=$((prints + 1))
done
echo "$(basename "$tool") $rounds rounds: $exits with more than one exit 0, $prints with more than one 'created' line ($("$tool" --version | head -1))"
rm -rf "$dir"
