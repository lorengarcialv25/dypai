#!/usr/bin/env bash
# End-to-end test of moving an app: fake DYPAI cloud → export → ./dypai import
# into a fresh box. Synthetic data only; never touches a real cloud.
#
#   1. box A (a throwaway install) plays the cloud ENGINE: a user signs up and
#      in, writes a note, uploads a file → real better-auth sessions/JWKS
#   2. the fake cloud: a Postgres with the real control-plane tables (keys
#      under a fake PLATFORM key, the project DB with cloud-only roles and an
#      OLDER schema) and a Garage playing R2 (files + a frontend release)
#   3. box A is deleted; selfhost/export/export.ts exports from the fake cloud
#      with a READ-ONLY database user; then the fake cloud is deleted too
#   4. box B (fresh) runs ./dypai import, and we check: old password, old
#      session token, old JWT, endpoint, credential (webhook), file, frontend,
#      cron; then re-import (update) and box → box export/import
#
#   SMOKE_PORT=28181 selfhost/test/import.sh      (Docker + curl + python3)
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
RUN="imp$$"
PA="dypai-${RUN}-a"; PB="dypai-${RUN}-b"
NET="${RUN}-fcnet"
WORK="$(mktemp -d)"
PASS_PHRASE="correct horse battery staple $$"
WEBHOOK_TOKEN="tok-$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
MARKER="Tienda migrada $$"
EMAIL="alice-$$@example.com"; PASSWORD="Alice-pass-123"

