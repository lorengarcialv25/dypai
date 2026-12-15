#!/usr/bin/env bash
# End-to-end test of an app's own domains (api/src/domains.ts,
# admin/lib/domains-core.ts, the Caddyfile, ./dypai domain, the MCP tools):
#   - what the person types is cleaned or refused in plain words
#   - nothing is served (or certified) until the PUBLIC DNS points here
#   - the DNS answers come from a fake public DNS server (test/fakedns.ts),
#     asked through PUBLIC_DNS exactly like 1.1.1.1 would be
#   - activation by «Comprobar» and by the background re-check
#   - www → main redirect, CORS and the app's auth from the own domain
#   - Caddy serves it with a certificate of its internal CA (TLS_MODE=internal)
#   - removing a domain, ./dypai domain and the MCP tools
#
# Same isolation as panel.sh: its own copy, compose project, volumes and port,
# deleted at the end. Hosts are under .test (reserved: never real).
#
#   selfhost/test/domains.sh          (needs Docker, curl, openssl, python3, bun or node >= 22.18)
#   SMOKE_PORT=28680 selfhost/test/domains.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18680}"
HTTPS_PORT="$((PORT + 363))"
PROJECT="dypai-dom-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"
DNS_DIR="$WORK/dns"
DNS_NAME="$PROJECT-fakedns"
IP="203.0.113.10" # TEST-NET-3: this "server's" public address

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
not() { ! "$@"; }
has() { local t="$1"; shift; local w; for w in "$@"; do grep -qiF -- "$w" <<<"$t" || return 1; done; }
lacks() { local t="$1"; shift; local w; for w in "$@"; do ! grep -qiF -- "$w" <<<"$t" || return 1; done; }
step() { printf '\n== %s\n' "$*"; }
dco() { docker compose -p "$PROJECT" "$@"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }

