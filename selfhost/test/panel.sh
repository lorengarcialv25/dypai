#!/usr/bin/env bash
# End-to-end test of the web panel at admin.<domain>/ (panel-ui, api/src/panel):
# login, sessions and their expiry, CSRF, lockout per IP, security headers,
# «Crear app», the token only behind a session, credentials without values,
# token rotation (the old one stops working in the MCP) and ./dypai panel.
#
# Like edit.sh: a SEPARATE install (own copy, compose project, volumes and
# port), deleted at the end, also on failure. Short session (30 s) and lock
# (2 s) so the expiry and lockout checks do not take minutes.
#
#   selfhost/test/panel.sh            (needs Docker, curl, python3, bun or node >= 22.18)
#   SMOKE_PORT=28580 selfhost/test/panel.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18580}"
PROJECT="dypai-panel-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"
SECRET_VALUE="panel-secret-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
KEY_VALUE="sk-panel-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
TTL=30

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
not() { ! "$@"; }
has() { local t="$1"; shift; local w; for w in "$@"; do grep -qF -- "$w" <<<"$t" || return 1; done; }
lacks() { local t="$1"; shift; local w; for w in "$@"; do ! grep -qF -- "$w" <<<"$t" || return 1; done; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }

cleanup() {
  local code=$?
  if [ -n "${KEEP_BOX:-}" ]; then echo "KEEP_BOX: left running in $DIR (project $PROJECT)"; return; fi
  step "down -v (cleanup)"
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nPANEL TEST PASSED (%d checks)\n' "$pass" || printf '\nPANEL TEST FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./api/node_modules --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
# Shell variables win over .env in compose interpolation.
export PANEL_SESSION_TTL="$TTL" PANEL_LOCK_SECONDS=2
cd "$DIR"
ADMIN="http://admin.localhost:$PORT"
RUNNER="$(command -v bun || command -v node)"
COOKIE_NAME="dypai_panel"

# HTTP helpers: code + body in $WORK/out, headers in $WORK/hdr.
req() { # req METHOD PATH [curl args…] → prints the status code
  local m="$1" p="$2"; shift 2
  curl -s -o "$WORK/out" -D "$WORK/hdr" -w '%{http_code}' -X "$m" "$@" "$ADMIN$p"
}
login() { # login USER PASSWORD → session in $WORK/cookie + $WORK/csrf (works inside $(…)); prints the status code
  local code
  code="$(req POST /panel/api/login -H 'content-type: application/json' \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"user": sys.argv[1], "password": sys.argv[2]}))' "$1" "$2")")"
  if [ "$code" = "200" ]; then
    grep -i "^set-cookie: $COOKIE_NAME=" "$WORK/hdr" | head -1 | sed -E "s/^[^=]+=([^;]*);.*/\1/" | tr -d '\r' > "$WORK/cookie"
    json 'd["csrf"]' < "$WORK/out" > "$WORK/csrf"
  fi
  echo "$code"
}
relogin() { [ "$(login admin "$1")" = "200" ] || fail "login"; }
cookie() { cat "$WORK/cookie"; }
sess() { local m="$1" p="$2"; shift 2; req "$m" "$p" -H "cookie: $COOKIE_NAME=$(cookie)" "$@"; }
sess_w() { local m="$1" p="$2"; shift 2; sess "$m" "$p" -H "x-csrf-token: $(cat "$WORK/csrf")" -H 'content-type: application/json' "$@"; }
mcp_list() { DYPAI_URL="$ADMIN" DYPAI_TOKEN="$1" "$RUNNER" "$DIR/mcp/dypai-mcp.ts" list >"$WORK/mcp.out" 2>&1; }

