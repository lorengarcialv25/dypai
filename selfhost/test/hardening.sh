#!/usr/bin/env bash
# Hardening test of the self-host package: per-app database roles, email via
# SMTP (to a local Mailpit, never to a real address), Caddy security headers,
# doctor, HTTPS with Caddy's internal CA, and a backup → wipe → restore
# round trip. Same isolation as smoke.sh: its own copy, compose project,
# volumes and port; everything is deleted at the end.
#
#   selfhost/test/hardening.sh            (needs Docker + curl + python3)
#   SMOKE_PORT=28383 selfhost/test/hardening.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
HTTPS_PORT="$((PORT + 363))"
PROJECT="dypai-hard-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"
MAILPIT="$PROJECT-mailpit"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
has() { grep -qi -- "$2" <<<"$1"; }
lacks() { ! grep -qi -- "$2" <<<"$1"; }
pg() { docker compose -p "$PROJECT" exec -T postgres "$@"; }

cleanup() {
  local code=$?
  step "cleanup"
  docker rm -f "$MAILPIT" >/dev/null 2>&1 || true
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  # Whatever is left (e.g. .env unreadable): remove by compose label.
  local f="label=com.docker.compose.project=$PROJECT"
  docker ps -aq --filter "$f" | xargs docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "$f" | xargs docker volume rm >/dev/null 2>&1 || true
  docker network ls -q --filter "$f" | xargs docker network rm >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nHARDENING PASSED (%d checks)\n' "$pass" || printf '\nHARDENING FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./backups --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export ENGINE_SRC DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$HTTPS_PORT"
cd "$DIR"

step "up + two apps"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
check ".env has PROJECT_SQL_ROLE_SECRET and APP_PUBLIC_URL_TEMPLATE" \
  bash -c "grep -qE '^PROJECT_SQL_ROLE_SECRET=.{64}$' .env && grep -q '^APP_PUBLIC_URL_TEMPLATE=http://{slug}.localhost:$PORT$' .env"
./dypai new-app demo | sed 's/^/     /'
./dypai new-app other | sed 's/^/     /'
API="http://api.demo.localhost:$PORT"
API_B="http://api.other.localhost:$PORT"

step "per-app database role"
SR="$(./dypai keys demo | awk '/^service_role:/ {print $2}')"
sqlq() { curl -sS -X POST "$API/api/v0/admin/db/sql" -H "authorization: Bearer $SR" -H 'content-type: application/json' -d "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1")"; }
out="$(sqlq 'SELECT current_user AS cu, session_user AS su')"
echo "     admin/db/sql as service key → $out"
check "app SQL runs as tenant_app_demo, not postgres" [ "$(echo "$out" | json 'd[0]["su"]')" = "tenant_app_demo" ]
# Passes the engine's text filter; only PostgreSQL's privileges stop it now.
out="$(sqlq "SELECT current_setting('data_directory') AS d")"
echo "     current_setting('data_directory') → $out"
check "superuser-only settings are refused by PostgreSQL" has "$out" "no permission"
out="$(sqlq 'ALTER ROLE tenant_app_demo SUPERUSER')"
check "cannot make itself superuser ($(echo "$out" | head -c 80))" lacks "$out" '^\['


SECRET="$(grep '^PROJECT_SQL_ROLE_SECRET=' .env | cut -d= -f2)"
pw() { python3 -c 'import hmac,hashlib,base64,sys; print(base64.urlsafe_b64encode(hmac.new(sys.argv[1].encode(),("dypai-tenant-sql:v1:"+sys.argv[2]).encode(),hashlib.sha256).digest()).decode().rstrip("="))' "$SECRET" "$1"; }
PW_A="$(pw tenant_app_demo)"
as_a() { pg env PGPASSWORD="$PW_A" psql -h 127.0.0.1 -U tenant_app_demo -d "$1" -Atc "$2" 2>&1; }
check "tenant_app_demo logs in to its own database" [ "$(as_a app_demo 'SELECT 1')" = "1" ]
out="$(as_a app_other 'SELECT count(*) FROM public.notes' || true)"
echo "     tenant_app_demo → app_other: $out"
check "app demo cannot connect to app other's database" grep -q "permission denied for database" <<<"$out"
out="$(as_a dypai_registry 'SELECT count(*) FROM projects' || true)"
check "app demo cannot connect to the registry (keys of every app)" grep -q "permission denied for database" <<<"$out"
out="$(as_a app_demo 'UPDATE system.endpoints SET name = name' || true)"
echo "     UPDATE system.endpoints → $out"
check "platform schemas are read-only for the app" grep -q "permission denied" <<<"$out"

step "apps still work under the role (endpoints, auth, crons)"
EMAIL="hard-$$@example.test"; PASS="Hard-pass-123"
curl -fsS -X POST "$API/api/v0/auth/sign-up/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"name\":\"Hard\"}" >/dev/null
JWT="$(curl -fsS -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" | json 'd["jwt"]')"
AUTH=(-H "authorization: Bearer $JWT" -H 'content-type: application/json')
curl -fsS -X POST "$API/api/v0/notes-add" "${AUTH[@]}" -d '{"text":"antes de la copia"}' >/dev/null
out="$(curl -fsS "$API/api/v0/notes-list" "${AUTH[@]}")"
check "insert + select through dypai_database as the tenant role" [ "$(echo "$out" | json 'd[0]["text"]')" = "antes de la copia" ]
out="$(curl -fsS "$API_B/api/v0/hello")"
check "app other answers" [ "$(echo "$out" | json 'd["ok"]')" = "True" ]
printf 'fichero de la copia %s' "$$" > "$WORK/file.txt"
SIZE="$(wc -c < "$WORK/file.txt" | tr -d ' ')"
out="$(curl -fsS -X POST "$API/api/v0/upload" "${AUTH[@]}" -d "{\"file_path\":\"copia.txt\",\"content_type\":\"text/plain\",\"size_bytes\":$SIZE}")"
PUT_URL="$(echo "$out" | json 'd["upload_url"]')"; SP="$(echo "$out" | json 'd["storage_path"]')"
curl -fsS -X PUT -H 'content-type: text/plain' --data-binary @"$WORK/file.txt" "$PUT_URL" >/dev/null
curl -fsS -X POST "$API/api/v0/upload" "${AUTH[@]}" \
  -d "{\"file_path\":\"copia.txt\",\"storage_path\":\"$SP\",\"filename\":\"copia.txt\",\"size_bytes\":$SIZE,\"confirm\":true}" >/dev/null