cleanup() {
  local code=$?
  if [ -n "${KEEP_BOX:-}" ]; then echo "KEEP_BOX: left running in $DIR (project $PROJECT)"; return; fi
  step "cleanup"
  docker rm -f "$DNS_NAME" >/dev/null 2>&1 || true
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  local f="label=com.docker.compose.project=$PROJECT"
  docker ps -aq --filter "$f" | xargs docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "$f" | xargs docker volume rm >/dev/null 2>&1 || true
  docker network ls -q --filter "$f" | xargs docker network rm >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nDOMAINS TEST PASSED (%d checks)\n' "$pass" || printf '\nDOMAINS TEST FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR" "$DNS_DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./backups --exclude=./api/node_modules --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export ENGINE_SRC DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$HTTPS_PORT"
cd "$DIR"
RUNNER="$(command -v bun || command -v node)"
ADMIN="http://admin.localhost:$PORT"
API="http://api.demo.localhost:$PORT"
OWN="http://mitienda.test:$PORT"

# The fake public DNS answers from this file; dns_set HOST '{"a":[…]}' | dns_del HOST.
echo '{}' > "$DNS_DIR/records.json"
dns_set() { python3 - "$DNS_DIR/records.json" "$1" "$2" <<'PY'
import json, os, sys
p, host, rec = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
d = json.load(open(p)); d[host] = rec
open(p, "w").write(json.dumps(d))
PY
dns_settle
}
dns_del() { python3 - "$DNS_DIR/records.json" "$1" <<'PY'
import json, os, sys
p, host = sys.argv[1], sys.argv[2]
d = json.load(open(p)); d.pop(host, None)
open(p, "w").write(json.dumps(d))
PY
dns_settle
}
# Docker Desktop's file sharing can take a moment to show the container a changed file:
# wait until the fake DNS reads the same content we wrote.
dns_settle() {
  local want; want="$(cat "$DNS_DIR/records.json")"
  [ -n "${DNS_NAME_READY:-}" ] || return 0
  for _ in $(seq 1 50); do
    [ "$(docker exec "$DNS_NAME" cat /dns/records.json 2>/dev/null)" = "$want" ] && return 0
    sleep 0.2
  done
}
# Admin API with the token: code in $WORK/code, body in $WORK/out.
adm() { local m="$1" p="$2"; shift 2; curl -s -o "$WORK/out" -w '%{http_code}' -X "$m" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "$@" "$ADMIN$p"; }
add() { adm POST /v1/apps/demo/domains -d "$(python3 -c 'import json,sys; print(json.dumps({"domain": sys.argv[1]}))' "$1")"; }
dcheck() { adm POST /v1/apps/"${2:-demo}"/domains/check -d "{\"domain\":\"$1\"}"; }
# Through Caddy as a visitor of the own domain (no real DNS: --resolve).
visit() { curl -s --resolve "$1:$PORT:127.0.0.1" "${@:2}"; }

step "up + two apps + the fake public DNS"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
./dypai new-app demo >/dev/null
./dypai new-app other >/dev/null
TOKEN="$(./dypai token 2>/dev/null)"
cp "$SRC/test/fakedns.ts" "$DNS_DIR/"
docker run -d --rm --name "$DNS_NAME" --network "${PROJECT}_default" -v "$DNS_DIR:/dns:ro" oven/bun:1 bun /dns/fakedns.ts /dns/records.json 53 >/dev/null
DNS_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$DNS_NAME")"
check "fake DNS running ($DNS_IP)" [ -n "$DNS_IP" ]
DNS_NAME_READY=1
printf 'PUBLIC_DNS=%s:53\nPUBLIC_IP=%s\nDOMAIN_RECHECK_SECONDS=5\n' "$DNS_IP" "$IP" >> .env
dco up -d --no-deps api >/dev/null 2>&1
for _ in $(seq 1 60); do [ "$(adm GET /v1/apps)" = "200" ] && break; sleep 1; done
check "the admin API restarted with PUBLIC_DNS and PUBLIC_IP" [ "$(adm GET /v1/apps/demo/domains)" = "200" ]
check "it knows this server's address ($IP)" [ "$(json 'd["server"]["ipv4"]' < "$WORK/out")" = "$IP" ]

step "what the person types"
cat > "$WORK/norm.ts" <<EOF
import { normalizeDomain, planHosts } from "$DIR/admin/lib/domains-core.ts";
const cases: [string, string][] = [
  ["https://www.MiTienda.com/inicio?x=1", "www.mitienda.com"], ["  mitienda.com.  ", "mitienda.com"],
  ["http://mitienda.com:8080/", "mitienda.com"], ["españa.com", "xn--espaa-rta.com"], ["tienda.mitienda.com.es", "tienda.mitienda.com.es"],
];
for (const [i, want] of cases) { const got = normalizeDomain(i); console.log(got === want ? "ok" : "FAIL", JSON.stringify(i), "→", got); }
for (const bad of ["", "1.2.3.4", "hola", "yo@mitienda.com", "mi tienda.com", "-mal.com", "mitienda.c0m", "*.mitienda.com", "tienda.localhost"]) {
  try { normalizeDomain(bad); console.log("FAIL accepted", JSON.stringify(bad)); } catch (e: any) { console.log("ok", JSON.stringify(bad), "→", e.message); }
}
const p = planHosts("mitienda.com"), q = planHosts("www.mitienda.com"), r = planHosts("mitienda.com", { main: "www" }), s = planHosts("tienda.mitienda.com");
console.log(p[0].host === "mitienda.com" && p[1].redirect_to === "mitienda.com" ? "ok" : "FAIL", "mitienda.com main, www redirects");
console.log(q[0].host === "www.mitienda.com" && q[1].redirect_to === "www.mitienda.com" ? "ok" : "FAIL", "typed www → www main");
console.log(r[0].host === "www.mitienda.com" ? "ok" : "FAIL", "main: www picks www");
console.log(s.length === 1 ? "ok" : "FAIL", "a subdomain goes alone");
EOF
"$RUNNER" "$WORK/norm.ts" > "$WORK/norm.out" 2>&1 || true
sed 's/^/     /' "$WORK/norm.out"
check "every input cleaned or refused as expected" not grep -q '^FAIL' "$WORK/norm.out"
check "…with plain messages (IP, email, spaces)" has "$(cat "$WORK/norm.out")" "dirección IP" "correo" "espacios"
code="$(add "1.2.3.4")"
check "the API refuses an IP → 400 in plain words" sh -c '[ "$1" = 400 ] && grep -q "dirección IP" "$2"' _ "$code" "$WORK/out"
code="$(add "other.localhost")"
check "…a name of this server's own (other.localhost) → 400" [ "$code" = "400" ]
code="$(adm POST /v1/apps/demo/domains -d '{}')"
check "…an empty domain → 400" [ "$code" = "400" ]

step "pending: nothing is served or certified before the DNS points here"
code="$(add "HTTPS://MiTienda.test/inicio")"
cat "$WORK/out" | python3 -c 'import sys,json; d=json.load(sys.stdin); [print("     ", c["verdict"], c["message"]) for c in d["checks"]]'
check "add → 200 ($code), cleaned to mitienda.test (+ www.mitienda.test)" [ "$code:$(json 'd["main"] + " " + ",".join(sorted(d["added"]))' < "$WORK/out")" = "200:mitienda.test mitienda.test,www.mitienda.test" ]
check "both pending" [ "$(json '[x["status"] for x in d["domains"]]' < "$WORK/out")" = "['pending', 'pending']" ]
check "verdict: waiting (no record yet)" [ "$(json 'd["checks"][0]["verdict"]' < "$WORK/out")" = "waiting" ]
check "records to create: A @ and A www → $IP" [ "$(json '[(x["record"]["type"], x["record"]["name"], x["record"]["value"]) for x in d["domains"]]' < "$WORK/out")" = "[('A', '@', '$IP'), ('A', 'www', '$IP')]" ]
check "not in the Caddyfile (no certificate asked for it)" not grep -q "mitienda.test" .state/Caddyfile
check "Caddy does not serve it" lacks "$(visit mitienda.test "$OWN/")" "<html"
code="$(adm POST /v1/apps/other/domains -d '{"domain":"mitienda.test"}')"
check "the same domain for another app → 409 «ya está conectado»" sh -c '[ "$1" = 409 ] && grep -q "ya está conectado" "$2"' _ "$code" "$WORK/out"

dns_set mitienda.test '{"cname":"edge.dypai.app"}'
dns_set edge.dypai.app '{"a":["167.233.11.188"]}'
dcheck mitienda.test >/dev/null
v="$(json '[(c["verdict"], c["from_dypai_cloud"], c["remove"]) for c in d["checks"] if c["host"]=="mitienda.test"][0]' < "$WORK/out")"
echo "     $(json '[c["message"] for c in d["checks"] if c["host"]=="mitienda.test"][0]' < "$WORK/out")"
check "still pointing at DYPAI cloud → elsewhere, says so, and which CNAME to delete" [ "$v" = "('elsewhere', True, [{'type': 'CNAME', 'value': 'edge.dypai.app'}])" ]
check "the message names the cloud and this server" has "$(cat "$WORK/out")" "la nube de DYPAI" "$IP"
dns_set mitienda.test "{\"a\":[\"$IP\",\"198.51.100.7\"]}"
dcheck mitienda.test >/dev/null
v="$(json '[(c["verdict"], c["remove"]) for c in d["checks"] if c["host"]=="mitienda.test"][0]' < "$WORK/out")"
check "this server AND an old address → mixed, still pending ($v)" [ "$v" = "('mixed', [{'type': 'A', 'value': '198.51.100.7'}])" ]
check "…not in the Caddyfile yet" not grep -q "mitienda.test" .state/Caddyfile

ORIGIN_HDR=(-H "Origin: $OWN")
cors_before="$(curl -s -D - -o /dev/null "$API/api/v0/hello" "${ORIGIN_HDR[@]}" | tr -d '\r')"
check "before activation the own domain gets no CORS credentials" lacks "$cors_before" "access-control-allow-credentials"

step "activation: «Comprobar» once the DNS points here"
dns_set mitienda.test "{\"a\":[\"$IP\"]}"
dcheck mitienda.test >/dev/null
echo "     $(json '[c["message"] for c in d["checks"]]' < "$WORK/out")"
# (The background re-check may get there first: the state is what counts.)
check "mitienda.test → ok and active" [ "$(json '[(c["verdict"], x["status"]) for c in d["checks"] for x in d["domains"] if c["host"]==x["host"]=="mitienda.test"][0]' < "$WORK/out")" = "('ok', 'active')" ]
check "www.mitienda.test (no record) stays pending" [ "$(json '[x["status"] for x in d["domains"] if x["host"]=="www.mitienda.test"][0]' < "$WORK/out")" = "pending" ]
check "Caddyfile: mitienda.test in the app's site" grep -qE "^http://demo.localhost:$PORT, http://mitienda.test:$PORT \{" .state/Caddyfile
check "…www not there yet" not grep -q "www.mitienda.test" .state/Caddyfile
page=""
for _ in $(seq 1 20); do page="$(visit mitienda.test "$OWN/")"; grep -qi "<html" <<<"$page" && break; sleep 1; done
check "Caddy serves the app's web on mitienda.test" grep -qi "<html" <<<"$page"
check "…the same page as on demo.localhost" [ "$page" = "$(curl -s "http://demo.localhost:$PORT/")" ]
hdrs="$(visit mitienda.test -D - -o /dev/null "$OWN/")"
check "…with the same hardening headers (nosniff, frames, no Server)" sh -c 'grep -qi "^x-content-type-options: nosniff" <<<"$1" && grep -qi "^x-frame-options: SAMEORIGIN" <<<"$1" && ! grep -qi "^server:" <<<"$1"' _ "$hdrs"
pd="$(dco exec -T postgres psql -U postgres -d dypai_registry -Atc "SELECT domain FROM project_domains WHERE domain LIKE '%mitienda%' ORDER BY 1")"
check "trusted by the app's auth (project_domains: $pd)" [ "$pd" = "$OWN" ]
ru="$(dco exec -T postgres psql -U postgres -d app_demo -Atc "SELECT auth_redirect_url FROM system.auth_config WHERE id='default'")"
check "the app's emails now link to $OWN ($ru)" [ "$ru" = "$OWN" ]

step "background re-check: www goes live by itself"
dns_set www.mitienda.test "{\"a\":[\"$IP\"]}"
st=""
for _ in $(seq 1 40); do
  adm GET /v1/apps/demo/domains >/dev/null
  st="$(json '[x["status"] for x in d["domains"] if x["host"]=="www.mitienda.test"][0]' < "$WORK/out")"
  [ "$st" = "active" ] && break; sleep 1
done
check "www.mitienda.test active without pressing «Comprobar» ($st)" [ "$st" = "active" ]
loc=""
for _ in $(seq 1 20); do
  loc="$(visit www.mitienda.test -o /dev/null -w '%{http_code} %{redirect_url}' "http://www.mitienda.test:$PORT/tienda/zapatos?talla=40")"
  [ "${loc%% *}" = "301" ] && break; sleep 1
done
check "www → 301 to the main one, path and query kept ($loc)" [ "$loc" = "301 $OWN/tienda/zapatos?talla=40" ]

step "the app from its own domain: CORS and auth"
hdr="$(curl -s -D - -o /dev/null "$API/api/v0/hello" "${ORIGIN_HDR[@]}" | tr -d '\r')"
check "API answers the own domain with Allow-Credentials" has "$hdr" "access-control-allow-credentials: true" "access-control-allow-origin: $OWN"
pre="$(curl -s -D - -o /dev/null -X OPTIONS "$API/api/v0/notes-list" "${ORIGIN_HDR[@]}" -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: authorization,content-type' | tr -d '\r')"
check "preflight (OPTIONS) allows it with credentials" has "$pre" "access-control-allow-credentials: true" "access-control-allow-origin: $OWN"
check "the base address keeps credentials" has "$(curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: http://demo.localhost:$PORT" | tr -d '\r')" "access-control-allow-credentials: true"
check "a sibling app still does not get them" lacks "$(curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: http://other.localhost:$PORT" | tr -d '\r')" "access-control-allow-credentials"
check "nor a lookalike domain" lacks "$(curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: http://mitienda.test.evil.example:$PORT" | tr -d '\r')" "access-control-allow-credentials"