step "up: the panel user and password are shown at the end"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
tail -6 "$WORK/up.log" | sed 's/^/     /'
check "up prints the panel address" grep -q "Tu panel: $ADMIN" "$WORK/up.log"
check "up prints the user (admin)" grep -qE "Usuario: +admin" "$WORK/up.log"
PW="$(sed -n 's/^  Contraseña: \([a-z0-9-]\{23\}\)$/\1/p' "$WORK/up.log" | head -1)"
check "up prints a generated password" [ -n "$PW" ]
check "the password is not stored in .env" not grep -qF "$PW" .env
hash="$(docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d dypai_registry -Atc "SELECT value FROM selfhost_panel WHERE key='panel_password'")"
check "stored as an argon2id hash" grep -q '^\$argon2id\$' <<<"$hash"
./dypai up >"$WORK/up2.log" 2>&1 || fail "second up"
check "a second up does not show (or change) the password" not grep -qF "$PW" "$WORK/up2.log"
out="$(./dypai panel)"
check "./dypai panel: address and user" has "$out" "admin.localhost:$PORT" "Usuario: admin"
TOKEN="$(./dypai token 2>/dev/null)"

step "security headers"
code="$(req GET /)"
check "panel page served without a session (HTTP $code)" [ "$code" = "200" ]
check "page has no token in it" not grep -qF "$TOKEN" "$WORK/out"
check "CSP: strict, frame-ancestors 'none'" grep -qi "^content-security-policy: default-src 'none'; script-src 'self';.*frame-ancestors 'none'" "$WORK/hdr"
check "CSP: no unsafe-inline / unsafe-eval" not grep -qi "unsafe-" "$WORK/hdr"
check "X-Frame-Options DENY" grep -qi "^x-frame-options: DENY" "$WORK/hdr"
check "nosniff + no Server header" sh -c 'grep -qi "^x-content-type-options: nosniff" "$1" && ! grep -qi "^server:" "$1"' _ "$WORK/hdr"
check "Referrer-Policy and COOP" sh -c 'grep -qi "^referrer-policy:" "$1" && grep -qi "^cross-origin-opener-policy: same-origin" "$1"' _ "$WORK/hdr"
check "the page loads no inline script or style" not grep -qiE "<script>|<script [^>]*>[^<]|<style|style=" "$WORK/out"
BUNDLE="$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' "$WORK/out" | head -1)"
CSS="$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.css' "$WORK/out" | head -1)"
code="$(req GET "$BUNDLE")"
check "the panel's script ($BUNDLE) served as JavaScript, cached for good" sh -c '[ "$1" = 200 ] && grep -qi "^content-type: text/javascript" "$2" && grep -qi "^cache-control:.*immutable" "$2"' _ "$code" "$WORK/hdr"
code="$(req GET "$CSS")"
check "its styles served as CSS" sh -c '[ "$1" = 200 ] && grep -qi "^content-type: text/css" "$2"' _ "$code" "$WORK/hdr"
font="$(grep -oE '/assets/dm-sans-latin-wght-normal-[A-Za-z0-9_-]+\.woff2' "$WORK/out" | head -1)"
[ -n "$font" ] || font="$(dirname "$CSS")/$(grep -oE 'dm-sans-latin-wght-normal-[A-Za-z0-9_-]+\.woff2' "$WORK/out" | head -1)"
check "the font is packed in the box, not from a CDN ($font)" sh -c '[ -n "$1" ] && [ "$(curl -s -o /dev/null -w "%{http_code}" "$2$1")" = 200 ] && ! grep -qiE "fonts.googleapis|fonts.gstatic" "$3"' _ "$font" "$ADMIN" "$WORK/out"
code="$(req GET /dominio/demo/nuevo)"
check "a screen's own address gives the panel page (HTTP $code)" sh -c '[ "$1" = 200 ] && grep -q "<div id=\"root\">" "$2"' _ "$code" "$WORK/out"
for p in /assets/../.env /assets/x.ts /nada /index.html; do
  code="$(req GET "$p")"
  check "GET $p → 404 (HTTP $code)" [ "$code" = "404" ]
done
code="$(req GET /panel/api/apps)"
check "API answers carry the CSP too, and no-store" sh -c 'grep -qi "^content-security-policy:" "$1" && grep -qi "^cache-control: no-store" "$1"' _ "$WORK/hdr"