pass=0
ok() { pass=$((pass + 1)); printf '  ok  %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
check() { local msg="$1"; shift; if "$@"; then ok "$msg"; else fail "$msg"; fi; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }

cleanup() {
  local code=$?
  step "cleanup"
  for d in a b; do
    local p="dypai-${RUN}-$d"
    if [ -f "$WORK/$d/selfhost/.env" ]; then (cd "$WORK/$d/selfhost" && DYPAI_PROJECT="$p" ./dypai down -v --yes >/dev/null 2>&1) || true; fi
  done
  docker rm -f "${RUN}-fc-pg" "${RUN}-fc-r2" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker rmi "dypai-exporter:${RUN}" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nIMPORT TEST PASSED (%d checks)\n' "$pass" || printf '\nIMPORT TEST FAILED\n' >&2
}
trap cleanup EXIT

export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
install_copy() {
  mkdir -p "$WORK/$1/selfhost"
  (cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' -cf - .) | (cd "$WORK/$1/selfhost" && tar -xf -)
}
# Run a script inside a box's admin container (engine image, box env).
box_bun() {
  local dir="$1" proj="$2"; shift 2
  (cd "$dir" && COMPOSE_PROFILES=tools docker compose -p "$proj" --env-file .env run --rm --no-deps -T \
    -e WEBHOOK_TOKEN="$WEBHOOK_TOKEN" -e FRONTEND_MARKER="$MARKER" -e FC_PG_PASS="$FC_PG_PASS" \
    -e FC_PLATFORM_KEY="$FC_PLATFORM_KEY" -e FC_S3_KEY="$FC_S3_KEY" -e FC_S3_SECRET="$FC_S3_SECRET" \
    --entrypoint sh admin /app/selfhost-shim/start.sh "$@")
}

# ─── 1. fake cloud infrastructure ───────────────────────────────────────────
step "fake cloud: Postgres (control plane + project DB) and Garage (as R2)"
FC_PG_PASS="fc$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
FC_PLATFORM_KEY="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '\n')"
FC_S3_KEY="GK$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
FC_S3_SECRET="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
docker network create "$NET" >/dev/null
docker run -d --name "${RUN}-fc-pg" --network "$NET" --network-alias fc-pg -e POSTGRES_PASSWORD="$FC_PG_PASS" --memory 512m pgvector/pgvector:pg17 >/dev/null
mkdir -p "$WORK/fc"
cat > "$WORK/fc/garage.toml" <<EOF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
[s3_api]
s3_region = "garage"
api_bind_addr = "[::]:3900"
EOF
docker run -d --name "${RUN}-fc-r2" --network "$NET" --network-alias fc-r2 -v "$WORK/fc/garage.toml:/etc/garage.toml:ro" --memory 256m dxflrs/garage:v2.6.0 >/dev/null
fcg() { docker exec -e RUST_LOG=warn "${RUN}-fc-r2" /garage "$@"; }
for i in $(seq 1 60); do fcg status >/dev/null 2>&1 && break; sleep 1; done
fcg layout assign -z dc1 -c 1G "$(fcg node id -q | cut -d@ -f1)" >/dev/null
fcg layout apply --version 1 >/dev/null
fcg key import --yes -n fc "$FC_S3_KEY" "$FC_S3_SECRET" >/dev/null
for b in fc-r2-private fc-r2-public dypai-frontends; do fcg bucket create "$b" >/dev/null; fcg bucket allow --read --write --owner "$b" --key "$FC_S3_KEY" >/dev/null; done
until docker exec "${RUN}-fc-pg" pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done; sleep 2
fcpsql() { docker exec -i "${RUN}-fc-pg" psql -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fcpsql -c "CREATE DATABASE controlplane"
fcpsql -d controlplane < "$SRC/test/fakecloud/controlplane.sql" >/dev/null
# The cloud's per-project roles (stripped on import).
fcpsql -c "CREATE ROLE studio_sql NOLOGIN; CREATE ROLE tenant_shop NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOINHERIT LOGIN"
ok "fake cloud up (network $NET)"

# ─── 2. box A = the cloud engine; real users, sessions, files ───────────────
step "box A (plays the cloud engine): app 'shop', a user, a note, a file"
install_copy a
A="$WORK/a/selfhost"; APIA="http://api.shop.localhost:$PORT"
(cd "$A" && DYPAI_PROJECT="$PA" ./dypai up >"$WORK/upA.log" 2>&1) || { tail -40 "$WORK/upA.log"; fail "box A up"; }
(cd "$A" && DYPAI_PROJECT="$PA" ./dypai new-app shop --with-cron >"$WORK/newA.log" 2>&1) || { cat "$WORK/newA.log"; fail "new-app shop"; }
curl -fsS -X POST "$APIA/api/v0/auth/sign-up/email" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Alice\"}" >/dev/null
out="$(curl -fsS -X POST "$APIA/api/v0/auth/sign-in/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")"
OLD_SESSION="$(echo "$out" | json 'd["session_token"]')"; OLD_JWT="$(echo "$out" | json 'd["jwt"]')"
AUTH=(-H "authorization: Bearer $OLD_JWT" -H 'content-type: application/json')
curl -fsS -X POST "$APIA/api/v0/notes-add" "${AUTH[@]}" -d '{"text":"nota escrita en la nube"}' >/dev/null
printf 'factura de prueba %s' "$$" > "$WORK/file.txt"; SIZE="$(wc -c < "$WORK/file.txt" | tr -d ' ')"
out="$(curl -fsS -X POST "$APIA/api/v0/upload" "${AUTH[@]}" -d "{\"file_path\":\"docs/factura.txt\",\"content_type\":\"text/plain\",\"size_bytes\":$SIZE}")"
curl -fsS -X PUT -H 'content-type: text/plain' --data-binary @"$WORK/file.txt" "$(echo "$out" | json 'd["upload_url"]')" >/dev/null
curl -fsS -X POST "$APIA/api/v0/upload" "${AUTH[@]}" -d "{\"file_path\":\"docs/factura.txt\",\"storage_path\":\"$(echo "$out" | json 'd["storage_path"]')\",\"filename\":\"factura.txt\",\"size_bytes\":$SIZE,\"confirm\":true}" >/dev/null
box_bun "$A" "$PA" /selfhost/test/fakecloud/build.ts prepare-source shop > "$WORK/prep.log"
PID="$(grep '^PROJECT_ID=' "$WORK/prep.log" | cut -d= -f2)"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$APIA/api/v0/webhooks/inbound" -H "X-Token: $WEBHOOK_TOKEN" -H 'content-type: application/json' -d '{}')"
bad="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$APIA/api/v0/webhooks/inbound" -H "X-Token: wrong" -H 'content-type: application/json' -d '{}')"
check "source app ready (project $PID; webhook checks its credential on box A: $code / wrong $bad)" [ "$code" = "200" -a "$bad" = "401" ]

# ─── 3. turn box A's data into the fake cloud ───────────────────────────────
step "fake cloud: project DB (cloud roles, older schema), control plane, R2"
DBC="project_${PID//-/_}"
(cd "$A" && docker compose -p "$PA" exec -T postgres pg_dump -U postgres -Fc app_shop) > "$WORK/a.dump"
fcpsql -c "CREATE DATABASE $DBC"
# --no-acl: box A's dump grants to its own tenant_app_shop role, which the fake
# cloud does not have (the cloud-style grants are added below).
docker exec -i "${RUN}-fc-pg" pg_restore -U postgres --no-owner --no-acl -d "$DBC" < "$WORK/a.dump"
fcpsql -d "$DBC" <<'SQL'
GRANT USAGE ON SCHEMA public TO tenant_shop;
GRANT SELECT, INSERT ON public.notes TO tenant_shop;
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rw ON public.notes TO tenant_shop USING (true);
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO studio_sql;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO studio_sql;
-- An older project: a system table and a column the current template has.
DROP TABLE system.pdf_documents;
ALTER TABLE system.schedules DROP COLUMN sync_attempts;
-- What the exporter needs in production: read everything, bypass RLS (pg_dump
-- refuses to dump RLS tables otherwise), write nothing.
CREATE ROLE exporter_ro LOGIN BYPASSRLS PASSWORD 'ro-pass' IN ROLE pg_read_all_data;
SQL
(cd "$A" && docker network connect --alias fc-pg "${PA}_default" "${RUN}-fc-pg" && docker network connect --alias fc-r2 "${PA}_default" "${RUN}-fc-r2")
box_bun "$A" "$PA" /selfhost/test/fakecloud/build.ts build-cloud shop | sed 's/^/     /'
ok "fake cloud holds the app"
(cd "$A" && DYPAI_PROJECT="$PA" ./dypai down -v --yes >/dev/null 2>&1); rm -rf "$WORK/a"
ok "box A deleted (the app now only exists in the fake cloud)"

# ─── 4. export from the fake cloud (read-only user) ─────────────────────────
step "export.ts against the fake cloud (read-only DB user)"
docker build -q -f "$SRC/export/Dockerfile" -t "dypai-exporter:${RUN}" "$SRC" >/dev/null
mkdir -p "$WORK/out"
docker run --rm --network "$NET" -v "$WORK/out:/out" \
  -e CONTROL_PLANE_DATABASE_URL="postgresql://exporter_ro:ro-pass@fc-pg:5432/controlplane" \
  -e PROJECT_DATABASE_URL="postgresql://exporter_ro:ro-pass@fc-pg:5432/{db}" \
  -e PLATFORM_ENCRYPTION_KEY="$FC_PLATFORM_KEY" \
  -e S3_ENDPOINT=http://fc-r2:3900 -e S3_REGION=garage -e S3_ACCESS_KEY_ID="$FC_S3_KEY" -e S3_SECRET_ACCESS_KEY="$FC_S3_SECRET" \
  -e DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" \
  "dypai-exporter:${RUN}" --project "$PID" --out /out/shop.dypai 2>&1 | sed 's/^/     /'
check "bundle written" [ -s "$WORK/out/shop.dypai" ]
mkdir -p "$WORK/peek" && tar -xzf "$WORK/out/shop.dypai" -C "$WORK/peek"
check "bundle layout: manifest, db.dump, sealed keys, files, frontend" \
  test -f "$WORK/peek/manifest.json" -a -f "$WORK/peek/db.dump" -a -f "$WORK/peek/storage/dypai-storage/docs/factura.txt" -a -f "$WORK/peek/frontend/dist/assets/app.js"
check "keys.json is sealed (no secret in clear)" python3 -c "import json,sys; d=json.load(open('$WORK/peek/keys.json')); sys.exit(0 if d['cipher']['name']=='aes-256-gcm' and 'jwt_secret' not in json.dumps(d) else 1)"
codes="$(python3 -c "import json; print(','.join(sorted(w['code'] for w in json.load(open('$WORK/peek/manifest.json'))['warnings'])))")"
check "manifest warnings: $codes" sh -c "echo '$codes' | grep -q managed_ai && echo '$codes' | grep -q npm_imports && echo '$codes' | grep -q db_roles && echo '$codes' | grep -q webhooks"
check "frontend = the live release, not the legacy tree" grep -q "$MARKER" "$WORK/peek/frontend/dist/index.html"
docker rm -f "${RUN}-fc-pg" "${RUN}-fc-r2" >/dev/null; docker network rm "$NET" >/dev/null
ok "fake cloud deleted (the bundle must be self-contained)"

# ─── 5. import into a fresh box ─────────────────────────────────────────────
step "box B (fresh): ./dypai import shop.dypai"
install_copy b
B="$WORK/b/selfhost"; API="http://api.shop.localhost:$PORT"; WEB="http://shop.localhost:$PORT"
(cd "$B" && DYPAI_PROJECT="$PB" ./dypai up >"$WORK/upB.log" 2>&1) || { tail -40 "$WORK/upB.log"; fail "box B up"; }
cp "$WORK/out/shop.dypai" "$WORK/shop.dypai"
T0="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" "$B/dypai" import shop.dypai) 2>&1 | tee "$WORK/import1.log" | sed 's/^/     /'
check "import finished" grep -q "App 'shop' imported" "$WORK/import1.log"
bpsql() { (cd "$B" && docker compose -p "$PB" exec -T postgres psql -U postgres -qAt "$@"); }

step "the app on box B"
out="$(curl -fsS -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")"
NEW_JWT="$(echo "$out" | json 'd["jwt"]')"
check "existing user signs in with the OLD password" [ "${#NEW_JWT}" -gt 100 ]
out="$(curl -fsS "$API/api/v0/auth/get-session" -H "authorization: Bearer $OLD_SESSION")"
check "OLD session token (made in the cloud) is still valid → $(echo "$out" | json 'd["user"]["email"]')" [ "$(echo "$out" | json 'd["user"]["email"]')" = "$EMAIL" ]
out="$(curl -fsS "$API/api/v0/notes-list" -H "authorization: Bearer $OLD_JWT")"
check "OLD JWT (signed by the cloud's key) accepted; data intact: $(echo "$out" | json 'd[0]["text"]')" [ "$(echo "$out" | json 'd[0]["text"]')" = "nota escrita en la nube" ]
check "public endpoint" [ "$(curl -fsS "$API/api/v0/hello" | json 'd["ok"]')" = "True" ]
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v0/webhooks/inbound" -H "X-Token: $WEBHOOK_TOKEN" -H 'content-type: application/json' -d '{}')"
bad="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v0/webhooks/inbound" -H "X-Token: wrong" -H 'content-type: application/json' -d '{}')"
check "stored credential decrypts (webhook with the right token $code, wrong token $bad)" [ "$code" = "200" -a "$bad" = "401" ]
out="$(curl -fsS -X POST "$API/api/v0/download" -H "authorization: Bearer $NEW_JWT" -H 'content-type: application/json' -d '{"file_path":"docs/factura.txt"}')"
got="$(curl -fsS "$(echo "$out" | json 'd["signed_url"]')")"
check "file uploaded in the cloud downloads from box B storage" [ "$got" = "$(cat "$WORK/file.txt")" ]
check "frontend served (the cloud's live release)" sh -c "curl -fsS '$WEB/' | grep -q '$MARKER' && curl -fsS '$WEB/some/route' | grep -q '$MARKER' && curl -fsS '$WEB/assets/app.js' | grep -q release"
check "provider_bucket rewritten to this box's buckets" [ "$(bpsql -d app_shop -c "SELECT string_agg(DISTINCT provider_bucket, ',') FROM storage.buckets")" = "dypai-private,dypai-public" ]
check "older schema completed (system.pdf_documents, schedules.sync_attempts)" [ "$(bpsql -d app_shop -c "SELECT (to_regclass('system.pdf_documents') IS NOT NULL)::text || (SELECT count(*) FROM information_schema.columns WHERE table_schema='system' AND table_name='schedules' AND column_name='sync_attempts')")" = "true1" ]
check "cloud roles stripped (no tenant_shop / studio_sql left)" [ "$(bpsql -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('tenant_shop','studio_sql')")" = "0" ]
check "engine on box B enforces per-app SQL roles" \
  [ "$(cd "$B" && docker compose -p "$PB" exec -T engine printenv PROJECT_SQL_ROLE_MODE | tr -d '\r')" = "enforce" ]
