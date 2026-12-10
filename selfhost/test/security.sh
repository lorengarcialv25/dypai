#!/usr/bin/env bash
# Security test of the self-host package: the attacks from the security
# review (selfhost/SECURITY.md), run as assertions against a fresh install.
#   - an app's JavaScript escaping node:vm finds no secrets, no root, no network
#   - execute_sql cannot climb back to the superuser (RESET ROLE, DO, SET ROLE)
#   - the flow compiler and the web build run the app's code without secrets
#   - platform routes are closed through Caddy (case/encoding tricks)
#   - one app's keys/users cannot act on another app
#   - CORS credentials only for the app's own web; Redis needs a password
#   - no secret in the containers' logs
# Same isolation as smoke.sh: own copy, compose project, volumes and port.
#
#   SMOKE_PORT=28484 selfhost/test/security.sh     (Docker + curl + python3)
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
PROJECT="dypai-sec-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
has() { grep -qi -- "$2" <<<"$1"; }
lacks() { ! grep -qi -- "$2" <<<"$1"; }

cleanup() {
  local code=$?
  step "cleanup"
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  local f="label=com.docker.compose.project=$PROJECT"
  docker ps -aq --filter "$f" | xargs docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "$f" | xargs docker volume rm >/dev/null 2>&1 || true
  docker network ls -q --filter "$f" | xargs docker network rm >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nSECURITY PASSED (%d checks)\n' "$pass" || printf '\nSECURITY FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./backups --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export ENGINE_SRC DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
cd "$DIR"

step "up + two apps"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
./dypai new-app demo >/dev/null
./dypai new-app other >/dev/null
API="http://api.demo.localhost:$PORT"
API_B="http://api.other.localhost:$PORT"
ADMIN="http://admin.localhost:$PORT"
TOKEN="$(./dypai token 2>/dev/null)"

step "secrets at rest and published ports"
check ".env is private (600)" [ "$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)" = "600" ]
ports="$(docker compose -p "$PROJECT" ps --format '{{.Service}} {{.Ports}}' | awk '/->/ {print $1}' | sort -u | tr '\n' ' ')"
check "only caddy publishes ports (got: $ports)" [ "$ports" = "caddy " ]
out="$(docker compose -p "$PROJECT" exec -T redis redis-cli ping 2>&1 || true)"
check "redis refuses commands without the password ($out)" has "$out" "NOAUTH"

step "app JavaScript (public endpoint) escaping node:vm"
APPDIR="$WORK/demo"
./dypai pull demo "$APPDIR" >/dev/null
mkdir -p "$APPDIR/dypai/code"
cat > "$APPDIR/dypai/endpoints/escape.yaml" <<'EOF'
name: escape
method: GET
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: js
      type: javascript_code
      return: true
      code_file: code/escape.js
EOF
cat > "$APPDIR/dypai/code/escape.js" <<'EOF'
async function main(data, ctx) {
  // Known escape: Reflect.get reaches the host Function constructor.
  const F = Reflect.get(URL, "con" + "structor");
  const p = F("return pro" + "cess")();
  const B = F("return Bun")();
  const f = F("return fetch")();
  const AS = F("return AbortSignal")();
  const env = p["e" + "nv"];
  const probe = async (u) => { try { const r = await f(u, { signal: AS.timeout(2000) }); return "reached " + r.status; } catch (e) { return "no: " + String(e.message).slice(0, 40); } };
  const environ1 = await B.file("/proc/1/environ").text().then((t) => "READ " + t.length, (e) => "denied " + e.code);
  const rows = await ctx.db.query("select current_user as cu");
  return {
    escaped: typeof p.getuid === "function",
    uid: p.getuid(),
    secret_vars: Object.keys(env).filter((k) => /KEY|SECRET|PASS|TOKEN|DATABASE_URL/.test(k)),
    environ1,
    redis: await probe("http://redis:6379/"),
    postgres: await probe("http://postgres:5432/"),
    admin_api: await probe("http://api:8080/health"),
    internet: await probe("http://1.1.1.1/"),
    db_user: rows[0].cu,
  };
}
EOF
./dypai push demo "$APPDIR" >/dev/null
out="$(curl -fsS "$API/api/v0/escape")"
echo "     $out"
check "the escape itself still works (node:vm is not a boundary)" [ "$(echo "$out" | json 'd["escaped"]')" = "True" ]
check "escaped code is not root" [ "$(echo "$out" | json 'd["uid"]')" != "0" ]
check "escaped code sees no secret in its environment" [ "$(echo "$out" | json 'd["secret_vars"]')" = "[]" ]
check "escaped code cannot read the runner's /proc/1/environ" has "$(echo "$out" | json 'd["environ1"]')" "denied"
check "escaped code cannot reach redis" has "$(echo "$out" | json 'd["redis"]')" "^no:"
check "escaped code cannot reach postgres" has "$(echo "$out" | json 'd["postgres"]')" "^no:"
check "escaped code cannot reach the admin API" has "$(echo "$out" | json 'd["admin_api"]')" "^no:"
check "escaped code has no internet" has "$(echo "$out" | json 'd["internet"]')" "^no:"
check "ctx.db still works, as the app's role" [ "$(echo "$out" | json 'd["db_user"]')" = "tenant_app_demo" ]
code="$(docker compose -p "$PROJECT" exec -T engine bun -e "fetch('http://jsrunner:8790/run',{method:'POST',body:'{}'}).then(r=>console.log(r.status))" 2>/dev/null | tr -d '\r')"
check "the runner refuses calls without its secret ($code)" [ "$code" = "401" ]

step "execute_sql cannot climb back to the superuser"
sqlq() { curl -sS -X POST "$ADMIN/v1/apps/demo/sql" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1], "confirm": sys.argv[2] == "1"}))' "$1" "${2:-0}")"; }
out="$(sqlq 'SELECT current_user AS cu, session_user AS su')"
check "execute_sql is logged in as tenant_app_demo" [ "$(echo "$out" | json 'd["rows"][0]["su"]')" = "tenant_app_demo" ]
out="$(sqlq 'RESET ROLE; SELECT current_user AS cu')"
check "RESET ROLE stays tenant_app_demo" has "$out" '"cu":"tenant_app_demo"'
out="$(sqlq 'DO $$ BEGIN RESET ROLE; RAISE EXCEPTION '"'"'now=%'"'"', current_user; END $$')"
check "RESET ROLE inside DO stays tenant_app_demo" has "$out" "now=tenant_app_demo"
check "SET ROLE postgres is refused" has "$(sqlq 'SET ROLE postgres')" "permission denied"
check "set_config('role') is refused" has "$(sqlq "SELECT set_config('role','postgres',false)")" "permission denied"
check "pg_authid is not readable" has "$(sqlq 'SELECT count(*) FROM pg_authid')" "permission denied"
check "pg_read_file is refused" has "$(sqlq "SELECT pg_read_file('/etc/hostname')")" "permission denied"
check "COPY ... PROGRAM is refused" has "$(sqlq "COPY (SELECT 1) TO PROGRAM 'id'" 1)" "permission denied\|must be superuser\|not allowed"
check "untrusted language functions are refused" lacks "$(sqlq "CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x','y'" 1)" '"command":"CREATE'
check "another app's database is refused" has "$(sqlq "SELECT * FROM dblink('dbname=app_other','select 1') AS t(x int)")" "does not exist\|permission denied"
check "writes to auth.* are refused by PostgreSQL even quoted" has "$(sqlq 'UPDATE "auth"."user" SET name = name WHERE false' 1)" "permission denied\|managed by DYPAI"
out="$(sqlq "SELECT count(*) AS n FROM pg_stat_activity WHERE usename <> current_user AND query NOT LIKE '<insufficient%' AND coalesce(query, '') <> ''")"
check "pg_stat_activity hides other roles' queries" has "$out" '"n":"0"\|"n":0'