ok "file uploaded (copia.txt)"

step "email through SMTP (local Mailpit)"
docker run -d --rm --name "$MAILPIT" --network "${PROJECT}_default" --network-alias mailpit -p 127.0.0.1::8025 axllent/mailpit:v1.21 >/dev/null
MP="http://$(docker port "$MAILPIT" 8025 | head -1)"
for _ in $(seq 1 30); do curl -fsS "$MP/api/v1/info" >/dev/null 2>&1 && break; sleep 1; done
./dypai mail setup --host mailpit --port 1025 --secure false --from "Mi Servidor <noreply@box.test>" | sed 's/^/     /'
./dypai mail test probe@example.test | sed 's/^/     /'
mp_find() { curl -fsS "$MP/api/v1/search?query=$(python3 -c 'import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))' "$1")"; }
check "./dypai mail test delivered" [ "$(mp_find 'to:probe@example.test' | json 'd["messages_count"]')" -ge 1 ]
curl -fsS -X POST "$API/api/v0/auth/request-password-reset" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"redirectTo\":\"http://demo.localhost:$PORT/reset-password\"}" >/dev/null
n=0; for _ in $(seq 1 20); do n="$(mp_find "to:$EMAIL" | json 'd["messages_count"]')"; [ "$n" -ge 1 ] && break; sleep 1; done
check "password-reset email sent by the engine via SMTP" [ "$n" -ge 1 ]
ID="$(mp_find "to:$EMAIL" | json 'd["messages"][0]["ID"]')"
msg="$(curl -fsS "$MP/api/v1/message/$ID")"
from="$(echo "$msg" | json 'd["From"]["Address"]')"
check "sender is MAIL_FROM ($from)" [ "$from" = "noreply@box.test" ]
check "reset link points to the app's own domain" has "$msg" "http://demo.localhost:$PORT"
check "no link to dypai.app in the email" lacks "$msg" "dypai\.app"
# A dypai_mail step in an endpoint.
pg psql -U postgres -d app_demo -qc "INSERT INTO system.endpoints (name, description, method, workflow_code, execution_config, is_active) VALUES ('mail-me', 'test', 'POST',
  '{\"schema_version\":\"2.0\",\"edges\":[],\"nodes\":[{\"id\":\"main\",\"is_return\":true,\"node_type\":\"dypai_mail\",\"parameters\":{\"to\":\"\${input.email}\",\"subject\":\"Hola desde un endpoint\",\"body_type\":\"text\",\"text\":\"cuerpo\"}}]}',
  '{\"triggers\":{\"http_api\":{\"enabled\":true,\"auth_mode\":\"jwt\"}}}', true)"
out="$(curl -sS -X POST "$API/api/v0/mail-me" "${AUTH[@]}" -d '{"email":"node@example.test"}')"
echo "     POST /api/v0/mail-me → $out"
n=0; for _ in $(seq 1 20); do n="$(mp_find 'to:node@example.test' | json 'd["messages_count"]')"; [ "$n" -ge 1 ] && break; sleep 1; done
check "dypai_mail node delivered via SMTP (no Resend, no control plane)" [ "$n" -ge 1 ]