check "import gave the app its own role (tenant_app_shop owns public.notes)" \
  [ "$(bpsql -d app_shop -c "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'notes'")" = "tenant_app_shop" ]
check "tenant_app_shop is not a superuser and cannot connect to the registry" \
  [ "$(bpsql -d postgres -c "SELECT rolsuper::text || has_database_privilege('tenant_app_shop', 'dypai_registry', 'CONNECT')::text FROM pg_roles WHERE rolname = 'tenant_app_shop'")" = "falsefalse" ]
n=0
for i in $(seq 1 45); do
  n="$(bpsql -d app_shop -c "SELECT count(*) FROM public.ticks WHERE fired_at > '$T0'")"
  [ "$n" -ge 1 ] && break; sleep 2
done
check "cron fires on box B ($n new tick(s))" [ "$n" -ge 1 ]

step "re-import the same bundle (update, idempotent)"
(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" "$B/dypai" import shop.dypai) > "$WORK/import2.log" 2>&1 || { cat "$WORK/import2.log"; fail "re-import"; }
check "second import updates the same app" grep -q "App 'shop' updated" "$WORK/import2.log"
check "still one app" [ "$(bpsql -d dypai_registry -c "SELECT count(*) FROM selfhost_apps")" = "1" ]
out="$(curl -fsS "$API/api/v0/auth/get-session" -H "authorization: Bearer $OLD_SESSION")"
check "old session still valid after re-import" [ "$(echo "$out" | json 'd["user"]["email"]')" = "$EMAIL" ]
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v0/auth/sign-in/email" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"wrong\"}")"
check "wrong password still refused ($code)" [ "$code" = "401" ]
code="$(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="not the right passphrase" "$B/dypai" import shop.dypai >/dev/null 2>&1; echo $?)"
check "wrong passphrase → refused before touching anything (exit $code)" [ "$code" != "0" ]

step "box → box: ./dypai export shop, then import that file"
curl -fsS -X POST "$API/api/v0/notes-add" -H "authorization: Bearer $NEW_JWT" -H 'content-type: application/json' -d '{"text":"nota escrita en la caja B"}' >/dev/null
(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" "$B/dypai" export shop -o shop-box.dypai) | sed 's/^/     /'
check "box export written" [ -s "$WORK/shop-box.dypai" ]
(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" "$B/dypai" import shop-box.dypai) > "$WORK/import3.log" 2>&1 || { cat "$WORK/import3.log"; fail "import of box export"; }
out="$(curl -fsS "$API/api/v0/notes-list" -H "authorization: Bearer $OLD_JWT")"
check "box export round-trips (2 notes, old JWT valid)" [ "$(echo "$out" | json 'len(d)')" = "2" ]
got="$(curl -fsS "$(curl -fsS -X POST "$API/api/v0/download" -H "authorization: Bearer $NEW_JWT" -H 'content-type: application/json' -d '{"file_path":"docs/factura.txt"}' | json 'd["signed_url"]')")"
check "file still there after box round-trip" [ "$got" = "$(cat "$WORK/file.txt")" ]