step "the app's web hosted elsewhere: ./dypai web-origin"
EXT="https://mitienda.vercel.example"
ext() { curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: $EXT" | tr -d '\r'; }
check "before: an outside web gets no credentials" lacks "$(ext)" "access-control-allow-credentials"
out="$(./dypai web-origin add demo 'https://MiTienda.Vercel.Example/' 2>&1)"
check "web-origin add cleans the address ($out)" has "$out" "ok: $EXT"
for _ in $(seq 1 20); do has "$(ext)" "access-control-allow-credentials: true" && break; sleep 1; done
check "after: it gets Allow-Credentials for its exact origin" has "$(ext)" "access-control-allow-credentials: true" "access-control-allow-origin: $EXT"
check "a lookalike of it still does not" lacks "$(curl -s -D - -o /dev/null "$API/api/v0/hello" -H "Origin: https://mitienda.vercel.example.evil.example" | tr -d '\r')" "access-control-allow-credentials"
check "other apps do not get it" python3 -c "
import sys; c=open('.state/Caddyfile').read(); i=c.index('api.other'); j=c.find(chr(10)*2, i); sys.exit(1 if 'vercel' in c[i:j if j > 0 else len(c)] else 0)"
code="$(curl -s -o "$WORK/r.json" -w '%{http_code}' -X POST "$API/api/v0/auth/sign-up/email" -H "Origin: $EXT" -H 'content-type: application/json' -d "{\"email\":\"ext-$$@example.test\",\"password\":\"Ext-pass-1234\",\"name\":\"Ext\"}")"
check "sign-up from the outside web → 200 ($code)" [ "$code" = "200" ]
out="$(./dypai web-origin add demo http://evil.example 2>&1 || true)"
check "plain http (not localhost) is refused" has "$out" "only https://"
out="$(./dypai web-origin list demo 2>&1)"
check "web-origin list shows it" has "$out" "$EXT"
./dypai web-origin rm demo "$EXT" >/dev/null
for _ in $(seq 1 20); do lacks "$(ext)" "access-control-allow-credentials" && break; sleep 1; done
check "removed: no credentials again" lacks "$(ext)" "access-control-allow-credentials"
EMAIL="dom-$$@example.test"; PASS="Dom-pass-1234"
code="$(curl -s -o "$WORK/r.json" -w '%{http_code}' -X POST "$API/api/v0/auth/sign-up/email" "${ORIGIN_HDR[@]}" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"name\":\"Dom\"}")"
check "sign-up from the own domain → 200 ($code)" [ "$code" = "200" ]
code="$(curl -s -o "$WORK/r.json" -w '%{http_code}' -X POST "$API/api/v0/auth/sign-in/email" "${ORIGIN_HDR[@]}" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")"
JWT="$(json 'd.get("jwt") or ""' < "$WORK/r.json")"
check "sign-in from the own domain → 200 with a session" sh -c '[ "$1" = 200 ] && [ -n "$2" ]' _ "$code" "$JWT"
out="$(curl -s -X POST "$API/api/v0/notes-add" "${ORIGIN_HDR[@]}" -H "authorization: Bearer $JWT" -H 'content-type: application/json' -d '{"text":"desde mi dominio"}')"
out="$(curl -s "$API/api/v0/notes-list" "${ORIGIN_HDR[@]}" -H "authorization: Bearer $JWT")"
check "the signed-in user uses the app from there ($out)" has "$out" "desde mi dominio"
code="$(curl -s -o "$WORK/r.json" -w '%{http_code}' -X POST "$API/api/v0/auth/request-password-reset" "${ORIGIN_HDR[@]}" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"redirectTo\":\"$OWN/reset\"}")"
check "password reset asked from the own domain → 200" [ "$code" = "200" ]

