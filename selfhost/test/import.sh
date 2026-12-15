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
#   4. box B (fresh) runs ./dypai import-cloud <move code> against a fake
#      DYPAI Core (test/fakecore.ts: download by token → presigned "R2"), and we
#      check: old password, old session token, old JWT, endpoint, credential
#      (webhook), file, frontend, cron; then re-import from the file (update),
#      box → box export/import, and the MCP tool import_from_cloud (update,
#      progress, expired code)
#
#   SMOKE_PORT=28181 selfhost/test/import.sh      (Docker + curl + python3)
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-18080}"
RUN="imp$$"
PA="dypai-${RUN}-a"; PB="dypai-${RUN}-b"
NET="${RUN}-fcnet"
WORK="$(mktemp -d)"
# Move codes carry the passphrase: base64url characters only (dypai-move-<token>.<passphrase>).
PASS_PHRASE="horse-battery-staple-$(od -An -tx1 -N6 /dev/urandom | tr -d ' \n')"
MOVE_TOKEN="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n' | cut -c1-40)"
MOVE_CODE="dypai-move-${MOVE_TOKEN}.${PASS_PHRASE}"
UPLOAD_SIG="$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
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
  # Containers joined to a box's network first: `down` cannot remove a network still in use.
  docker rm -f "${RUN}-fc-pg" "${RUN}-fc-r2" "${RUN}-fakecore" >/dev/null 2>&1 || true
  for d in a b; do
    local p="dypai-${RUN}-$d"
    if [ -f "$WORK/$d/selfhost/.env" ]; then (cd "$WORK/$d/selfhost" && DYPAI_PROJECT="$p" ./dypai down -v --yes >/dev/null 2>&1) || true; fi
  done
  docker rm -f "${RUN}-fc-pg" "${RUN}-fc-r2" "${RUN}-fakecore" >/dev/null 2>&1 || true
  docker network rm "$NET" "${RUN}-corenet" >/dev/null 2>&1 || true
  docker rmi "dypai-exporter:${RUN}" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ $code -eq 0 ] && printf '\nIMPORT TEST PASSED (%d checks)\n' "$pass" || printf '\nIMPORT TEST FAILED\n' >&2
}
trap cleanup EXIT