step "without a session everything is 401"
for p in /panel/api/session /panel/api/apps /panel/api/connect /panel/api/settings /v1/apps /v1/apps/demo/credentials; do
  code="$(req GET "$p")"
  check "GET $p → 401 (HTTP $code)" [ "$code" = "401" ]
done
for p in /panel/api/apps /panel/api/token/rotate /panel/api/logout /v1/import-cloud; do
  code="$(req POST "$p" -H 'content-type: application/json' -d '{}')"
  check "POST $p → 401 (HTTP $code)" [ "$code" = "401" ]
done
code="$(req GET /panel/api/connect -H "cookie: $COOKIE_NAME=made-up-session")"
check "a made-up session cookie → 401" [ "$code" = "401" ]
check "the token appears in no unauthenticated answer" not grep -qF "$TOKEN" "$WORK/out"

step "login"
check "wrong password → 401" [ "$(login admin wrong-password-123)" = "401" ]
check "message in plain Spanish" grep -q "Usuario o contraseña incorrectos" "$WORK/out"
check "wrong user → 401" [ "$(login root "$PW")" = "401" ]
code="$(req POST /panel/api/login -H 'content-type: text/plain' -d "{\"user\":\"admin\",\"password\":\"$PW\"}")"
check "login without JSON content-type (cross-site form) → 403" [ "$code" = "403" ]
code="$(req POST /panel/api/login -H 'content-type: application/json' -H 'origin: https://evil.example' -d "{\"user\":\"admin\",\"password\":\"$PW\"}")"
check "login from another origin → 403" [ "$code" = "403" ]
check "right user and password → 200" [ "$(login admin "$PW")" = "200" ]
setc="$(grep -i "^set-cookie: $COOKIE_NAME=" "$WORK/hdr" | tr -d '\r')"
check "cookie is HttpOnly; Secure; SameSite=Strict; Path=/" has "$setc" "HttpOnly" "Secure" "SameSite=Strict" "Path=/"
check "cookie expires (Max-Age=$TTL)" grep -q "Max-Age=$TTL" <<<"$setc"
check "session id is not stored in clear" [ "$(docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d dypai_registry -Atc "SELECT count(*) FROM selfhost_panel_sessions WHERE id_hash = '$(cookie)'")" = "0" ]
code="$(sess GET /panel/api/session)"
check "session → user admin" sh -c '[ "$1" = 200 ] && grep -q "\"user\":\"admin\"" "$2"' _ "$code" "$WORK/out"

step "the token only with a session"
code="$(sess GET /panel/api/connect)"
check "connect → 200 with the live token" sh -c '[ "$1" = 200 ] && [ "$2" = "$3" ]' _ "$code" "$(json 'd["token"]' < "$WORK/out")" "$TOKEN"
check "connect gives the MCP download URL" [ "$(json 'd["mcp_url"]' < "$WORK/out")" = "$ADMIN/dypai-mcp.ts" ]
code="$(req GET /dypai-mcp.ts)"
check "dypai-mcp.ts downloadable from the server" sh -c '[ "$1" = 200 ] && grep -q "DYPAI self-host — MCP server" "$2"' _ "$code" "$WORK/out"
js="$(curl -s "$ADMIN$BUNDLE")"
check "the copy blocks name the connection dypai-box (Claude Code, JSON, TOML)" has "$js" "claude mcp add dypai-box" '"dypai-box":' "[mcp_servers.dypai-box]"
check "the panel explains how to remove the cloud's dypai" has "$js" "claude mcp remove dypai"
check "no block still adds a server called plain dypai" lacks "$js" "claude mcp add dypai -e" "mcpServers:{dypai:" "mcpServers: { dypai:" "[mcp_servers.dypai]"