step "HTTPS: Caddy's internal CA certifies the live domain, never the pending one"
code="$(add "pendiente.test")"
check "pendiente.test added (pending: no DNS)" sh -c '[ "$1" = 200 ] && grep -q "\"status\":\"pending\"" "$2"' _ "$code" "$WORK/out"
cp .env "$WORK/env.http"
python3 - <<'EOF'
import re
p = ".env"; s = open(p).read()
s = re.sub(r"^PUBLIC_SCHEME=.*$", "PUBLIC_SCHEME=https", s, flags=re.M)
s += "\nTLS_MODE=internal\n"
open(p, "w").write(s)
EOF
./dypai caddy
issuer=""
for _ in $(seq 1 30); do
  issuer="$(echo | openssl s_client -connect "127.0.0.1:$HTTPS_PORT" -servername mitienda.test 2>/dev/null | openssl x509 -noout -issuer -ext subjectAltName 2>/dev/null || true)"
  grep -qi caddy <<<"$issuer" && break; sleep 1
done
check "mitienda.test has a certificate by Caddy's local CA" grep -qi "caddy" <<<"$issuer"
check "…for that very name" grep -q "DNS:mitienda.test" <<<"$issuer"
page="$(curl -ks --resolve "mitienda.test:$HTTPS_PORT:127.0.0.1" "https://mitienda.test:$HTTPS_PORT/")"
check "the web over HTTPS on mitienda.test" grep -qi "<html" <<<"$page"
hs="$(curl -ks -D - -o /dev/null --resolve "mitienda.test:$HTTPS_PORT:127.0.0.1" "https://mitienda.test:$HTTPS_PORT/" | tr -d '\r')"
check "…with HSTS" has "$hs" "strict-transport-security: max-age=31536000"
pend="$(echo | openssl s_client -connect "127.0.0.1:$HTTPS_PORT" -servername pendiente.test 2>/dev/null | openssl x509 -noout -ext subjectAltName 2>/dev/null || true)"
check "no certificate for the pending pendiente.test" not grep -q "pendiente.test" <<<"$pend"
check "no certificate was ever asked for it (Caddy's log)" not grep -q "pendiente.test" <<<"$(dco logs caddy 2>&1)"
cp "$WORK/env.http" .env
./dypai caddy