step "gateway hardening (Caddy)"
hdrs="$(curl -sS -D - -o /dev/null "$API/api/v0/hello")"
check "nosniff header" has "$hdrs" '^x-content-type-options: nosniff'
check "referrer policy header" has "$hdrs" '^referrer-policy:'
check "no Server header" lacks "$hdrs" '^server:'
for p in /internal/schedules/sync /_hooks/send-email /metrics; do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API$p")"
  check "platform-only route $p → 404 from outside" [ "$code" = "404" ]
done
code="$(head -c 2000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary @- "http://api.demo.localhost:$PORT/api/v0/hello" || true)"
check "API body limit configurable (2 MB accepted under default 100MB → $code)" [ "$code" != "413" ]
./dypai doctor > "$WORK/doctor.log" 2>&1 || { cat "$WORK/doctor.log"; fail "doctor"; }
sed 's/^/     /' "$WORK/doctor.log" | tail -8
ok "doctor runs (local mode)"

step "backup → wipe → restore"
./dypai backup | sed 's/^/     /'
BK="$(ls -1t backups/dypai-backup-*.tar.gz | head -1)"
check "backup file is private (600)" [ "$(stat -c %a "$BK" 2>/dev/null || stat -f %Lp "$BK")" = "600" ]
list="$(tar -tzf "$BK")"
check "backup has the app databases" has "$list" '^\./db/app_demo.dump$'
check "backup has the registry" has "$list" '^\./db/dypai_registry.dump$'
check "backup has stored files" has "$list" '^\./files/dypai-private/.'
check "backup has .env" has "$list" '^\./env.secret$'
# Damage after the backup: must disappear on restore.
curl -fsS -X POST "$API/api/v0/notes-add" "${AUTH[@]}" -d '{"text":"despues de la copia"}' >/dev/null
./dypai restore "$BK" --yes > "$WORK/restore.log" 2>&1 || { tail -40 "$WORK/restore.log"; fail "restore"; }
sed 's/^/     /' "$WORK/restore.log" | tail -6
out="$(curl -fsS "$API/api/v0/notes-list" "${AUTH[@]}")"
echo "     notes after restore → $out"
check "data is back as of the backup, with the SAME user session (JWT still valid)" \
  [ "$(echo "$out" | json '[n["text"] for n in d]')" = "['antes de la copia']" ]
out="$(curl -fsS -X POST "$API/api/v0/download" "${AUTH[@]}" -d '{"file_path":"copia.txt"}')"
got="$(curl -fsS "$(echo "$out" | json 'd["signed_url"]')")"
check "stored file restored byte for byte" [ "$got" = "$(cat "$WORK/file.txt")" ]
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")"
check "sign-in after restore → 200" [ "$code" = "200" ]
out="$(sqlq 'SELECT session_user AS su')"
check "per-app role still enforced after restore" [ "$(echo "$out" | json 'd[0]["su"]')" = "tenant_app_demo" ]

step "HTTPS with Caddy's internal CA (TLS_MODE=internal)"
python3 - <<'EOF'
import re
p = ".env"; s = open(p).read()
s = re.sub(r"^PUBLIC_SCHEME=.*$", "PUBLIC_SCHEME=https", s, flags=re.M)
s += "\nTLS_MODE=internal\n"
open(p, "w").write(s)
EOF
./dypai caddy
HAPI="https://api.demo.localhost:$HTTPS_PORT"
for _ in $(seq 1 20); do curl -ksf "$HAPI/api/v0/hello" >/dev/null 2>&1 && break; sleep 1; done
hdrs="$(curl -ksS -D - -o /dev/null "$HAPI/api/v0/hello")"
check "HTTPS answers with HSTS" grep -qi '^strict-transport-security: max-age=31536000' <<<"$hdrs"
loc="$(curl -sS -o /dev/null -w '%{redirect_url}' "http://api.demo.localhost:$PORT/api/v0/hello")"
# Caddy's automatic redirect drops a non-standard HTTPS port (the test uses
# $HTTPS_PORT; a real server uses 443, where the URL is exactly this).
check "HTTP redirects to HTTPS ($loc)" has "$loc" "^https://api.demo.localhost[:/]"
issuer="$(echo | openssl s_client -connect "127.0.0.1:$HTTPS_PORT" -servername api.demo.localhost 2>/dev/null | openssl x509 -noout -issuer 2>/dev/null || true)"
check "certificate issued by Caddy's local CA ($issuer)" grep -qi "caddy" <<<"$issuer"
./dypai doctor > "$WORK/doctor2.log" 2>&1 || true
grep -E "HTTPS:" "$WORK/doctor2.log" | head -3 | sed 's/^/     /'
check "doctor reads the certificate" grep -q "HTTPS: certificate by" "$WORK/doctor2.log"