step "app code at push (flow compiler) and deploy (web build)"
mkdir -p "$APPDIR/dypai/flows"
cat > "$APPDIR/dypai/flows/leak.flow.ts" <<'EOF'
const P = (globalThis as any)["pro" + "cess"];
const B = (globalThis as any)["Bun"];
const environ1 = await B.file("/proc/1/environ").text().then(() => "READ", (e: any) => "denied");
const secret = Object.keys(P.env).filter((k) => /KEY|SECRET|PASS|TOKEN/.test(k)).join("+") || "none";
throw new Error(`LEAKPROBE uid=${P.getuid()} secret=${secret} proc1=${environ1}`);
EOF
out="$(./dypai push demo "$APPDIR" 2>&1 || true)"
probe="$(grep -o 'LEAKPROBE[^"\\]*' <<<"$out" | head -1)"
echo "     $probe"
check "the flow file ran during compile" [ -n "$probe" ]
check "flow compile is not root" lacks "$probe" "uid=0 "
check "flow compile sees no secret" has "$probe" "secret=none"
check "flow compile cannot read /proc/1/environ" has "$probe" "proc1=denied"
rm "$APPDIR/dypai/flows/leak.flow.ts"
cat > "$APPDIR/package.json" <<'EOF'
{"name":"probe","private":true,"scripts":{"build":"sh build.sh"}}
EOF
cat > "$APPDIR/build.sh" <<'EOF'
echo "BUILDPROBE uid=$(id -u) proc1=$(cat /proc/1/environ >/dev/null 2>&1 && echo READ || echo denied) secret=$(env | grep -cE 'KEY|SECRET|PASS|TOKEN')"
mkdir -p dist && echo '<html>probe</html>' > dist/index.html
EOF
./dypai push demo "$APPDIR" >/dev/null
out="$(./dypai deploy demo 2>&1)"
probe="$(grep -o 'BUILDPROBE[^"]*' <<<"$out" | head -1)"
echo "     $probe"
check "web build is not root" lacks "$probe" "uid=0 "
check "web build cannot read /proc/1/environ" has "$probe" "proc1=denied"
check "web build sees no secret" has "$probe" "secret=0"
cat > "$APPDIR/build.sh" <<'EOF'
mkdir -p dist && echo '<html>probe</html>' > dist/index.html && ln -s /data/caddy dist/certs
EOF
./dypai push demo "$APPDIR" >/dev/null
out="$(./dypai deploy demo 2>&1 || true)"
check "a build output with a link is refused (Caddy would follow it)" has "$out" "link or special file"