step "./dypai domain"
dns_set shop.test "{\"a\":[\"$IP\"]}"
out="$(./dypai domain add other shop.test --no-www 2>&1)"
echo "$out" | sed 's/^/     /'
check "add: activated at once, says «Listo» with the address" has "$out" "Añadido: shop.test" "Listo: tu web ya funciona en http://shop.test:$PORT"
out="$(./dypai domain add other nuevo.test 2>&1)"
check "add of a domain without DNS: pending, with the table of records" has "$out" "pendiente" "A     @" "A     www" "$IP" "No toques los registros MX"
out="$(./dypai domain list other 2>&1)"
check "list" has "$out" "[ok] activo" "shop.test" "[..] pendiente" "nuevo.test"
out="$(./dypai domain check other nuevo.test 2>&1)"
check "check: still waiting, in plain words" has "$out" "todavía no apunta" "5 minutos"
out="$(./dypai domain rm other nuevo.test 2>&1)"
check "rm" has "$out" "Quitado: nuevo.test, www.nuevo.test"
out="$(./dypai domain add other 2>&1 || true)"
check "usage when the domain is missing" has "$out" "usage"
for _ in $(seq 1 20); do visit shop.test "http://shop.test:$PORT/" | grep -qi "<html" && break; sleep 1; done
check "shop.test serves app other" grep -qi "other" <<<"$(visit shop.test "http://shop.test:$PORT/")"
./dypai doctor >"$WORK/doctor.log" 2>&1 || true
check "doctor lists the own domains" sh -c 'grep -q "shop.test" "$1"' _ "$WORK/doctor.log"

