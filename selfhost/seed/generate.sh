#!/usr/bin/env bash
# Regenerates selfhost/seed/project-db.sql — the schema every new app database
# starts from. Maintainer tool: end users never run this (the result is
# committed).
#
# It does NOT reinvent the schema. It runs the control plane's own initializer
# (FastAPI_DYPAI app/services/cluster/database/initializer.py ::
# initialize_internal_db) against a throwaway Postgres, then applies the
# engine's own engine/sql/project-migrations, then pg_dumps the result.
#
#   DYPAI_API_REPO=/path/to/FastAPI_DYPAI API_REF=origin/main ./generate.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ENGINE_DIR="$(cd "$HERE/../../engine" && pwd)"
API_REPO="${DYPAI_API_REPO:-$HERE/../../../../platform/api}"
API_REF="${API_REF:-origin/main}"
PG_IMAGE="${PG_IMAGE:-pgvector/pgvector:pg17}"

WORK="$(mktemp -d)"
NAME="dypai-seed-gen-$$"
NET="dypai-seed-gen-$$"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

API_SHA="$(git -C "$API_REPO" rev-parse "$API_REF")"
mkdir -p "$WORK/app/services/cluster/database"
for f in initializer.py compute_artifact_registry.py; do
  git -C "$API_REPO" show "$API_SHA:app/services/cluster/database/$f" > "$WORK/app/services/cluster/database/$f"
done
touch "$WORK/app/__init__.py" "$WORK/app/services/__init__.py" \
      "$WORK/app/services/cluster/__init__.py" "$WORK/app/services/cluster/database/__init__.py"
cat > "$WORK/run.py" <<'PY'
import asyncio, logging, sys
logging.basicConfig(level=logging.WARNING)
from app.services.cluster.database.initializer import initialize_internal_db
ok = asyncio.run(initialize_internal_db(sys.argv[1]))
sys.exit(0 if ok else 1)
PY

docker network create "$NET" >/dev/null
docker run -d --name "$NAME" --network "$NET" -e POSTGRES_PASSWORD=seed "$PG_IMAGE" >/dev/null
until docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
sleep 2
docker exec "$NAME" psql -U postgres -qc "CREATE DATABASE seed"

docker run --rm --network "$NET" -v "$WORK:/w" -w /w python:3.12-slim \
  sh -c "pip install -q asyncpg==0.30.0 >/dev/null 2>&1 && python run.py postgresql://postgres:seed@$NAME:5432/seed"

for m in "$ENGINE_DIR"/sql/project-migrations/*.sql; do
  docker exec -i "$NAME" psql -U postgres -d seed -v ON_ERROR_STOP=1 -q < "$m"
done

ENGINE_SHA="$(git -C "$ENGINE_DIR" rev-parse HEAD)"
OUT="$HERE/project-db.sql"
{
  echo "-- DYPAI self-host — seed for a NEW app database. GENERATED, do not edit."
  echo "-- Source: FastAPI_DYPAI $API_SHA initializer.py::initialize_internal_db"
  echo "--         + dypai-engine $ENGINE_SHA engine/sql/project-migrations/*.sql"
  echo "-- Regenerate with selfhost/seed/generate.sh"
  echo
  echo "-- Cluster-wide roles (pg_dump does not carry them)."
  echo "DO \$\$ BEGIN"
  for r in anon authenticated service_role; do
    echo "  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$r') THEN CREATE ROLE $r NOLOGIN; END IF;"
  done
  echo "  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOINHERIT LOGIN; END IF;"
  echo "END \$\$;"
  echo "GRANT anon, authenticated, service_role TO authenticator;"
  echo
  docker exec "$NAME" pg_dump -U postgres --no-owner seed \
    | grep -v '^\\restrict\|^\\unrestrict' \
    | sed -e '/^SELECT pg_catalog.set_config(.search_path., .., false);$/d'
} > "$OUT"
echo "wrote $OUT ($(wc -l < "$OUT") lines) from api $API_SHA"