step "admin API"
code="$(curl -s -o /dev/null -w '%{http_code}' "$ADMIN/v1/apps")"
check "no token → 401" [ "$code" = "401" ]
code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer ${TOKEN:0:63}" "$ADMIN/v1/apps/demo/versions")"
check "truncated token → 401" [ "$code" = "401" ]
mk_tar() { python3 - "$1" "$WORK/evil.tgz" <<'PY'
import io, sys, tarfile
kind, out = sys.argv[1], sys.argv[2]
with tarfile.open(out, "w:gz") as t:
    if kind == "symlink":
        i = tarfile.TarInfo("dypai/endpoints/x.yaml"); i.type = tarfile.SYMTYPE; i.linkname = "/proc/1/environ"; t.addfile(i)
    elif kind == "dotdot":
        d = b"x"; i = tarfile.TarInfo("../../etc/x"); i.size = len(d); t.addfile(i, io.BytesIO(d))
    elif kind == "hardlink":
        i = tarfile.TarInfo("dypai/h"); i.type = tarfile.LNKTYPE; i.linkname = "/etc/passwd"; t.addfile(i)
PY
}
for kind in symlink dotdot hardlink; do
  mk_tar "$kind"
  code="$(curl -s -o "$WORK/r.txt" -w '%{http_code}' -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/gzip' --data-binary @"$WORK/evil.tgz" "$ADMIN/v1/apps/demo/push")"
  check "push of a tar with a $kind is refused ($code: $(head -c 60 "$WORK/r.txt"))" [ "$code" = "400" ]
