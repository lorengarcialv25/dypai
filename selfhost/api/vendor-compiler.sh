#!/usr/bin/env bash
# Copies the DYPAI backend compiler (the same one the cloud runs, repo
# dypai-backend-compiler) into vendor/backend-compiler, so the box compiles
# `dypai/flows/*.flow.ts` exactly like the cloud without a compiler service.
#
#   COMPILER_REPO=/path/to/dypai-backend-compiler ./vendor-compiler.sh [git-ref]
#
# The compiler is not on npm; its two runtime libraries (@dypai-ai/flow,
# @dypai-ai/workflow-core) are, and package.json pins them to the versions the
# vendored commit expects. Re-run this script to upgrade, and commit the result.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="${COMPILER_REPO:?set COMPILER_REPO to a clone of dypai-backend-compiler}"
REF="${1:-origin/main}"
SHA="$(git -C "$REPO" rev-parse "$REF")"
OUT="$HERE/vendor/backend-compiler"
rm -rf "$OUT"
mkdir -p "$OUT"
git -C "$REPO" archive "$SHA" src package.json LICENSE 2>/dev/null | tar -x -C "$OUT" \
  || git -C "$REPO" archive "$SHA" src package.json | tar -x -C "$OUT"
# Tests and the HTTP entrypoint are not needed inside the box.
rm -f "$OUT/src/cli.ts"
printf 'dypai-backend-compiler %s (%s)\n' "$SHA" "$(git -C "$REPO" log -1 --format=%cs "$SHA")" > "$OUT/VENDORED_FROM"
echo "vendored compiler $SHA → $OUT"
grep -A8 '"dependencies"' "$OUT/package.json"
