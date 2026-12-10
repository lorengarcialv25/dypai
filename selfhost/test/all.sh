#!/usr/bin/env bash
# Runs the eight end-to-end tests of the self-host package one after another.
# Each one builds its own throwaway install from zero and deletes it at the
# end, so they never overlap (one stack at a time: they need ~3-4 GB of RAM).
#   selfhost/test/all.sh                  all eight
#   selfhost/test/all.sh hardening edit   only those, in that order
#   SMOKE_PORT=28080 selfhost/test/all.sh
# Stops at the first failure. Needs Docker, curl, python3, bun (or node >= 22.18).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
tests=("$@")
[ ${#tests[@]} -gt 0 ] || tests=(smoke hardening import edit credentials security panel domains)

results=()
for t in "${tests[@]}"; do
  script="$HERE/$t.sh"
  [ -x "$script" ] || { echo "unknown test: $t" >&2; exit 2; }
  printf '\n################ %s ################\n' "$t"
  start=$SECONDS
  if "$script"; then
    results+=("PASS  $t ($((SECONDS - start))s)")
  else
    results+=("FAIL  $t ($((SECONDS - start))s)")
    printf '\n%s\n' "${results[@]}"
    exit 1
  fi
done
printf '\n%s\n' "${results[@]}"
echo "ALL SELF-HOST TESTS PASSED"