export ENGINE_SRC="$(cd "$SRC/../engine" && pwd)"
export DYPAI_HTTP_PORT="$PORT" DYPAI_HTTPS_PORT="$((PORT + 363))"
install_copy() {
  mkdir -p "$WORK/$1/selfhost"
  (cd "$SRC" && tar --exclude=./.env --exclude=./.state --exclude='./apps/*' --exclude=./panel-ui/node_modules --exclude=./panel-ui/dist -cf - .) | (cd "$WORK/$1/selfhost" && tar -xf -)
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
fcpsql -c "CREATE ROLE cnpg_pooler_pgbouncer NOLOGIN; CREATE ROLE studio_sql NOLOGIN; CREATE ROLE tenant_shop NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN; CREATE ROLE authenticator NOINHERIT LOGIN"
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
-- Older projects: created_by of type uuid (the template and push write text).
ALTER TABLE system.endpoints ALTER COLUMN created_by TYPE uuid USING NULL;
ALTER TABLE system.endpoints_group ALTER COLUMN created_by TYPE uuid USING NULL;
INSERT INTO system.endpoints_group (name, created_by) VALUES ('viejo', '00000000-0000-4000-8000-0000000000aa');
-- A default sign-up role that does not exist (it happens in the cloud too).
UPDATE system.auth_config SET default_signup_role = 'socio';
-- What the exporter needs in production: read everything, bypass RLS (pg_dump
-- refuses to dump RLS tables otherwise), write nothing.
CREATE ROLE exporter_ro LOGIN BYPASSRLS PASSWORD 'ro-pass' IN ROLE pg_read_all_data;
-- What CloudNativePG's pooler puts in every cloud database: its password
-- lookup. It is cloud infrastructure; the import must leave it behind.
CREATE FUNCTION public.user_search(uname text) RETURNS TABLE (usename name, passwd text)
  LANGUAGE sql SECURITY DEFINER AS 'SELECT usename, passwd FROM pg_catalog.pg_shadow WHERE usename=$1;';
REVOKE ALL ON FUNCTION public.user_search(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_search(text) TO cnpg_pooler_pgbouncer;
SQL
# Whole cloud addresses inside the data, in every shape seen in real apps.
fcpsql -d "$DBC" -v pid="$PID" <<'SQL'
INSERT INTO storage.buckets (name, public, provider, provider_bucket) VALUES ('gallery', true, 'r2', 'x');
CREATE TABLE public.photos (id int PRIMARY KEY, url text, short varchar(90), doc jsonb, raw json, tags text[], note text, touched int DEFAULT 0);
CREATE FUNCTION public.photos_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.touched := OLD.touched + 1; RETURN NEW; END $$;
CREATE TRIGGER photos_touch BEFORE UPDATE ON public.photos FOR EACH ROW EXECUTE FUNCTION public.photos_touch();
INSERT INTO public.photos VALUES
 (1, 'https://static.dypai.es/' || :'pid' || '/gallery/foto%201.txt', NULL, NULL, NULL, NULL, NULL),
 (2, 'https://static.dypai.app/' || :'pid' || '/gallery/foto%201.txt?v=3', NULL, NULL, NULL, NULL, NULL),
 (3, NULL, NULL, jsonb_build_object('foto', 'https://static.dypai.es/templates/pack/receta.png', 'n', 1), json_build_object('foto', 'https://static.dypai.es/templates/pack/receta.png'),
     ARRAY['https://static.dypai.es/templates/pack/receta.png', 'x,"y"'], 'Mira https://static.dypai.es/templates/pack/receta.png, y https://shop.dypai.app/hola.'),
 (4, 'https://static.dypai.es/templates/pack/ya-no-existe.png', 'https://static.dypai.es/templates/pack/' || repeat('a', 45) || '.png', NULL, NULL, NULL, 'https://otra.dypai.app/ se queda'),
 (5, 'https://curso.dypai.app/login', NULL, NULL, NULL, NULL, NULL);
SQL
(cd "$A" && docker network connect --alias fc-pg "${PA}_default" "${RUN}-fc-pg" && docker network connect --alias fc-r2 "${PA}_default" "${RUN}-fc-r2")
box_bun "$A" "$PA" /selfhost/test/fakecloud/build.ts build-cloud shop | sed 's/^/     /'
ok "fake cloud holds the app"
# Leave box A's network first, or `down` cannot remove it (it leaked one per run).
docker network disconnect "${PA}_default" "${RUN}-fc-pg" >/dev/null; docker network disconnect "${PA}_default" "${RUN}-fc-r2" >/dev/null
(cd "$A" && DYPAI_PROJECT="$PA" ./dypai down -v --yes >/dev/null 2>&1); rm -rf "$WORK/a"
ok "box A deleted (the app now only exists in the fake cloud)"

# ─── 4. export from the fake cloud (read-only user) ─────────────────────────
step "export.ts against the fake cloud (read-only DB user), uploading like the Core's Job"
# The fake Core API + R2 of «Llévate tu app» (test/fakecore.ts).
mkdir -p "$WORK/fakecore"
# Its own network (outlives the fake cloud's); joined to the others as "fakecore".
docker network create "${RUN}-corenet" >/dev/null
docker run -d --name "${RUN}-fakecore" --network "${RUN}-corenet" -p 127.0.0.1::8787 \
  -e TOKEN="$MOVE_TOKEN" -e UPLOAD_SIG="$UPLOAD_SIG" -v "$WORK/fakecore:/data" -v "$SRC/test/fakecore.ts:/fakecore.ts:ro" \
  --memory 256m oven/bun:1 bun /fakecore.ts >/dev/null
FAKECORE_URL="http://$(docker port "${RUN}-fakecore" 8787/tcp | head -n1)"
docker network connect --alias fakecore "$NET" "${RUN}-fakecore"
for i in $(seq 1 30); do curl -fsS "$FAKECORE_URL/__stats" >/dev/null 2>&1 && break; sleep 1; done
docker build -q -f "$SRC/export/Dockerfile" -t "dypai-exporter:${RUN}" "$SRC" >/dev/null
mkdir -p "$WORK/out"
docker run --rm --network "$NET" -v "$WORK/out:/out" \
  -e DYPAI_BUNDLE_UPLOAD_URL="http://fakecore:8787/upload/$UPLOAD_SIG" \
  -e CONTROL_PLANE_DATABASE_URL="postgresql://exporter_ro:ro-pass@fc-pg:5432/controlplane" \
  -e PROJECT_DATABASE_URL="postgresql://exporter_ro:ro-pass@fc-pg:5432/{db}" \
  -e PLATFORM_ENCRYPTION_KEY="$FC_PLATFORM_KEY" \
  -e S3_ENDPOINT=http://fc-r2:3900 -e S3_REGION=garage -e S3_ACCESS_KEY_ID="$FC_S3_KEY" -e S3_SECRET_ACCESS_KEY="$FC_S3_SECRET" \
  -e DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" \
  "dypai-exporter:${RUN}" --project "$PID" --out /out/shop.dypai 2>&1 | sed 's/^/     /'
check "bundle uploaded to the presigned URL; no local copy left in the Job" sh -c "[ ! -e '$WORK/out/shop.dypai' ] && [ -s '$WORK/fakecore/bundle.dypai' ]"
cp "$WORK/fakecore/bundle.dypai" "$WORK/out/shop.dypai"
check "bundle written" [ -s "$WORK/out/shop.dypai" ]
mkdir -p "$WORK/peek" && tar -xzf "$WORK/out/shop.dypai" -C "$WORK/peek"
check "bundle layout: manifest, db.dump, sealed keys, files, frontend" \
  test -f "$WORK/peek/manifest.json" -a -f "$WORK/peek/db.dump" -a -f "$WORK/peek/storage/dypai-storage/docs/factura.txt" -a -f "$WORK/peek/frontend/dist/assets/app.js"
check "file + folder with the same name (cert.pdf and cert.pdf/1.pdf): both in the bundle, one set aside" python3 -c "
import json,sys
idx=[json.loads(l) for l in open('$WORK/peek/storage-index.jsonl')]
e={o['path'].split('docs/')[-1]:o for o in idx if 'docs/cert.pdf' in o['path']}
moved=[o for o in e.values() if o.get('file')]
got={k:open('$WORK/peek/storage/'+o['bucket']+'/'+(o.get('file') or o['path'])).read() for k,o in e.items()}
sys.exit(0 if got=={'cert.pdf':'CERT-FILE','cert.pdf/1.pdf':'CERT-INNER'} and len(moved)==1 else 1)"
check "keys.json is sealed (no secret in clear)" python3 -c "import json,sys; d=json.load(open('$WORK/peek/keys.json')); sys.exit(0 if d['cipher']['name']=='aes-256-gcm' and 'jwt_secret' not in json.dumps(d) else 1)"
codes="$(python3 -c "import json; print(','.join(sorted(w['code'] for w in json.load(open('$WORK/peek/manifest.json'))['warnings'])))")"
check "manifest warnings: $codes" sh -c "echo '$codes' | grep -q managed_ai && echo '$codes' | grep -q npm_imports && echo '$codes' | grep -q db_roles && echo '$codes' | grep -q webhooks"
check "frontend = the live release, not the legacy tree" grep -q "$MARKER" "$WORK/peek/frontend/dist/index.html"
docker network disconnect "$NET" "${RUN}-fakecore" >/dev/null
docker rm -f "${RUN}-fc-pg" "${RUN}-fc-r2" >/dev/null; docker network rm "$NET" >/dev/null
ok "fake cloud deleted (the bundle must be self-contained)"

# ─── 5. import into a fresh box ─────────────────────────────────────────────
step "box B (fresh): ./dypai import-cloud <move code> (fake DYPAI cloud)"
install_copy b
B="$WORK/b/selfhost"; API="http://api.shop.localhost:$PORT"; WEB="http://shop.localhost:$PORT"
export DYPAI_CLOUD_URL="http://fakecore:8787"   # box B's admin API asks this "cloud"
export DYPAI_CLOUD_FILES_URL="http://fakecore:8787/files"
(cd "$B" && DYPAI_PROJECT="$PB" ./dypai up >"$WORK/upB.log" 2>&1) || { tail -40 "$WORK/upB.log"; fail "box B up"; }
docker network connect --alias fakecore "${PB}_default" "${RUN}-fakecore"
cp "$WORK/out/shop.dypai" "$WORK/shop.dypai"
T0="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
code="$(cd "$WORK" && echo "dypai-move-${MOVE_TOKEN}.wrong-passphrase-123" | DYPAI_PROJECT="$PB" "$B/dypai" import-cloud - >"$WORK/import0.log" 2>&1; echo $?)"
check "a code with the wrong passphrase is refused before touching anything (exit $code)" \
  sh -c "[ '$code' != 0 ] && grep -qi passphrase '$WORK/import0.log' && [ \"\$(cd '$B' && docker compose -p '$PB' exec -T postgres psql -U postgres -qAt -d dypai_registry -c 'SELECT count(*) FROM selfhost_apps')\" = 0 ]"
(cd "$WORK" && echo "$MOVE_CODE" | DYPAI_PROJECT="$PB" "$B/dypai" import-cloud -) 2>&1 | tee "$WORK/import1.log" | sed 's/^/     /'
check "import-cloud finished" grep -q "App 'shop' imported" "$WORK/import1.log"
stats="$(curl -fsS "$FAKECORE_URL/__stats")"
check "downloaded once with the token in a header, the presigned URL fetched without it" \
  [ "$(echo "$stats" | json 'str(d["downloads"]) + "/" + str(d["r2_gets"]) + "/" + str(d["r2_with_auth"])')" = "2/2/0" ]
check "the token never travelled in a URL" sh -c "! echo '$stats' | grep -q '$MOVE_TOKEN'"
check "the downloaded file and its unpacked copy are gone" [ -z "$(ls -A "$B/.state/imports")" ]
check "neither the token nor the passphrase in the box's logs" \
  sh -c "! (cd '$B' && docker compose -p '$PB' logs api engine caddy 2>&1) | grep -q -e '$MOVE_TOKEN' -e '$PASS_PHRASE'"
check "nor in the import's own output" sh -c "! grep -q -e '$MOVE_TOKEN' -e '$PASS_PHRASE' '$WORK/import1.log' '$WORK/import0.log'"
bpsql() { (cd "$B" && docker compose -p "$PB" exec -T postgres psql -U postgres -qAt "$@"); }
doms="$(bpsql -d dypai_registry -c "SELECT string_agg(host || ':' || status, ',' ORDER BY host) FROM selfhost_domains")"
check "its cloud domain waits for its DNS ($doms), not in the Caddyfile" sh -c "[ '$doms' = 'tienda-prueba.example:pending,www.tienda-prueba.example:pending' ] && ! grep -q tienda-prueba '$B/.state/Caddyfile'"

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
clash="$(box_bun "$B" "$PB" /selfhost/test/fakecloud/build.ts clash-objects | LC_ALL=C sort | tr '\n' ' ')"
check "file + folder with the same name restored under their own keys: $clash" [ "$clash" = "cert.pdf/1.pdf=CERT-INNER cert.pdf=CERT-FILE " ]
check "frontend served (the cloud's live release)" sh -c "curl -fsS '$WEB/' | grep -q '$MARKER' && curl -fsS '$WEB/some/route' | grep -q '$MARKER' && curl -fsS '$WEB/assets/app.js' | grep -q release"
check "frontend calls this box's API, not the cloud's (address rewritten)" \
  sh -c "js=\"\$(curl -fsS '$WEB/assets/app.js')\"; echo \"\$js\" | grep -q '$API' && ! echo \"\$js\" | grep -qE 'dypai\.dev|engine\.dypai\.example'"
FILES="http://files.localhost:$PORT/public"
photo() { bpsql -d app_shop -c "SELECT $1 FROM public.photos WHERE id = $2"; }
check "addresses of the app's own files rewritten (both cloud names)" [ "$(photo url 1) $(photo url 2)" = "$FILES/$PID/gallery/foto%201.txt $FILES/$PID/gallery/foto%201.txt?v=3" ]
check "…and they open without signing in: $(curl -s "$(photo url 1)")" [ "$(curl -fsS "$(photo url 1)")" = "FOTO-PROPIA" ]
check "a part of a file can be asked for (video seeking)" [ "$(curl -fsS -r 5-10 -w '%{http_code}' "$(photo url 1)")" = "PROPIA206" ]
check "shared cloud images were copied here (jsonb, json, array, text)" sh -c "[ '$(photo "doc->>'foto'" 3)' = '$FILES/templates/pack/receta.png' ] && [ '$(photo "raw->>'foto'" 3)' = '$FILES/templates/pack/receta.png' ] && [ '$(photo 'tags[1]' 3)' = '$FILES/templates/pack/receta.png' ] && [ \"\$(curl -fsS '$FILES/templates/pack/receta.png')\" = 'SHARED templates/pack/receta.png' ]"
check "text around an address is intact, the web's free name too" [ "$(photo note 3)" = "Mira $FILES/templates/pack/receta.png, y $WEB/hola." ]
check "someone else's address stays" [ "$(photo note 4)" = "https://otra.dypai.app/ se queda" ]
check "an image whose address the web builds at run time was copied too" [ "$(curl -fsS "$FILES/templates/pack/assets/icons/pesa.png")" = "SHARED templates/pack/assets/icons/pesa.png" ]
check "the web shows this server's files and address" sh -c "js=\"\$(curl -fsS '$WEB/assets/app.js')\"; echo \"\$js\" | grep -q '$FILES/$PID/gallery' && echo \"\$js\" | grep -q '$WEB/hola' && ! echo \"\$js\" | grep -q 'dypai\.\(es\|app\)'"
check "the app's triggers did not run" [ "$(photo 'touched' 1)$(photo 'touched' 3)" = "00" ]
check "a column too short for the new address is reported, not broken" sh -c "grep -q 'public.photos.short' '$WORK/import1.log' && grep -q '1 address(es).*no longer has\|2 address(es).*no longer has' '$WORK/import1.log'"
code="$(curl -s -o /dev/null -w '%{http_code}' "$FILES/")/$(curl -s -o /dev/null -w '%{http_code}' -X PUT -d x "$FILES/$PID/gallery/x.txt")/$(curl -s -o /dev/null -w '%{http_code}' "$FILES/$PID/docs/factura.txt")"
check "no listing, no writing, private files not reachable there ($code)" [ "$code" = "404/405/404" ]
check "the cloud's pooler lookup was left behind" [ "$(bpsql -d app_shop -c "SELECT count(*) FROM pg_proc WHERE proname = 'user_search'")" = "0" ]
check "provider_bucket rewritten to this box's buckets" [ "$(bpsql -d app_shop -c "SELECT string_agg(DISTINCT provider_bucket, ',') FROM storage.buckets")" = "dypai-private,dypai-public" ]
check "older schema completed (system.pdf_documents, schedules.sync_attempts)" [ "$(bpsql -d app_shop -c "SELECT (to_regclass('system.pdf_documents') IS NOT NULL)::text || (SELECT count(*) FROM information_schema.columns WHERE table_schema='system' AND table_name='schedules' AND column_name='sync_attempts')")" = "true1" ]
check "cloud roles stripped (no tenant_shop / studio_sql left)" [ "$(bpsql -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('tenant_shop','studio_sql')")" = "0" ]
check "engine on box B enforces per-app SQL roles" \
  [ "$(cd "$B" && docker compose -p "$PB" exec -T engine printenv PROJECT_SQL_ROLE_MODE | tr -d '\r')" = "enforce" ]
check "import gave the app its own role (tenant_app_shop owns public.notes)" \
  [ "$(bpsql -d app_shop -c "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'notes'")" = "tenant_app_shop" ]
check "tenant_app_shop is not a superuser and cannot connect to the registry" \
  [ "$(bpsql -d postgres -c "SELECT rolsuper::text || has_database_privilege('tenant_app_shop', 'dypai_registry', 'CONNECT')::text FROM pg_roles WHERE rolname = 'tenant_app_shop'")" = "falsefalse" ]
check "older uuid created_by columns are text now, as in the template" \
  [ "$(bpsql -d app_shop -c "SELECT string_agg(data_type, ',' ORDER BY table_name) FROM information_schema.columns WHERE table_schema = 'system' AND table_name IN ('endpoints', 'endpoints_group') AND column_name = 'created_by'")" = "text,text" ]
check "the report names the endpoint that writes auth.* and the missing sign-up role" \
  sh -c "grep -q 'make-admin (auth.user)' '$WORK/import1.log' && grep -q '/api/v0/admin/users' '$WORK/import1.log' && grep -q \"sign-up role 'socio' does not exist\" '$WORK/import1.log'"
out="$(curl -s -w ' %{http_code}' -X POST "$API/api/v0/auth/sign-up/email" -H 'content-type: application/json' -d '{"email":"nuevo@example.com","password":"Nuevo-pass-123","name":"N"}')"
check "sign-up with that role missing: a clear 503, not a 500 ($(echo "$out" | tail -c 4))" sh -c "echo '$out' | grep -q 'SIGNUP_ROLE_NOT_CONFIGURED' && echo '$out' | grep -q ' 503$'"

step "scheduled tasks and bots arrive paused (the cloud app still runs them)"
check "the import says so, with the command to switch them on" \
  sh -c "grep -q 'PAUSED on this server: 1 scheduled task(s) and 1 bot(s)' '$WORK/import1.log' && grep -q 'dypai schedules shop on --all' '$WORK/import1.log' && grep -q \"Telegram bot 'bot-in'\" '$WORK/import1.log'"
check "the cron is off in the database" [ "$(bpsql -d app_shop -c "SELECT string_agg(is_active::text, ',') FROM system.schedules")" = "false" ]
sleep 70
check "…and does not fire" [ "$(bpsql -d app_shop -c "SELECT count(*) FROM public.ticks WHERE fired_at > '$T0'")" = "0" ]
out="$(cd "$B" && DYPAI_PROJECT="$PB" ./dypai schedules shop 2>/dev/null)"
check "./dypai schedules lists both as off" sh -c "echo '$out' | grep -q '\[off\] tarea programada  tick' && echo '$out' | grep -q '\[off\] bot de Telegram  bot-in'"
(cd "$B" && DYPAI_PROJECT="$PB" ./dypai schedules shop on tick) | sed 's/^/     /'
n=0
for i in $(seq 1 45); do
  n="$(bpsql -d app_shop -c "SELECT count(*) FROM public.ticks WHERE fired_at > '$T0'")"
  [ "$n" -ge 1 ] && break; sleep 2
done
check "switched on by name, the cron fires on box B ($n new tick(s))" [ "$n" -ge 1 ]

step "pull → push of the moved app (code step compiled by DYPAI Compute; uuid created_by)"
(cd "$WORK" && DYPAI_PROJECT="$PB" "$B/dypai" pull shop code/shop) >/dev/null
check "pulled YAML keeps timeout_seconds and drops the Compute reference" \
  sh -c "grep -q 'timeout_seconds: 45' '$WORK/code/shop/dypai/endpoints/code-step.yaml' && ! grep -rq compute_artifact '$WORK/code/shop/dypai'"
rm -f "$WORK/code/shop/dypai/endpoints/npm-thing.yaml"   # npm: needs DYPAI cloud (the push would refuse it)
mkdir -p "$WORK/code/shop/dypai/endpoints/nuevos"
cat > "$WORK/code/shop/dypai/endpoints/nuevos/saludo.yaml" <<'YAML'
name: saludo
method: GET
trigger:
  http_api:
    auth_mode: public
workflow:
  nodes:
    - id: main
      type: set_fields
      return: true
      operation: compose
      fields:
        hola: mundo
YAML
out="$(cd "$WORK" && DYPAI_PROJECT="$PB" "$B/dypai" push shop code/shop --no-migrate -m 'tras la mudanza' 2>&1)" || { echo "$out"; fail "push after pull"; }
check "push after pull works and creates an endpoint in a new group" sh -c "echo '$out' | grep -q saludo"
check "the push leaves the paused bot alone (not registered with Telegram)" sh -c "! echo '$out' | grep -q 'trigger sync bot-in' && [ \"\$(cd '$B' && docker compose -p '$PB' exec -T postgres psql -U postgres -qAt -d dypai_registry -c 'SELECT count(*) FROM selfhost_triggers_on')\" = 0 ]"
check "the new endpoint answers" [ "$(curl -fsS "$API/api/v0/saludo" | json 'd["hola"]')" = "mundo" ]
row="$(bpsql -d app_shop -c "SELECT (workflow_code->>'timeout_seconds') || ',' || (workflow_code->'metadata'->>'source') || ',' || (workflow_code::text LIKE '%compute_artifact%')::text FROM system.endpoints WHERE name = 'code-step'")"
check "code-step after the round trip: timeout, metadata kept; no Compute reference ($row)" [ "$row" = "45,studio,false" ]
check "code-step still runs (on this server's JS runner)" sh -c "curl -fsS -X POST '$API/api/v0/code-step' -H 'content-type: application/json' -d '{}' | grep -q 42"
check "the push left the cron switched on (it is not declared in any file)" [ "$(bpsql -d app_shop -c 'SELECT bool_and(is_active)::text FROM system.schedules')" = "true" ]

step "re-import the same bundle (update, idempotent)"
(cd "$B" && DYPAI_PROJECT="$PB" ./dypai new-app curso >"$WORK/newcurso.log" 2>&1) || { cat "$WORK/newcurso.log"; fail "new-app curso"; }
check "a link to an app that has not been moved stays" [ "$(photo url 5)" = "https://curso.dypai.app/login" ]
bpsql -d app_curso -c "CREATE TABLE public.links (url text); INSERT INTO public.links VALUES ('https://shop.dypai.app/tienda?x=1')" >/dev/null
bpsql -d dypai_registry -c "INSERT INTO selfhost_moved_hosts SELECT 'curso.dypai.app', project_id, 'web' FROM selfhost_apps WHERE slug = 'curso'" >/dev/null
echo 'const u="https://shop.dypai.app/tienda";' > "$B/apps/curso/dist/enlace.js"
(cd "$WORK" && DYPAI_PROJECT="$PB" DYPAI_BUNDLE_PASSPHRASE="$PASS_PHRASE" "$B/dypai" import shop.dypai) > "$WORK/import2.log" 2>&1 || { cat "$WORK/import2.log"; fail "re-import"; }
check "second import updates the same app" grep -q "App 'shop' updated" "$WORK/import2.log"
check "re-import keeps the cron the owner switched on, the bot still off" \
  sh -c "[ '$(bpsql -d app_shop -c 'SELECT bool_and(is_active)::text FROM system.schedules')' = true ] && grep -q 'PAUSED on this server: 0 scheduled task(s) and 1 bot(s)' '$WORK/import2.log'"
check "still one app (plus the test's own)" [ "$(bpsql -d dypai_registry -c "SELECT count(*) FROM selfhost_apps")" = "2" ]
check "links between two moved apps open each other here, whichever came first" \
  [ "$(photo url 5) $(bpsql -d app_curso -c "SELECT url FROM public.links")" = "http://curso.localhost:$PORT/login $WEB/tienda?x=1" ]
check "the other app's published web too" grep -q "$WEB/tienda" "$B/apps/curso/dist/enlace.js"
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
check "public photo still there after box round-trip" [ "$(curl -fsS "$(photo url 1)")" = "FOTO-PROPIA" ]

step "the MCP tool import_from_cloud (an update, with progress), then an expired code"
RUNNER="$(command -v bun || command -v node)"
(cd "$B" && DYPAI_URL="http://admin.localhost:$PORT" DYPAI_TOKEN="$(DYPAI_PROJECT="$PB" ./dypai token 2>/dev/null)" \
  MOVE_CODE="$MOVE_CODE" FAKECORE_URL="$FAKECORE_URL" "$RUNNER" "$SRC/test/mcp-import-drive.ts" "$RUNNER" "$B/mcp/dypai-mcp.ts") | sed 's/^/     /' \
  || fail "MCP import_from_cloud"
ok "MCP import_from_cloud"
out="$(curl -fsS "$API/api/v0/auth/get-session" -H "authorization: Bearer $OLD_SESSION")"
check "after the MCP update the old cloud session is still valid" [ "$(echo "$out" | json 'd["user"]["email"]')" = "$EMAIL" ]
check "web still served after the update" sh -c "curl -fsS '$WEB/' | grep -q '$MARKER'"