step "MCP tools (stdio, like an AI client)"
DYPAI_URL="$ADMIN" DYPAI_TOKEN="$TOKEN" RECORDS="$DNS_DIR/records.json" SERVER_IP="$IP" \
  "$RUNNER" "$SRC/test/mcp-domains-drive.ts" "$RUNNER" "$DIR/mcp/dypai-mcp.ts" >"$WORK/mcp.log" 2>&1 || { cat "$WORK/mcp.log"; fail "MCP domain tools"; }
sed 's/^/     /' "$WORK/mcp.log"
pass=$((pass + $(grep -c '^ok ' "$WORK/mcp.log")))

step "removing a domain"
code="$(adm DELETE "/v1/apps/demo/domains?domain=mitienda.test")"
check "DELETE → 200, both hosts gone" sh -c '[ "$1" = 200 ] && grep -q "www.mitienda.test" "$2"' _ "$code" "$WORK/out"
check "out of the Caddyfile" not grep -q "mitienda.test" .state/Caddyfile
gone=""
for _ in $(seq 1 20); do gone="$(visit mitienda.test "$OWN/")"; grep -qi "<html" <<<"$gone" || break; sleep 1; done
check "Caddy no longer serves it" not grep -qi "<html" <<<"$gone"
check "the base address still works" grep -qi "<html" <<<"$(curl -s "http://demo.localhost:$PORT/")"
check "no longer trusted for auth" [ -z "$(dco exec -T postgres psql -U postgres -d dypai_registry -Atc "SELECT domain FROM project_domains WHERE domain LIKE '%mitienda%'")" ]
check "emails link to the base address again" [ "$(dco exec -T postgres psql -U postgres -d app_demo -Atc "SELECT auth_redirect_url FROM system.auth_config WHERE id='default'")" = "http://demo.localhost:$PORT" ]
check "CORS credentials gone for it" lacks "$(curl -s -D - -o /dev/null "$API/api/v0/hello" "${ORIGIN_HDR[@]}" | tr -d '\r')" "access-control-allow-credentials"
code="$(adm DELETE "/v1/apps/demo/domains?domain=mitienda.test")"
check "removing it again → 404" [ "$code" = "404" ]
code="$(adm POST /v1/apps/demo/domains/check -d '{"domain":"nada.test"}')"
check "checking a domain the app does not have → 404" [ "$code" = "404" ]
check "without the token → 401" [ "$(curl -s -o /dev/null -w '%{http_code}' "$ADMIN/v1/apps/demo/domains")" = "401" ]
