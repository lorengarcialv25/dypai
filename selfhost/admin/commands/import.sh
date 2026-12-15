# shellcheck shell=bash
# ./dypai import <file.dypai> [--slug name] [--domain example.com] [--force] [--schedules-on]
# ./dypai export <app> [-o file.dypai]
#
# Sourced by ./dypai (uses its dc / psql_q / load_env helpers). The Postgres
# work (pg_restore, psql, pg_dump) runs inside the postgres container; the
# rest in the admin container (admin/commands/import.ts). Bundle format:
# export/FORMAT.md.

admin_secret() {
  COMPOSE_PROFILES="tools" docker compose --env-file "$ENV_FILE" run --rm --no-deps -T \
    -e DYPAI_BUNDLE_PASSPHRASE admin "$@"
}

bundle_passphrase() {
  if [ -z "${DYPAI_BUNDLE_PASSPHRASE:-}" ]; then
    [ -t 0 ] || die "set DYPAI_BUNDLE_PASSPHRASE (the passphrase the bundle was exported with)"
    read -r -s -p "${1:-Bundle passphrase}: " DYPAI_BUNDLE_PASSPHRASE; echo
  fi
  [ "${#DYPAI_BUNDLE_PASSPHRASE}" -ge 12 ] || die "the passphrase must have at least 12 characters"
  export DYPAI_BUNDLE_PASSPHRASE
}

# Relative paths are relative to where the user ran ./dypai (it cd's to its folder).
user_path() { case "$1" in /*) echo "$1" ;; *) echo "${OLDPWD:-$PWD}/$1" ;; esac; }

plan_get() { grep -E "^$2=" "$1/plan.env" | head -n1 | cut -d= -f2-; }

cmd_import() {
  need_docker; load_env
  local file="" args=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --slug|--domain) args+=("$1" "${2:-}"); shift 2 ;;
      --force|--schedules-on) args+=("$1"); shift ;;
      -*) die "unknown option $1" ;;
      *) file="$1"; shift ;;
    esac
  done
  [ -n "$file" ] || die "usage: ./dypai import <file.dypai> [--slug name] [--domain example.com]"
  file="$(user_path "$file")"
  [ -f "$file" ] || die "no such file: $file"
  bundle_passphrase

  local id="import-$(date +%s)-$$"
  IMPORT_DIR="$STATE/$id"
  local cdir="/selfhost/.state/$id"
  mkdir -p "$IMPORT_DIR"; chmod 700 "$IMPORT_DIR"
  trap 'rm -rf "$IMPORT_DIR"' EXIT
  bold "Unpacking $(basename "$file")…"
  tar -xzf "$file" -C "$IMPORT_DIR" --no-same-owner --no-same-permissions || die "not a valid .dypai file"
  if [ -n "$(find "$IMPORT_DIR" -type l -print -quit)" ]; then die "the bundle contains symbolic links: refused"; fi
  [ -f "$IMPORT_DIR/manifest.json" ] || die "not a DYPAI app bundle (no manifest.json)"

  admin_secret import-prepare "$cdir" ${args[@]+"${args[@]}"}
  local db incoming
  db="$(plan_get "$IMPORT_DIR" DB_NAME)"; incoming="$(plan_get "$IMPORT_DIR" INCOMING_DB)"

  bold "Restoring the database…"
  dc exec -T postgres sh -c "cat > /tmp/$id.dump" < "$IMPORT_DIR/db.dump"
  if ! dc exec -T postgres pg_restore -U postgres --no-owner --no-privileges --exit-on-error -d "$incoming" "/tmp/$id.dump"; then
    dc exec -T postgres rm -f "/tmp/$id.dump" || true
    psql_q -d postgres -c "DROP DATABASE IF EXISTS \"$incoming\" WITH (FORCE)" || true
    die "the database could not be restored (error above). Nothing was changed."
  fi
  dc exec -T postgres rm -f "/tmp/$id.dump"
  admin_secret import-post-restore "$cdir"
  # Additive only (see importPostRestore); an "already exists" here is harmless.
  local errs
  errs="$(dc exec -T postgres psql -U postgres -qAt -d "$incoming" < "$IMPORT_DIR/seed-ontop.sql" 2>&1 >/dev/null | grep -c ERROR || true)"
  [ "$errs" = "0" ] || info "schema: $errs statement(s) of the template skipped"
  psql_q -d postgres -c "SET client_min_messages = warning" -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
  psql_q -d postgres -c "ALTER DATABASE \"$incoming\" RENAME TO \"$db\""

  bold "Registering the app…"
  admin_secret import-finish "$cdir"
  dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || dc restart caddy >/dev/null
}

cmd_export() {
  need_docker; load_env
  local slug="" out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -o|--out) out="${2:-}"; shift 2 ;;
      -*) die "unknown option $1" ;;
      *) slug="$1"; shift ;;
    esac
  done
  [[ "$slug" =~ ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ ]] || die "usage: ./dypai export <app> [-o file.dypai]"
  local db; db="$(psql_q -d dypai_registry -c "SELECT db_name FROM selfhost_apps WHERE slug = '$slug'")"
  [ -n "$db" ] || die "no app named '$slug' (./dypai list)"
  out="$(user_path "${out:-$slug-$(date +%F).dypai}")"
  bundle_passphrase "Passphrase to protect the app's keys (12+ chars)"

  local id="export-$(date +%s)-$$"
  EXPORT_DIR="$STATE/$id"
  mkdir -p "$EXPORT_DIR"; chmod 700 "$EXPORT_DIR"
  trap 'rm -rf "$EXPORT_DIR"' EXIT
  bold "Exporting '$slug'…"
  dc exec -T postgres pg_dump -U postgres --format=custom --no-owner "$db" > "$EXPORT_DIR/db.dump"
  admin_secret export-box "$slug" "/selfhost/.state/$id"
  tar -czf "$out" -C "$EXPORT_DIR" .
  bold "Bundle: $out"
  info "Move it to the other server and run: ./dypai import $(basename "$out")"
  info "It contains your users' data: keep it private. The keys inside are locked with your passphrase."
}

# ./dypai import-cloud [<code>] [--slug name] [--domain example.com] [--schedules-on]
# Scheduled tasks and bots of the app arrive paused (it still runs in the
# cloud) unless --schedules-on; ./dypai schedules <app> on --all starts them.
# The move code comes from «Llévate tu app» in DYPAI cloud. Without it on the
# command line it is asked hidden (or read from stdin). It reaches the admin API
# through an environment variable, never as an argument of another process.
cmd_import_cloud() {
  need_docker; load_env
  local code="" args=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --slug|--domain) args+=("$1" "${2:-}"); shift 2 ;;
      --schedules-on) args+=("$1"); shift ;;
      -) code="$(head -n1)"; shift ;;
      -*) die "unknown option $1" ;;
      *) code="$1"; shift ;;
    esac
  done
  if [ -z "$code" ]; then
    if [ -t 0 ]; then read -r -s -p "Move code (dypai-move-…): " code; echo; else code="$(head -n1)"; fi
  fi
  [ -n "$code" ] || die "usage: ./dypai import-cloud <code>   (the code from «Llévate tu app» in DYPAI)"
  bold "Moving the app from DYPAI cloud…"
  DYPAI_MOVE_CODE="$code" dc run --rm --no-deps -T \
    -e DYPAI_MOVE_CODE -e DYPAI_URL=http://api:8080 -e DYPAI_TOKEN="$(admin_token)" \
    --entrypoint bun api /opt/dypai-mcp/dypai-mcp.ts import-cloud ${args[@]+"${args[@]}"} </dev/null
}