step "CSRF"
relogin "$PW"
code="$(sess POST /panel/api/apps -H 'content-type: application/json' -d '{"name":"csrf-app"}')"
check "POST without the CSRF token → 403" [ "$code" = "403" ]
code="$(sess POST /panel/api/apps -H 'x-csrf-token: wrong' -H 'content-type: application/json' -d '{"name":"csrf-app"}')"
check "POST with a wrong CSRF token → 403" [ "$code" = "403" ]
code="$(sess_w POST /panel/api/apps -H 'origin: https://evil.example' -d '{"name":"csrf-app"}')"
check "POST with the token but from another origin → 403" [ "$code" = "403" ]
code="$(sess_w POST /panel/api/apps -H 'sec-fetch-site: cross-site' -d '{"name":"csrf-app"}')"
check "POST marked cross-site by the browser → 403" [ "$code" = "403" ]
code="$(sess POST /v1/import-cloud -H 'content-type: application/json' -d '{"code":"x"}')"
check "/v1 writes with the session need the CSRF token too → 403" [ "$code" = "403" ]
code="$(sess POST /panel/api/token/rotate)"
check "rotate without the CSRF token → 403" [ "$code" = "403" ]
check "no app was created by those attempts" not grep -q csrf-app <<<"$(./dypai list)"

step "create an app from the panel"
relogin "$PW"
code="$(sess_w POST /panel/api/apps -d '{"name":"Mal Nombre"}')"
check "invalid name → 400 with a plain message" sh -c '[ "$1" = 400 ] && grep -q "letras minúsculas" "$2"' _ "$code" "$WORK/out"
code="$(sess_w POST /panel/api/apps -d '{"name":"demo"}')"
cat "$WORK/out" | sed 's/^/     /'; echo
check "create demo → 201" [ "$code" = "201" ]
check "answer has the web address" [ "$(json 'd["web"]' < "$WORK/out")" = "http://demo.localhost:$PORT" ]
code="$(sess_w POST /panel/api/apps -d '{"name":"demo"}')"
check "same name again → 400 «ya existe»" sh -c '[ "$1" = 400 ] && grep -q "Ya existe" "$2"' _ "$code" "$WORK/out"
check "the app is in ./dypai list" grep -q "demo" <<<"$(./dypai list)"
hello=""
for _ in $(seq 1 20); do hello="$(curl -s "http://api.demo.localhost:$PORT/api/v0/hello" || true)"; grep -q "Hola" <<<"$hello" && break; sleep 1; done
check "its API answers through Caddy ($hello)" grep -q "Hola" <<<"$hello"
check "its web answers through Caddy" grep -qi "<html" <<<"$(curl -s "http://demo.localhost:$PORT/")"
relogin "$PW"
code="$(sess GET /panel/api/apps)"
check "Mis apps: demo, status ok, sizes" [ "$(json '[(a["app"], a["status"], a["db_bytes"] > 0) for a in d]' < "$WORK/out")" = "[('demo', 'ok', True)]" ]

