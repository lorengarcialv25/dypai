#!/usr/bin/env bash
# End-to-end smoke test of the self-host package, from zero to zero.
#
# Runs a SEPARATE install (own copy of the package, own compose project, own
# volumes, port $SMOKE_PORT) so it never touches an install in ../ — and
# deletes everything it created at the end, also on failure.
#
#   selfhost/test/smoke.sh            (needs Docker + curl + python3)
#   SMOKE_PORT=28080 SMOKE_SKIP_CRON=1 selfhost/test/smoke.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
PROJECT="dypai-smoke-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }

cleanup() {
  local code=$?
  step "down -v (cleanup)"
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nSMOKE PASSED (%d checks)\n' "$pass" || printf '\nSMOKE FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
cd "$DIR"

step "up (fresh install, secrets generated)"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
check "stack healthy: postgres, redis, garage, engine, caddy" grep -q "DYPAI is running" "$WORK/up.log"
check ".env generated with random secrets" grep -qE "^PLATFORM_ENCRYPTION_KEY=.{44}$" .env

step "storage self-test (presigned PUT/GET + multipart against the bundled S3)"
./dypai storage check | sed 's/^/     /'
ok "storage check"

step "new-app demo"
./dypai new-app demo --with-cron | sed 's/^/     /'
API="http://api.demo.localhost:$PORT"
WEB="http://demo.localhost:$PORT"

step "endpoint through the gateway"
out="$(curl -fsS "$API/api/v0/hello")"
echo "     GET /api/v0/hello → $out"
check "public endpoint answers via Caddy → engine (Host rewrite)" [ "$(echo "$out" | json 'd["ok"]')" = "True" ]
code="$(curl -s -o /dev/null -w '%{http_code}' "$WEB/any/client/route")"
check "frontend served with SPA fallback ($WEB/any/client/route → 200)" [ "$code" = "200" ]

step "auth (better-auth inside the engine)"
EMAIL="smoke-$$@example.com"; PASS="Smoke-pass-123"
out="$(curl -fsS -X POST "$API/api/v0/auth/sign-up/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"name\":\"Smoke\"}")"
uid="$(echo "$out" | json 'd["user"]["id"]')"
check "sign-up → user $uid" [ -n "$uid" ]
out="$(curl -fsS -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")"
JWT="$(echo "$out" | json 'd["jwt"]')"
check "sign-in → JWT (${JWT:0:24}…)" [ "${#JWT}" -gt 100 ]
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"wrong-password\"}")"
check "wrong password → 401" [ "$code" = "401" ]

AUTH=(-H "authorization: Bearer $JWT" -H 'content-type: application/json')
step "database endpoints with the user's JWT"
code="$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v0/notes-list")"
check "jwt endpoint without token → 401" [ "$code" = "401" ]
curl -fsS -X POST "$API/api/v0/notes-add" "${AUTH[@]}" -d '{"text":"hola desde el smoke test"}' >/dev/null
out="$(curl -fsS "$API/api/v0/notes-list" "${AUTH[@]}")"
echo "     GET /api/v0/notes-list → $out"
check "insert + select scoped to current_user_id" [ "$(echo "$out" | json 'd[0]["text"]')" = "hola desde el smoke test" ]

step "storage through the app (sign → PUT via files host → confirm → signed download)"
printf 'contenido de prueba %s' "$$" > "$WORK/file.txt"
SIZE="$(wc -c < "$WORK/file.txt" | tr -d ' ')"
out="$(curl -fsS -X POST "$API/api/v0/upload" "${AUTH[@]}" \
  -d "{\"file_path\":\"nota.txt\",\"content_type\":\"text/plain\",\"size_bytes\":$SIZE}")"
PUT_URL="$(echo "$out" | json 'd["upload_url"]')"; SP="$(echo "$out" | json 'd["storage_path"]')"
echo "     upload_url host: $(echo "$PUT_URL" | cut -d/ -f3)   storage_path: $SP"
code="$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H 'content-type: text/plain' --data-binary @"$WORK/file.txt" "$PUT_URL")"
check "presigned PUT (root-level file, browser-style URL normalisation) → 200" [ "$code" = "200" ]
out="$(curl -fsS -X POST "$API/api/v0/upload" "${AUTH[@]}" \
  -d "{\"file_path\":\"nota.txt\",\"storage_path\":\"$SP\",\"filename\":\"nota.txt\",\"size_bytes\":$SIZE,\"confirm\":true}")"
check "confirm → storage.objects row ($(echo "$out" | json 'd["file_id"]'))" [ "$(echo "$out" | json 'd["status"]')" = "completed" ]
out="$(curl -fsS -X POST "$API/api/v0/download" "${AUTH[@]}" -d '{"file_path":"nota.txt"}')"
GET_URL="$(echo "$out" | json 'd["signed_url"]')"
got="$(curl -fsS "$GET_URL")"
check "signed download returns the same bytes" [ "$got" = "$(cat "$WORK/file.txt")" ]
out="$(curl -fsS -X POST "$API/api/v0/file-read" "${AUTH[@]}" -d '{"file_path":"nota.txt"}')"
got="$(echo "$out" | python3 -c 'import sys,json,base64; print(base64.b64decode(json.load(sys.stdin)["content"]).decode())')"
check "server-side read inside the engine returns the same bytes" [ "$got" = "$(cat "$WORK/file.txt")" ]

if [ -z "${SMOKE_SKIP_CRON:-}" ]; then
  step "cron (every minute → endpoint tick → public.ticks)"
  n=0
  for i in $(seq 1 45); do
    n="$(docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d app_demo -Atc 'SELECT count(*) FROM public.ticks')"
    [ "$n" -ge 1 ] && break
    sleep 2
  done
  [ "$n" -ge 1 ] || fail "cron did not fire within 90 s"
  st="$(docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d app_demo -Atc "SELECT string_agg(status, ',') FROM system.schedule_runs")"
  ok "cron fired ($n tick(s), schedule_runs: $st)"
fi

step "status"
./dypai status | sed 's/^/     /'
ok "status lists the app with its storage usage"
