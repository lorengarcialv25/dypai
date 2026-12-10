#!/usr/bin/env bash
# End-to-end test of editing apps: pull / push / migrate / versions / restore /
# deploy through ./dypai, then the MCP server driven over stdio (JSON-RPC, no LLM).
#
# Like smoke.sh: a SEPARATE install (own copy, own compose project, own
# volumes, port $SMOKE_PORT), deleted at the end, also on failure.
#
#   selfhost/test/edit.sh             (needs Docker, curl, python3, bun or node >= 22.18)
#   SMOKE_PORT=28282 selfhost/test/edit.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
PROJECT="dypai-edit-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"
CODE="$WORK/code/demo"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
not() { ! "$@"; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
psql_app() { docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d app_demo -Atc "$1"; }

cleanup() {
  local code=$?
  step "down -v (cleanup)"
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nEDIT TEST PASSED (%d checks)\n' "$pass" || printf '\nEDIT TEST FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./api/node_modules --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
cd "$DIR"
API="http://api.demo.localhost:$PORT"
WEB="http://demo.localhost:$PORT"
ADMIN="http://admin.localhost:$PORT"

step "up + new-app demo"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
check "admin token generated" grep -qE "^DYPAI_ADMIN_TOKEN=[0-9a-f]{64}$" .env
TOKEN="$(./dypai token 2>/dev/null)"
./dypai new-app demo >/dev/null
code="$(curl -s -o /dev/null -w '%{http_code}' "$ADMIN/v1/apps")"
check "admin API without token → 401" [ "$code" = "401" ]
code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer ${TOKEN}x" "$ADMIN/v1/apps")"
check "admin API with a wrong token → 401" [ "$code" = "401" ]
hdrs="$(curl -s -D - -o /dev/null "$ADMIN/v1/apps")"
check "admin site has the Caddy hardening headers" sh -c 'grep -qi "^x-content-type-options: nosniff" && ! grep -qi "^server:"' <<<"$hdrs"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer ${TOKEN}" "$ADMIN/v1/apps")"
check "admin API with the token through Caddy → 200" [ "$code" = "200" ]

step "pull (first pull = version 1, built from the live app)"
(cd "$WORK" && "$DIR/dypai" pull demo code/demo) | sed 's/^/     /'
check "AGENTS.md dropped in the folder" grep -q "dypai/migrations" "$CODE/AGENTS.md"
check "hello.yaml pulled with its public trigger" grep -q "auth_mode: public" "$CODE/dypai/endpoints/hello.yaml"
n="$(./dypai versions demo | json 'len(d)')"
check "versions: 1" [ "$n" = "1" ]

step "edit: change hello, add a YAML endpoint, a flow endpoint and a migration"
sed -i.bak 's/Hola desde tu servidor DYPAI/Hola, version editada/' "$CODE/dypai/endpoints/hello.yaml" && rm "$CODE/dypai/endpoints/hello.yaml.bak"
cat > "$CODE/dypai/migrations/0001_items.sql" <<'EOF'
CREATE TABLE public.items (id SERIAL PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO public.items (name) VALUES ('primero'), ('segundo');
EOF
cat > "$CODE/dypai/endpoints/items-list.yaml" <<'EOF'
name: items-list
method: GET
description: Items, newest first.
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: db
      type: dypai_database
      operation: query
      return: true
      query: SELECT id, name FROM public.items ORDER BY id
EOF
mkdir -p "$CODE/dypai/flows"
cat > "$CODE/dypai/flows/ping.flow.ts" <<'EOF'
import { db, flow, ref, s } from "@dypai-ai/flow";

export default flow("ping")
  .http({ method: "GET", auth: "public" })
  .input({})
  .output({ n: s.number() })
  .step("main", db.query({ sql: "SELECT 41 + 1 AS n" }))
  .return({ n: ref.step("main", "n") });
EOF

step "push"
out="$(cd "$WORK" && "$DIR/dypai" push demo code/demo -m 'items + ping')"
echo "$out" | sed 's/^/     /' | head -40
check "push → version 2" [ "$(echo "$out" | json 'd["version"]')" = "2" ]
check "push created items-list and ping" [ "$(echo "$out" | json 'sorted(d["endpoints"]["created"])')" = "['items-list', 'ping']" ]
check "push applied migration 0001_items" [ "$(echo "$out" | json 'd["migrations"]["applied"]')" = "['0001_items']" ]
out="$(curl -fsS "$API/api/v0/hello")"
check "hello changed, through Caddy ($out)" [ "$(echo "$out" | json 'd["message"]')" = "Hola, version editada" ]
out="$(curl -fsS "$API/api/v0/items-list")"
check "new YAML endpoint answers ($out)" [ "$(echo "$out" | json 'd[1]["name"]')" = "segundo" ]
out="$(curl -fsS "$API/api/v0/ping")"
check "new flow endpoint answers ($out)" [ "$(echo "$out" | json 'd["n"]')" = "42" ]
check "migration recorded in system.applied_migrations" [ "$(psql_app "SELECT string_agg(name, ',') FROM system.applied_migrations")" = "0001_items" ]
out="$(./dypai migrate demo)"
check "migrate: nothing pending" [ "$(echo "$out" | json 'len(d["applied"])')" = "0" ]
check "engine runs app SQL as its own role (PROJECT_SQL_ROLE_MODE=enforce)" \
  [ "$(docker compose -p "$PROJECT" exec -T engine printenv PROJECT_SQL_ROLE_MODE | tr -d '\r')" = "enforce" ]
check "table created by the migration (as postgres) handed to tenant_app_demo" \
  [ "$(psql_app "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'items'")" = "tenant_app_demo" ]
sqlout="$(curl -fsS -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"query":"SELECT current_user AS u, count(*)::int AS n FROM public.items GROUP BY 1"}' "$ADMIN/v1/apps/demo/sql")"
check "execute_sql runs as tenant_app_demo and reads the new table ($sqlout)" \
  [ "$(echo "$sqlout" | json '(d["rows"][0]["u"], d["rows"][0]["n"])')" = "('tenant_app_demo', 2)" ]
code="$(curl -s -o "$WORK/sql.out" -w '%{http_code}' -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"query":"SELECT count(*) FROM pg_authid"}' "$ADMIN/v1/apps/demo/sql")"
check "execute_sql cannot read superuser-only catalogs (HTTP $code)" [ "$code" = "400" ]
check "versions: 2" [ "$(./dypai versions demo | json 'len(d)')" = "2" ]

step "a push that does not compile changes nothing"
printf 'name: broken\nmethod: GET\nworkflow:\n  nodes:\n    - id: x\n' > "$CODE/dypai/endpoints/broken.yaml"
mkdir -p "$CODE/dypai/code"
cat > "$CODE/dypai/code/uses_npm.js" <<'EOF'
const lib = await import("npm:left-pad@1.3.0");
EOF
if out="$(cd "$WORK" && "$DIR/dypai" push demo code/demo 2>&1)"; then fail "broken push was accepted"; fi
echo "$out" | sed 's/^/     /' | head -20
check "error names the broken file" grep -q "broken.yaml" <<<"$out"
check "npm: import refused with a clear message" grep -q "npm:" <<<"$out"
check "still 2 versions" [ "$(./dypai versions demo | json 'len(d)')" = "2" ]
check "hello still the edited one" [ "$(curl -fsS "$API/api/v0/hello" | json 'd["message"]')" = "Hola, version editada" ]
rm "$CODE/dypai/endpoints/broken.yaml" "$CODE/dypai/code/uses_npm.js"

step "restore 1"
out="$(./dypai restore demo 1)"
check "restore → version 3, items-list and ping deleted" [ "$(echo "$out" | json '(d["version"], sorted(d["endpoints"]["deleted"]))')" = "(3, ['items-list', 'ping'])" ]
code="$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v0/items-list")"
check "items-list gone (HTTP $code)" [ "$code" = "404" ]
check "hello back to the original" [ "$(curl -fsS "$API/api/v0/hello" | json 'd["message"]')" = "Hola desde tu servidor DYPAI" ]
check "the data stays (restore does not touch the database)" [ "$(psql_app 'SELECT count(*) FROM public.items')" = "2" ]

step "deploy a tiny Vite web"
cat > "$CODE/package.json" <<'EOF'
{ "name": "demo-web", "private": true, "type": "module",
  "scripts": { "build": "vite build" },
  "devDependencies": { "vite": "7.1.12" } }
EOF
cat > "$CODE/index.html" <<'EOF'
<!doctype html><html><head><title>demo web edit-test</title></head>
<body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>
EOF
mkdir -p "$CODE/src"
echo 'document.getElementById("app").textContent = "API: " + import.meta.env.VITE_DYPAI_URL;' > "$CODE/src/main.js"
(cd "$WORK" && "$DIR/dypai" push demo code/demo -m 'web') >/dev/null
out="$(./dypai deploy demo)"
echo "$out" | sed 's/^/     /' | tail -8
check "deploy built version 4" [ "$(echo "$out" | json 'd["version"]')" = "4" ]
check "web served through Caddy" grep -q "demo web edit-test" <<<"$(curl -fsS "$WEB/")"
asset="$(curl -fsS "$WEB/" | grep -oE '/assets/[^"]+\.js' | head -1)"
check "VITE_DYPAI_URL baked into the bundle" grep -q "api.demo.localhost" <<<"$(curl -fsS "$WEB$asset")"
./dypai deploy demo --rollback >/dev/null
check "rollback → previous web back" grep -q "<title>demo</title>" <<<"$(curl -fsS "$WEB/")"
check "rollback is not the Vite build" not grep -q "demo web edit-test" <<<"$(curl -fsS "$WEB/")"

step "MCP server over stdio (JSON-RPC, no LLM)"
RUNNER="$(command -v bun || command -v node)"
DYPAI_URL="$ADMIN" DYPAI_TOKEN="$TOKEN" DYPAI_APPS_DIR="$WORK/mcp-apps" \
  "$RUNNER" "$SRC/test/mcp-drive.ts" "$RUNNER" "$DIR/mcp/dypai-mcp.ts" | sed 's/^/     /'
ok "MCP drive"