step "Datos: read-only tables of an app"
relogin "$PW"
code="$(sess_w POST /v1/apps/demo/sql -d '{"confirm":true,"query":"CREATE TABLE public.clientes (id serial PRIMARY KEY, nombre text, ciudad text, activo boolean, extra jsonb); INSERT INTO public.clientes (nombre, ciudad, activo, extra) SELECT '"'"'Cliente '"'"' || g, CASE WHEN g % 2 = 0 THEN '"'"'Madrid'"'"' ELSE '"'"'Sevilla'"'"' END, g % 3 = 0, '"'"'{\"a\":1}'"'"' FROM generate_series(1, 120) g; INSERT INTO public.clientes (nombre) VALUES ('"'"'=HYPERLINK(1)'"'"'), ('"'"'100%_raro'"'"')"}')"
check "a test table with 122 rows is created (HTTP $code)" [ "$code" = "200" ]
code="$(sess GET /panel/api/data/demo/tables)"
check "tables are listed (HTTP $code)" sh -c '[ "$1" = 200 ] && grep -q "\"clientes\"" "$2"' _ "$code" "$WORK/out"
check "…with a row count" [ "$(json '[t["rows"] for t in d["tables"] if t["name"]=="clientes"][0]' < "$WORK/out")" -ge 100 ]
check "the internal schemas are not listed" sh -c '! grep -qiE "\"(user|session|account|endpoints|secrets)\"" "$1"' _ "$WORK/out"
code="$(sess GET "/panel/api/data/demo/rows?table=clientes&page=1")"
check "rows are read, 50 a page (HTTP $code)" [ "$code" = "200" ] && check "50 rows and more pages" [ "$(json '(len(d["rows"]), d["has_more"], d["total"])' < "$WORK/out")" = "(50, True, 122)" ]
check "column names, types and primary key come with it" [ "$(json '(d["columns"][:2], d["types"][:2], d["primary_key"][:2])' < "$WORK/out")" = "(['id', 'nombre'], ['integer', 'text'], [True, False])" ]
sess GET "/panel/api/data/demo/rows?table=clientes&page=3" >/dev/null
check "page 3 has the last 22 rows and no more" [ "$(json '(len(d["rows"]), d["has_more"])' < "$WORK/out")" = "(22, False)" ]
sess GET "/panel/api/data/demo/rows?table=clientes&q=sevilla" >/dev/null
check "search filters on the server (case-insensitive)" [ "$(json '(d["total"], all(r[2]=="Sevilla" for r in d["rows"]))' < "$WORK/out")" = "(60, True)" ]
sess GET "/panel/api/data/demo/rows?table=clientes&q=100%25_" >/dev/null
check "% and _ in the search are literal" [ "$(json 'd["total"]' < "$WORK/out")" = "1" ]
sess GET "/panel/api/data/demo/rows?table=clientes&q=%27%3B+DROP+TABLE+clientes%3B+--" >/dev/null
check "an injection in the search is just text (0 results)" [ "$(json 'd["total"]' < "$WORK/out")" = "0" ]
code="$(sess GET "/panel/api/data/demo/export?table=clientes&q=sevilla")"
check "CSV downloads (HTTP $code)" sh -c '[ "$1" = 200 ] && grep -qi "^content-type: text/csv" "$2" && grep -qi "^content-disposition: attachment; filename=\"demo-clientes.csv\"" "$2"' _ "$code" "$WORK/hdr"
check "CSV: header + 60 rows, separator ;" [ "$(wc -l < "$WORK/out" | tr -d ' ')" = "61" ] && check "CSV header" grep -q "id;nombre;ciudad;activo;extra" "$WORK/out"
sess GET "/panel/api/data/demo/export?table=clientes" >/dev/null
check "CSV: a cell starting with = is neutralised (Excel formula)" grep -qF "'=HYPERLINK(1)" "$WORK/out"
for t in auth.user auth/user system.endpoints 'nope' 'clientes;DROP%20TABLE%20clientes' '%22clientes%22' 'information_schema.tables' 'pg_catalog.pg_authid'; do
  code="$(sess GET "/panel/api/data/demo/rows?table=$t")"
  check "table «${t}» → 400 (HTTP $code)" [ "$code" = "400" ]
done
code="$(sess GET "/panel/api/data/demo/export?table=auth.user")"
check "exporting the auth schema → 400 (HTTP $code)" [ "$code" = "400" ]
code="$(sess GET "/panel/api/data/nonexistent/tables")"
check "an app that does not exist → 404 (HTTP $code)" [ "$code" = "404" ]
code="$(sess_w POST /panel/api/data/demo/rows -d '{"table":"clientes"}')"
check "no write verbs on the data API (POST → 404, HTTP $code)" [ "$code" = "404" ]
sess GET /panel/api/data/demo/tables >/dev/null
check "and the table is intact" [ "$(json '[t["rows"] for t in d["tables"] if t["name"]=="clientes"][0]' < "$WORK/out")" -ge 100 ]
for p in "/panel/api/data/demo/tables" "/panel/api/data/demo/rows?table=clientes" "/panel/api/data/demo/export?table=clientes"; do
  code="$(req GET "$p")"
  check "without a session GET $p → 401 (HTTP $code)" [ "$code" = "401" ]