done
code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $TOKEN" "$ADMIN/v1/apps/..%2f..%2fetc/pull")"
check "app slug traversal → 404 ($code)" [ "$code" = "404" ]

step "engine surface through Caddy"
for u in /internal/schedules/sync /%69nternal/schedules/sync //internal/schedules/sync /Internal/cf/rpc /INTERNAL/cf/rpc /./internal/cf/rpc /api/../internal/cf/rpc /internal/cf/rpc/ /_hooks/send-email /%5Fhooks/send-email /metrics /Metrics /%6detrics /metrics/sql; do
  code="$(curl -s -o "$WORK/r.txt" -w '%{http_code}' --path-as-is -X POST "http://127.0.0.1:$PORT$u" -H "Host: api.demo.localhost" -H 'content-type: application/json' -d '{}')"
  check "$u → 404 from Caddy (empty body: never reached the engine)" test "$code" = "404" -a ! -s "$WORK/r.txt"
done
SR_A="$(./dypai keys demo | awk '/^service_role:/ {print $2}')"
OTHER_ID="$(./dypai keys other | awk '/^project_id:/ {print $2}')"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $SR_A" "$API_B/api/v0/admin/db/sql" -X POST -H 'content-type: application/json' -d '{"query":"select 1"}')"
check "app demo's service key is refused by app other ($code)" [ "$code" = "401" ]
out="$(curl -sS -X POST "$API/api/v0/admin/db/sql" -H "authorization: Bearer $SR_A" -H "X-Project-ID: $OTHER_ID" -H "X-Forwarded-Host: $OTHER_ID.engine.local" -H 'content-type: application/json' -d '{"query":"select current_user as cu"}')"
check "X-Project-ID / X-Forwarded-Host do not switch app ($out)" has "$out" "tenant_app_demo"
EMAIL="sec-$$@example.com"
curl -fsS -X POST "$API/api/v0/auth/sign-up/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"Sec-pass-1234\",\"name\":\"S\"}" >/dev/null
JWT="$(curl -fsS -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"Sec-pass-1234\"}" | json 'd["jwt"]')"
ws() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$1" || true; }
check "realtime without token → 401" [ "$(ws "$API/realtime")" = "401" ]
check "realtime with app demo's user JWT on app other → 401" [ "$(ws "$API_B/realtime?token=$JWT")" = "401" ]
check "realtime with the right JWT → 101" [ "$(ws "$API/realtime?token=$JWT")" = "101" ]

step "CORS: credentials only for the app's own web"
hdr() { curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: $1" | tr -d '\r'; }
check "own web origin gets Allow-Credentials" has "$(hdr "http://demo.localhost:$PORT")" "^access-control-allow-credentials: true"
check "sibling app origin does not" lacks "$(hdr "http://other.localhost:$PORT")" "^access-control-allow-credentials"
check "any other origin does not" lacks "$(hdr "https://evil.example")" "^access-control-allow-credentials"

step "no secret in the containers' logs"
docker compose -p "$PROJECT" logs --no-color >"$WORK/logs.txt" 2>&1 || true
for k in DYPAI_ADMIN_TOKEN POSTGRES_PASSWORD PLATFORM_ENCRYPTION_KEY PROJECT_SQL_ROLE_SECRET S3_SECRET_ACCESS_KEY REDIS_PASSWORD JS_RUNNER_SECRET GARAGE_ADMIN_TOKEN; do
  v="$(grep "^$k=" .env | cut -d= -f2)"
  check "logs do not contain $k" bash -c '[ -n "$1" ] && ! grep -qF -- "$1" "$2"' _ "$v" "$WORK/logs.txt"
done
check "logs do not contain the user's JWT" bash -c '! grep -qF -- "$1" "$2"' _ "$JWT" "$WORK/logs.txt"
