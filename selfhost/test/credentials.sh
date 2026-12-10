#!/usr/bin/env bash
# End-to-end test of an app's credentials, secrets and social sign-in:
#   ./dypai credentials / secret / auth, the admin API and the MCP tools.
#
# Nothing paid is ever called: endpoints call `fakeapi` (test/fakeapi.ts), a
# fake service on the compose network that only says whether the auth it got
# matched. Like edit.sh: a SEPARATE install (own copy, compose project,
# volumes and port), deleted at the end, also on failure.
#
#   selfhost/test/credentials.sh       (needs Docker, curl, python3, bun or node >= 22.18)
#   SMOKE_PORT=28480 selfhost/test/credentials.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18480}"
PROJECT="dypai-creds-$$"
WORK="$(mktemp -d)"
DIR="$WORK/selfhost"
CODE="$WORK/code/demo"
OTHER="$WORK/code/other"
# Fake values: they only have to match what fakeapi expects.
TOKEN_VALUE="fake-token-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
SECRET_VALUE="fake-secret-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
not() { ! "$@"; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
psql_db() { docker compose -p "$PROJECT" exec -T postgres psql -U postgres -d "$1" -Atc "$2"; }
admin_api() { local m="$1" p="$2"; shift 2; curl -sS -X "$m" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "$@" "$ADMIN$p"; }
admin_code() { local m="$1" p="$2"; shift 2; curl -s -o "$WORK/last.out" -w '%{http_code}' -X "$m" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "$@" "$ADMIN$p"; }
has_all() { local t="$1"; shift; local w; for w in "$@"; do grep -qE -- "$w" <<<"$t" || return 1; done; }
no_values() { ! grep -qF -e "$TOKEN_VALUE" -e "$SECRET_VALUE" -e "sk-fake-openai" -e "gsecret-fake" -e "sk-ant-tty-fake" -e "tty-secret-fake" <<<"$1"; }

cleanup() {
  local code=$?
  if [ -n "${KEEP_BOX:-}" ]; then echo "KEEP_BOX: left running in $DIR (project $PROJECT, token in .env)"; return; fi
  step "down -v (cleanup)"
  if [ -f "$DIR/.env" ]; then
    (cd "$DIR" && DYPAI_PROJECT="$PROJECT" ./dypai down -v --yes >/dev/null 2>&1) || true
  fi
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nCREDENTIALS TEST PASSED (%d checks)\n' "$pass" || printf '\nCREDENTIALS TEST FAILED\n' >&2
}
trap cleanup EXIT

mkdir -p "$DIR"
(cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./api/node_modules --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$DIR" && tar -xf -)
# Test-only additions, picked up by `docker compose` automatically: the fake
# service, and the engine allowed to reach it (its egress guard blocks
# private addresses otherwise).
cat > "$DIR/docker-compose.override.yml" <<EOF
services:
  fakeapi:
    image: dypai-selfhost-api:local
    command: ["bun", "/fake/fakeapi.ts"]
    environment:
      EXPECT_TOKEN: "$TOKEN_VALUE"
      EXPECT_SECRET: "$SECRET_VALUE"
    volumes:
      - ./test/fakeapi.ts:/fake/fakeapi.ts:ro
  engine:
    environment:
      EGRESS_GUARD_ALLOW_HOSTS: fakeapi
EOF
export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_PROJECT="$PROJECT" DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
cd "$DIR"
API="http://api.demo.localhost:$PORT"
API_OTHER="http://api.other.localhost:$PORT"
ADMIN="http://admin.localhost:$PORT"

step "up + two apps (demo, other)"
./dypai up >"$WORK/up.log" 2>&1 || { tail -40 "$WORK/up.log"; fail "./dypai up"; }
TOKEN="$(./dypai token 2>/dev/null)"
./dypai new-app demo >/dev/null
./dypai new-app other >/dev/null
check "engine has no OPENROUTER_API_KEY" [ -z "$(docker compose -p "$PROJECT" exec -T engine printenv OPENROUTER_API_KEY | tr -d '\r' || true)" ]
out="$(./dypai credentials demo)"
check "credentials of a new app: none yet" grep -q "No credentials or secrets yet" <<<"$out"
out="$(./dypai credentials types demo 2>&1)" || { echo "$out"; fail "credentials types"; }
check "types come from the engine registry (openai, stripe, resend, http_request)" \
  has_all "$out" " openai " " stripe " " resend " " http_request "

step "save credentials and a secret (values on stdin only)"
out="$(printf '%s' "$TOKEN_VALUE" | ./dypai credentials add demo --type http_request --name fake)"
check "credential 'fake' created from a bare value on stdin ($out)" grep -q "credential 'fake' (http_request) created" <<<"$out"
out="$(echo '{"apiKey":"sk-fake-openai"}' | ./dypai credentials add demo --type openai --name openai)"
check "credential 'openai' created from JSON on stdin" grep -q "created" <<<"$out"
out="$(printf '%s\n' "$SECRET_VALUE" | ./dypai secret set demo FAKE_KEY)"
check "secret FAKE_KEY created" grep -q "secret FAKE_KEY created" <<<"$out"
if ./dypai secret set demo OTHER "value-in-argv" </dev/null >/dev/null 2>&1; then fail "a value in argv was accepted"; fi
ok "a secret value on the command line is refused"
# As a person at a terminal: prompts answered on a real pty, keys typed hidden.
out="$(python3 "$SRC/test/tty-drive.py" anthropic "" "sk-ant-tty-fake" -- ./dypai credentials add demo 2>&1)" || { echo "$out"; fail "interactive credentials add"; }
check "interactive add: asks the kind, name and key; saves 'anthropic'" grep -q "credential 'anthropic' (anthropic) created" <<<"$out"
check "interactive add: the typed key is not shown on screen" no_values "$out"
out="$(python3 "$SRC/test/tty-drive.py" "tty-secret-fake" -- ./dypai secret set demo TTY_SECRET 2>&1)" || { echo "$out"; fail "interactive secret set"; }
check "interactive secret set: hidden prompt, saved" has_all "$out" "Value of TTY_SECRET \(hidden\)" "secret TTY_SECRET created"
check "interactive secret set: the value is not shown on screen" no_values "$out"
sealed="$(psql_db app_demo "SELECT data_encrypted FROM system.credentials WHERE name = 'fake'")"
check "stored encrypted (Fernet token, no plaintext)" sh -c 'case "$1" in gAAAA*) ! printf %s "$1" | grep -qF "$2" ;; *) false ;; esac' _ "$sealed" "$TOKEN_VALUE"

step "the API validates"
code="$(admin_code POST /v1/apps/demo/credentials -d '{"name":"x","type":"nope","data":{"apiKey":"a"}}')"
check "unknown type → 400" [ "$code" = "400" ]
code="$(admin_code POST /v1/apps/demo/credentials -d '{"name":"x","type":"stripe","data":{}}')"
check "missing required field → 400 ($(cat "$WORK/last.out"))" sh -c '[ "$1" = 400 ] && grep -q apiKey "$2"' _ "$code" "$WORK/last.out"
code="$(admin_code POST /v1/apps/demo/credentials -d '{"name":"x","type":"stripe","data":{"apiKey":"a","bogus":"b"}}')"
check "unknown field → 400" [ "$code" = "400" ]
code="$(admin_code POST /v1/apps/demo/credentials -d '{"name":"fake","type":"stripe","data":{"apiKey":"a"}}')"
check "same name, other type → 409" [ "$code" = "409" ]
code="$(admin_code POST /v1/apps/demo/credentials -d '{"name":"x","type":"custom","data":{}}')"
check "type custom (secrets) refused on the credentials API → 400" [ "$code" = "400" ]
code="$(admin_code POST /v1/apps/demo/secrets -d '{"name":"bad name","value":"v"}')"
check "bad secret name → 400" [ "$code" = "400" ]
code="$(curl -s -o /dev/null -w '%{http_code}' "$ADMIN/v1/apps/demo/credentials")"
check "credentials without the admin token → 401" [ "$code" = "401" ]

step "listing never returns a value"
out="$(./dypai credentials demo)"
echo "$out" | sed 's/^/     /'
check "CLI list shows names and types" has_all "$out" "credential  fake  \(http_request\)" "secret      FAKE_KEY"
check "CLI list has no values" no_values "$out"
out="$(admin_api GET /v1/apps/demo/credentials)$(admin_api GET /v1/apps/demo/secrets)"
check "API lists have no data_encrypted / Fernet tokens" not grep -qE 'data_encrypted|gAAAA' <<<"$out"
check "API lists have no values" no_values "$out"

step "endpoints use them (fakeapi checks the auth)"
(cd "$WORK" && "$DIR/dypai" pull demo code/demo) >/dev/null
cat > "$CODE/dypai/endpoints/call-fake.yaml" <<'EOF'
name: call-fake
method: POST
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: call
      type: http_request
      return: true
      method: POST
      url: http://fakeapi:8099/check
      auth_type: credential
      credential: fake
      never_error: true
      body_type: json
      body_json:
        question: ${input.question}
EOF
cat > "$CODE/dypai/endpoints/call-secret.yaml" <<'EOF'
name: call-secret
method: GET
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: call
      type: http_request
      return: true
      method: GET
      url: http://fakeapi:8099/check-header
      never_error: true
      headers:
        x-api-key: ${secrets.FAKE_KEY}
EOF
cat > "$CODE/dypai/endpoints/ai-managed.yaml" <<'EOF'
name: ai-managed
method: POST
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: ai
      type: agent
      return: true
      provider: openrouter
      prompt: hola
EOF
out="$(cd "$WORK" && "$DIR/dypai" push demo code/demo -m 'endpoints using keys' 2>&1)" || { echo "$out"; fail "push demo"; }
check "push created the endpoints" grep -q "call-fake" <<<"$out"
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{"question":"hi"}' "$API/api/v0/call-fake")"
check "endpoint with credential: fake → fakeapi saw the right Bearer token ($out)" [ "$(echo "$out" | json 'd["ok"]')" = "True" ]
check "the response does not contain the token" no_values "$out"
out="$(curl -sS "$API/api/v0/call-secret")"
check "endpoint with \${secrets.FAKE_KEY} → fakeapi saw the right header ($out)" [ "$(echo "$out" | json 'd["ok"]')" = "True" ]
out="$(admin_api POST /v1/apps/demo/test -d '{"endpoint":"call-fake","body":{"question":"x"},"debug":true}')"
check "test_endpoint debug trace does not reveal the token" no_values "$out"
out="$(admin_api GET '/v1/apps/demo/logs?limit=20')"
check "logs do not reveal values" no_values "$out"

step "update and delete take effect on the next request"
printf '%s' "wrong-token" | ./dypai credentials add demo --type http_request --name fake >/dev/null
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{}' "$API/api/v0/call-fake")"
check "after replacing the key, fakeapi refuses it ($out)" [ "$(echo "$out" | json 'd["ok"]')" = "False" ]
check "replacing kept a single 'fake' row" [ "$(psql_db app_demo "SELECT count(*) FROM system.credentials WHERE name = 'fake'")" = "1" ]
printf '%s' "$TOKEN_VALUE" | ./dypai credentials add demo --type http_request --name fake >/dev/null
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{}' "$API/api/v0/call-fake")"
check "the right key again → ok" [ "$(echo "$out" | json 'd["ok"]')" = "True" ]
./dypai credentials rm demo openai >/dev/null
check "credentials rm deletes it" not grep -q "openai" <<<"$(./dypai credentials demo)"
if ./dypai credentials rm demo openai >/dev/null 2>&1; then fail "deleting a missing credential succeeded"; fi
ok "deleting a missing credential fails"

step "one app does not see the other's credentials or secrets"
check "other: no credentials" grep -q "No credentials or secrets yet" <<<"$(./dypai credentials other)"
(cd "$WORK" && "$DIR/dypai" pull other code/other) >/dev/null
cp "$CODE/dypai/endpoints/call-fake.yaml" "$CODE/dypai/endpoints/call-secret.yaml" "$OTHER/dypai/endpoints/"
(cd "$WORK" && "$DIR/dypai" push other code/other -m 'try to use demo keys') >/dev/null 2>&1 || true
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{}' "$API_OTHER/api/v0/call-fake" || true)"
check "other's endpoint cannot use demo's credential ($(echo "$out" | head -c 160))" not grep -q '"ok":true' <<<"$out"
out="$(curl -sS "$API_OTHER/api/v0/call-secret" || true)"
check "other's \${secrets.FAKE_KEY} is not demo's ($(echo "$out" | head -c 160))" not grep -q '"ok":true' <<<"$out"
check "fakeapi was really reached by the endpoints" [ "$(docker compose -p "$PROJECT" exec -T fakeapi bun -e 'fetch("http://127.0.0.1:8099/calls").then(r=>r.json()).then(d=>console.log(d.calls))' | tr -d '\r')" -ge 5 ]

step "IA gestionada (provider openrouter) on the box: clear error, no call"
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{}' "$API/api/v0/ai-managed" || true)"
check "clear error naming what to use instead ($(echo "$out" | head -c 200))" grep -q "no está disponible en este servidor" <<<"$out"

step "Sign in with Google"
out="$(./dypai auth demo)"
check "auth shows the Google callback URL" grep -q "$API/api/v0/auth/callback/google" <<<"$out"
out="$(printf 'cid-fake.apps.googleusercontent.com\ngsecret-fake\n' | ./dypai auth google demo)"
check "auth google turned on ($out)" grep -q "is ON" <<<"$out"
check "auth_providers row points at a google_oauth credential" \
  [ "$(psql_db app_demo "SELECT p.enabled || ':' || c.type FROM system.auth_providers p JOIN system.credentials c ON c.id = p.credential_id WHERE p.provider = 'google'")" = "true:google_oauth" ]
out="$(curl -sS -X POST -H 'content-type: application/json' -H "origin: http://demo.localhost:$PORT" \
  -d "{\"provider\":\"google\",\"callbackURL\":\"http://demo.localhost:$PORT/\"}" "$API/api/v0/auth/sign-in/social" || true)"
check "the engine now offers Google sign-in with that client id ($(echo "$out" | head -c 160))" grep -q "client_id=cid-fake.apps.googleusercontent.com" <<<"$out"
check "...and the secret is not in that answer" no_values "$out"
./dypai auth google demo --off >/dev/null
check "auth google --off" [ "$(psql_db app_demo "SELECT enabled FROM system.auth_providers WHERE provider = 'google'")" = "f" ]

step "MCP tools over stdio (JSON-RPC, no LLM)"
RUNNER="$(command -v bun || command -v node)"
DYPAI_URL="$ADMIN" DYPAI_TOKEN="$TOKEN" EXPECT_HIDDEN="$TOKEN_VALUE,$SECRET_VALUE,gsecret-fake" \
  "$RUNNER" "$SRC/test/mcp-keys-drive.ts" "$RUNNER" "$DIR/mcp/dypai-mcp.ts" | sed 's/^/     /'
ok "MCP keys drive"
out="$(curl -sS -X POST -H 'content-type: application/json' -d '{}' "$API/api/v0/call-secret")"
check "secret replaced through the MCP is live ($out)" [ "$(echo "$out" | json 'd["ok"]')" = "False" ]