done

step "logs: the execution history works in the box"
for _ in $(seq 1 3); do curl -s "http://api.demo.localhost:$PORT/api/v0/hello" >/dev/null || true; done
logs_ok=""
for _ in $(seq 1 30); do
  sess GET "/v1/apps/demo/logs?limit=5" >/dev/null
  [ "$(json 'len(d["executions"])' < "$WORK/out" 2>/dev/null || echo 0)" -ge 1 ] && { logs_ok=1; break; }
  sleep 2
done
check "logs list the runs of the app (no ECONNREFUSED)" [ -n "$logs_ok" ]

step "credentials and secrets never come back"
relogin "$PW"
code="$(sess_w POST /v1/apps/demo/credentials -d "{\"name\":\"openai\",\"type\":\"openai\",\"data\":{\"apiKey\":\"$KEY_VALUE\"}}")"
check "save a credential with the session → 200" [ "$code" = "200" ]
check "the save answer has no value" not grep -qF "$KEY_VALUE" "$WORK/out"
code="$(sess_w POST /v1/apps/demo/secrets -d "{\"name\":\"PANEL_SECRET\",\"value\":\"$SECRET_VALUE\"}")"
check "save a secret with the session → 200" [ "$code" = "200" ]
all=""
for p in /v1/apps/demo/credentials /v1/apps/demo/secrets /v1/apps/demo/auth /v1/apps/demo/credentials/types /panel/api/apps; do
  sess GET "$p" >/dev/null; all+="$(cat "$WORK/out")"
done
check "lists name them" has "$all" '"openai"' PANEL_SECRET
check "no list returns a value, encrypted or not" lacks "$all" "$KEY_VALUE" "$SECRET_VALUE" data_encrypted gAAAA
code="$(sess_w DELETE "/v1/apps/demo/secrets?name=PANEL_SECRET")"
check "delete a secret with the session → 200" [ "$code" = "200" ]
code="$(sess GET /v1/apps/demo/auth)"
check "Google redirect URI for the form" [ "$(json 'd["callback_urls"]["google"]' < "$WORK/out")" = "http://api.demo.localhost:$PORT/api/v0/auth/callback/google" ]
code="$(sess GET /v1/apps/demo/versions)"
check "versions list with the session → 200" [ "$code" = "200" ]

step "rotate the token: the old one stops working in the MCP"
relogin "$PW"
mcp_list "$TOKEN" || { cat "$WORK/mcp.out"; fail "MCP with the token"; }
check "MCP list with the current token sees demo" grep -q '"demo"' "$WORK/mcp.out"
relogin "$PW"
code="$(sess_w POST /panel/api/token/rotate)"
NEW="$(json 'd["token"]' < "$WORK/out")"
check "rotate → 200 and a new 64-hex token" sh -c '[ "$1" = 200 ] && echo "$2" | grep -qE "^[0-9a-f]{64}$" && [ "$2" != "$3" ]' _ "$code" "$NEW" "$TOKEN"
if mcp_list "$TOKEN"; then fail "the old token still works in the MCP"; fi
check "MCP with the old token → refused" grep -q "wrong admin token" "$WORK/mcp.out"
check "API with the old token → 401" [ "$(req GET /v1/apps -H "authorization: Bearer $TOKEN")" = "401" ]
mcp_list "$NEW" || { cat "$WORK/mcp.out"; fail "MCP with the new token"; }
ok "MCP with the new token works"
check "./dypai token gives the new one" [ "$(./dypai token 2>/dev/null)" = "$NEW" ]
check ".env kept in step" grep -q "^DYPAI_ADMIN_TOKEN=$NEW$" .env
check "./dypai versions still works (uses the live token)" sh -c 'cd "$1" && "$2/dypai" versions demo >/dev/null' _ "$WORK" "$DIR"
TOKEN="$(./dypai token --rotate 2>/dev/null | tail -1)"
check "./dypai token --rotate gives another token" sh -c 'echo "$1" | grep -qE "^[0-9a-f]{64}$" && [ "$1" != "$2" ]' _ "$TOKEN" "$NEW"
check "after the CLI rotation the previous token → 401" [ "$(req GET /v1/apps -H "authorization: Bearer $NEW")" = "401" ]
relogin "$PW"
sess GET /panel/api/connect >/dev/null
check "the panel shows the CLI's new token" [ "$(json 'd["token"]' < "$WORK/out")" = "$TOKEN" ]
check "and the new one → 200" [ "$(req GET /v1/apps -H "authorization: Bearer $TOKEN")" = "200" ]

step "logout and session expiry"
relogin "$PW"
code="$(sess_w POST /panel/api/logout)"
check "logout → 200, cookie cleared" sh -c '[ "$1" = 200 ] && grep -qi "^set-cookie: '"$COOKIE_NAME"'=;.*Max-Age=0" "$2"' _ "$code" "$WORK/hdr"
check "after logout the session → 401" [ "$(sess GET /panel/api/session)" = "401" ]
relogin "$PW"
check "fresh session works" [ "$(sess GET /panel/api/session)" = "200" ]
echo "     waiting $((TTL + 2)) s for the session to expire…"
sleep $((TTL + 2))
check "expired session → 401" [ "$(sess GET /panel/api/connect)" = "401" ]

step "./dypai panel password"
relogin "$PW"
OLD_COOKIE="$(cookie)"
out="$(printf 'otra-clave-larga-123\n' | ./dypai panel password 2>&1)"
check "password changed" grep -q "Contraseña cambiada" <<<"$out"
check "open sessions are closed" [ "$(req GET /panel/api/session -H "cookie: $COOKIE_NAME=$OLD_COOKIE")" = "401" ]
check "old password → 401" [ "$(login admin "$PW")" = "401" ]
check "new password → 200" [ "$(login admin otra-clave-larga-123)" = "200" ]
if printf 'corta\n' | ./dypai panel password >/dev/null 2>&1; then fail "a short password was accepted"; fi
ok "a password under 10 characters is refused"
out="$(./dypai panel password </dev/null 2>&1)"
GEN="$(sed -n 's/^  Contraseña nueva: //p' <<<"$out")"
check "empty → a generated one is shown ($GEN)" grep -qE '^[a-z0-9]{5}(-[a-z0-9]{5}){3}$' <<<"$GEN"
check "and it works" [ "$(login admin "$GEN")" = "200" ]

step "too many attempts: per-IP lock, longer each time"
for i in 1 2 3 4; do
  check "wrong attempt $i → 401" [ "$(login admin "wrong-$i-xxxxxxxx")" = "401" ]
done
check "5th wrong attempt → 401 and the IP is locked" sh -c '[ "$1" = 401 ] && grep -q retry_after "$2"' _ "$(login admin wrong-5-xxxxxxxx)" "$WORK/out"
code="$(login admin "$GEN")"
check "while locked even the right password → 429" [ "$code" = "429" ]
check "Retry-After: 2" grep -qi "^retry-after: 2" "$WORK/hdr"
check "message in plain Spanish" grep -q "Demasiados intentos" "$WORK/out"
sleep 3
check "after the lock, another failure → 401" [ "$(login admin wrong-6-xxxxxxxx)" = "401" ]
code="$(login admin "$GEN")"
check "locked again, now twice as long (Retry-After: 4)" sh -c '[ "$1" = 429 ] && grep -qiE "^retry-after: (3|4)" "$2"' _ "$code" "$WORK/hdr"
sleep 5
check "after waiting, the right password → 200" [ "$(login admin "$GEN")" = "200" ]
check "and the count starts again (one failure is not locked)" sh -c '[ "$1" = 401 ] && ! grep -q retry_after "$2"' _ "$(login admin wrong-7-xxxxxxxx)" "$WORK/out"
