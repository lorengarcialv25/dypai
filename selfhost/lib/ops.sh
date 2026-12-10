# shellcheck shell=bash
# DYPAI self-host — operations: email, backups, doctor. Sourced by ./dypai
# (uses its helpers: dc, admin, psql_q, env_get, env_set, load_env, die…).

RCLONE_IMAGE="${RCLONE_IMAGE:-rclone/rclone:1.68}"
BACKUP_DIR_DEFAULT="$HERE/backups"

# Settings added after the first release: filled in on every `up` so older
# installs get them without touching their secrets.
ensure_env_defaults() {
  [ -n "$(env_get PROJECT_SQL_ROLE_SECRET)" ] || env_set PROJECT_SQL_ROLE_SECRET "$(rand_hex 32)"
  # Redis password (the web build and app code must not reach Redis unauthenticated)
  # and the shared secret between the engine and the JavaScript runner.
  [ -n "$(env_get REDIS_PASSWORD)" ] || env_set REDIS_PASSWORD "$(rand_hex 24)"
  [ -n "$(env_get JS_RUNNER_SECRET)" ] || env_set JS_RUNNER_SECRET "$(rand_hex 32)"
  if [ -z "$(env_get APP_PUBLIC_URL_TEMPLATE)" ]; then
    load_env
    env_set APP_PUBLIC_URL_TEMPLATE "${PUBLIC_SCHEME:-http}://{slug}.${BASE_DOMAIN:-localhost}$(port_suffix)"
  fi
}

# ─── Email ───────────────────────────────────────────────────────────────────

# ./dypai mail setup                       interactive
# ./dypai mail setup --host H --port P --user U --pass X --from "Name <a@b>" [--secure true|false]
# ./dypai mail setup --resend <api key> --from "Name <a@your-verified-domain>"
# ./dypai mail test <to>
# ./dypai mail off
cmd_mail() {
  need_docker; load_env
  local sub="${1:-}"; shift || true
  case "$sub" in
    setup) mail_setup "$@" ;;
    test) admin mail-test "$@" ;;
    off)
      env_set MAIL_TRANSPORT ""
      bold "Email sending turned off."; restart_engine ;;
    *) die "usage: ./dypai mail setup | test <address> | off" ;;
  esac
}

mail_setup() {
  local host="" port="" user="" pass="" from="" secure="" resend="" interactive=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --host) host="$2"; shift 2 ;;
      --port) port="$2"; shift 2 ;;
      --user) user="$2"; shift 2 ;;
      --pass) pass="$2"; shift 2 ;;
      --from) from="$2"; shift 2 ;;
      --secure) secure="$2"; shift 2 ;;
      --resend) resend="$2"; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
    interactive=0
  done
  if [ "$interactive" = 1 ]; then
    echo "Your apps send email for sign-up confirmation, password reset and DYPAI Mail steps."
    echo "  1) My own email server / provider (SMTP: Gmail, Brevo, Mailgun, Postmark, SES, OVH…)"
    echo "  2) Resend (paste an API key; your sending domain must be verified in Resend)"
    local choice; read -r -p "Choose 1 or 2: " choice
    if [ "$choice" = "2" ]; then
      read -r -s -p "Resend API key (re_…): " resend; echo
    else
      read -r -p "SMTP server (e.g. smtp.gmail.com): " host
      read -r -p "Port [587]: " port
      read -r -p "Username: " user
      read -r -s -p "Password: " pass; echo
    fi
    read -r -p "Sender, e.g. 'My Shop <hello@myshop.com>': " from
  fi
  if [ -n "$resend" ]; then
    # Resend's SMTP endpoint: same account, no extra code path.
    host="smtp.resend.com"; port="465"; user="resend"; pass="$resend"; secure="true"
  fi
  [ -n "$host" ] || die "SMTP server is required"
  [ -n "$from" ] || die "sender (--from) is required"
  # Single-quoted in .env: literal for both bash (load_env) and compose.
  local v
  for v in "$host" "$user" "$pass" "$from"; do
    case "$v" in *"'"*|*\\*) die "SMTP settings cannot contain ' or a backslash";; esac
  done
  env_set MAIL_TRANSPORT smtp
  env_set SMTP_HOST "'$host'"
  env_set SMTP_PORT "${port:-587}"
  env_set SMTP_USER "'$user'"
  env_set SMTP_PASS "'$pass'"
  env_set SMTP_SECURE "$secure"
  env_set MAIL_FROM "'$from'"
  bold "Email settings saved in .env."
  restart_engine
  info "Send a test: ./dypai mail test you@example.com"
}

restart_engine() {
  load_env
  dc up -d engine >/dev/null
  wait_healthy engine
}

# ─── Backups ─────────────────────────────────────────────────────────────────
#
# One file: backups/dypai-backup-<UTC time>.tar.gz, containing
#   roles.sql            database roles (app roles included)
#   db/<name>.dump       every database (registry + one per app), pg_dump -Fc
#   files/<bucket>/…     every stored file (both buckets)            [--no-files]
#   apps.tar.gz          the apps' web files (selfhost/apps)
#   env.secret           .env: keys without which the data is unreadable [--no-secrets]
#   manifest.txt
# Redis is not saved: it only holds caches and cron timers, re-armed on start.

rclone_run() {
  # rclone on the compose network; credentials only through the environment.
  docker run --rm --user "$(id -u):$(id -g)" --network "${COMPOSE_PROJECT_NAME}_default" \
    -e RCLONE_CONFIG_BOX_TYPE=s3 -e RCLONE_CONFIG_BOX_PROVIDER=Other \
    -e RCLONE_CONFIG_BOX_ENDPOINT="$(box_s3_endpoint)" -e RCLONE_CONFIG_BOX_REGION="${S3_REGION:-auto}" \
    -e RCLONE_CONFIG_BOX_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" -e RCLONE_CONFIG_BOX_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
    -e RCLONE_CONFIG_BOX_FORCE_PATH_STYLE=true -e RCLONE_CONFIG_BOX_NO_CHECK_BUCKET=true \
    -e RCLONE_CONFIG_REMOTE_TYPE=s3 -e RCLONE_CONFIG_REMOTE_PROVIDER=Other \
    -e RCLONE_CONFIG_REMOTE_ENDPOINT="${BACKUP_S3_ENDPOINT:-}" -e RCLONE_CONFIG_REMOTE_REGION="${BACKUP_S3_REGION:-auto}" \
    -e RCLONE_CONFIG_REMOTE_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID:-}" -e RCLONE_CONFIG_REMOTE_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY:-}" \
    -e RCLONE_CONFIG_REMOTE_FORCE_PATH_STYLE=true -e RCLONE_CONFIG_REMOTE_NO_CHECK_BUCKET=true \
    "$@"
}
box_s3_endpoint() {
  if [ "${STORAGE_MODE:-bundled}" = "bundled" ]; then echo "http://garage:3900"; else echo "$S3_ENDPOINT"; fi
}
remote_path() { echo "remote:${BACKUP_S3_BUCKET}/${BACKUP_S3_PREFIX:-dypai-backups}"; }

cmd_backup() {
  need_docker; load_env
  case "${1:-}" in
    remote) shift; backup_remote_setup; return ;;
    schedule) shift; backup_schedule "$@"; return ;;
    list) backup_list; return ;;
    download) shift; backup_download "$@"; return ;;
    unschedule) backup_unschedule; return ;;
  esac
  local dest="$BACKUP_DIR_DEFAULT" upload=0 files=1 secrets=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) dest="$2"; shift 2 ;;
      --upload) upload=1; shift ;;
      --no-files) files=0; shift ;;
      --no-secrets) secrets=0; shift ;;
      *) die "usage: ./dypai backup [--to DIR] [--upload] [--no-files] [--no-secrets] | remote | schedule | list | download <name>" ;;
    esac
  done
  [ "$upload" = 0 ] || [ -n "${BACKUP_S3_BUCKET:-}" ] || die "no remote configured: ./dypai backup remote"
  mkdir -p "$dest"; dest="$(cd "$dest" && pwd)"
  local name; name="dypai-backup-$(date -u +%Y%m%d-%H%M%S)"
  local tmp="$dest/.$name.partial"
  rm -rf "$tmp"; mkdir -p "$tmp/db" "$tmp/files"
  chmod 700 "$tmp"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT

  bold "Backing up databases…"
  dc exec -T postgres pg_dumpall -U postgres --roles-only > "$tmp/roles.sql"
  local dbs db
  dbs="$(psql_q -d postgres -c "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY datname")"
  for db in $dbs; do
    dc exec -T postgres pg_dump -U postgres -Fc -d "$db" > "$tmp/db/$db.dump"
    info "$db ($(du -h "$tmp/db/$db.dump" | cut -f1))"
  done

  if [ "$files" = 1 ]; then
    bold "Backing up stored files…"
    local b
    for b in "$S3_BUCKET_PRIVATE" "$S3_BUCKET_PUBLIC"; do
      rclone_run -v "$tmp/files:/data" "$RCLONE_IMAGE" copy "box:$b" "/data/$b" --quiet
      info "$b ($(find "$tmp/files/$b" -type f 2>/dev/null | wc -l | tr -d ' ') file(s))"
    done
  fi
  [ -d "$HERE/apps" ] && tar -C "$HERE" -czf "$tmp/apps.tar.gz" apps
  if [ "$secrets" = 1 ]; then cp "$ENV_FILE" "$tmp/env.secret"; fi
  {
    echo "created=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "databases=$(echo "$dbs" | tr '\n' ' ')"
    echo "files=$files"
    echo "secrets=$secrets"
    echo "storage_mode=${STORAGE_MODE:-bundled}"
    echo "key_fingerprint=$(printf '%s' "$PLATFORM_ENCRYPTION_KEY" | sha256sum 2>/dev/null | cut -c1-16 || printf '%s' "$PLATFORM_ENCRYPTION_KEY" | shasum -a 256 | cut -c1-16)"
  } > "$tmp/manifest.txt"

  (umask 077; tar -C "$tmp" -czf "$dest/$name.tar.gz" .)
  chmod 600 "$dest/$name.tar.gz"
  bold "Backup: $dest/$name.tar.gz ($(du -h "$dest/$name.tar.gz" | cut -f1))"
  if [ "$secrets" = 1 ]; then
    info "It contains .env (the keys of every app). Store it like a password: anyone"
    info "with this file can read all your apps' data."
  else
    info "Without .env inside: keep a copy of .env apart, this backup cannot be read without it."
  fi
  # Keep the newest BACKUP_KEEP local backups (default 7).
  local keep="${BACKUP_KEEP:-7}" old
  # shellcheck disable=SC2012
  for old in $(ls -1t "$dest"/dypai-backup-*.tar.gz 2>/dev/null | tail -n +"$((keep + 1))"); do rm -f "$old"; done
  if [ "$upload" = 1 ]; then
    rclone_run -v "$dest:/backups:ro" "$RCLONE_IMAGE" copyto "/backups/$name.tar.gz" "$(remote_path)/$name.tar.gz" --quiet
    info "Uploaded to $(remote_path)/$name.tar.gz"
  fi
}

backup_remote_setup() {
  local endpoint region bucket key secret prefix
  echo "Copies are also sent to any S3-compatible storage (Cloudflare R2, Backblaze B2, Hetzner, AWS S3, Wasabi…)."
  echo "Use a bucket that is NOT the one your apps store files in."
  read -r -p "S3 endpoint URL: " endpoint
  read -r -p "Region [auto]: " region
  read -r -p "Bucket (must exist): " bucket
  read -r -p "Access key ID: " key
  read -r -s -p "Secret access key: " secret; echo
  read -r -p "Folder inside the bucket [dypai-backups]: " prefix
  env_set BACKUP_S3_ENDPOINT "$endpoint"; env_set BACKUP_S3_REGION "${region:-auto}"
  env_set BACKUP_S3_BUCKET "$bucket"; env_set BACKUP_S3_ACCESS_KEY_ID "$key"
  env_set BACKUP_S3_SECRET_ACCESS_KEY "$secret"; env_set BACKUP_S3_PREFIX "${prefix:-dypai-backups}"
  bold "Saved. Now: ./dypai backup --upload"
}

backup_list() {
  echo "Local ($BACKUP_DIR_DEFAULT):"
  # shellcheck disable=SC2012
  ls -1t "$BACKUP_DIR_DEFAULT"/dypai-backup-*.tar.gz 2>/dev/null | sed 's/^/  /' || true
  if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    echo "Remote ($(remote_path)):"
    rclone_run "$RCLONE_IMAGE" lsf "$(remote_path)" | sed 's/^/  /'
  fi
}

backup_download() {
  local name="${1:-}"; [ -n "$name" ] || die "usage: ./dypai backup download <dypai-backup-….tar.gz>"
  [ -n "${BACKUP_S3_BUCKET:-}" ] || die "no remote configured: ./dypai backup remote"
  mkdir -p "$BACKUP_DIR_DEFAULT"
  rclone_run -v "$BACKUP_DIR_DEFAULT:/backups" "$RCLONE_IMAGE" copyto "$(remote_path)/$name" "/backups/$name" --quiet
  chmod 600 "$BACKUP_DIR_DEFAULT/$name"
  bold "Downloaded: $BACKUP_DIR_DEFAULT/$name  →  ./dypai restore $BACKUP_DIR_DEFAULT/$name"
}

# Daily backup through the host's cron (no extra container running all day).
backup_schedule() {
  local at="${1:-03:30}" flags="${2:-}"
  [[ "$at" =~ ^([01][0-9]|2[0-3]):([0-5][0-9])$ ]] || die "usage: ./dypai backup schedule HH:MM [--upload] | off"
  local line="${BASH_REMATCH[2]} ${BASH_REMATCH[1]} * * * cd '$HERE' && ./dypai backup $flags >> '$HERE/backups/cron.log' 2>&1 # dypai-backup ${COMPOSE_PROJECT_NAME}"
  command -v crontab >/dev/null 2>&1 || { echo "No crontab on this machine. Add this line to your scheduler:"; echo "  $line"; return; }
  mkdir -p "$HERE/backups"
  { crontab -l 2>/dev/null | grep -v "# dypai-backup ${COMPOSE_PROJECT_NAME}$" || true; echo "$line"; } | crontab -
  bold "Daily backup at $at (UTC of this machine's clock) installed in crontab."
  info "Keeps the last ${BACKUP_KEEP:-7}; change with BACKUP_KEEP in .env. Remove: ./dypai backup unschedule"
}

backup_unschedule() {
  load_env
  { crontab -l 2>/dev/null | grep -v "# dypai-backup ${COMPOSE_PROJECT_NAME}$" || true; } | crontab -
  bold "Daily backup removed."
}

# ./dypai restore <backup.tar.gz> [--yes] [--use-backup-env]
# Replaces EVERY app, database and file on this machine with the backup.
cmd_restore() {
  need_docker
  local file="" yes=0 use_env=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes) yes=1; shift ;;
      --use-backup-env) use_env=1; shift ;;
      *) file="$1"; shift ;;
    esac
  done
  [ -f "$file" ] || die "usage: ./dypai restore <dypai-backup-….tar.gz> [--yes] [--use-backup-env]"
  local tmp; tmp="$(mktemp -d)"; chmod 700 "$tmp"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT
  tar -C "$tmp" -xzf "$file"
  [ -f "$tmp/manifest.txt" ] && [ -f "$tmp/roles.sql" ] || die "$file is not a DYPAI backup"

  # The data is encrypted with the backup's PLATFORM_ENCRYPTION_KEY: use its .env.
  if [ ! -f "$ENV_FILE" ]; then
    [ -f "$tmp/env.secret" ] || die "this backup has no .env inside: put the original .env next to ./dypai first"
    (umask 077; cp "$tmp/env.secret" "$ENV_FILE")
    info "Using the backup's .env (this machine had none)."
  elif [ -f "$tmp/env.secret" ] && [ "$(grep -E '^PLATFORM_ENCRYPTION_KEY=' "$ENV_FILE")" != "$(grep -E '^PLATFORM_ENCRYPTION_KEY=' "$tmp/env.secret")" ]; then
    [ "$use_env" = 1 ] || die "this backup belongs to another installation (different keys). Re-run with --use-backup-env to replace this machine's .env with the backup's."
    cp "$ENV_FILE" "$ENV_FILE.before-restore"; (umask 077; cp "$tmp/env.secret" "$ENV_FILE")
    info "Replaced .env with the backup's (old one: .env.before-restore)."
  fi
  load_env

  echo "Restore $(grep '^created=' "$tmp/manifest.txt" | cut -d= -f2): $(grep '^databases=' "$tmp/manifest.txt" | cut -d= -f2)"
  if [ "$yes" != 1 ]; then
    local ans; read -r -p "This REPLACES every app, database and file on this machine. Type 'restore' to confirm: " ans
    [ "$ans" = "restore" ] || die "cancelled"
  fi

  bold "Wiping current data…"
  COMPOSE_PROFILES="bundled-storage,tools" docker compose --env-file "$ENV_FILE" down --remove-orphans >/dev/null 2>&1 || true
  local v
  for v in pgdata redisdata garagemeta garagedata; do docker volume rm "${COMPOSE_PROJECT_NAME}_$v" >/dev/null 2>&1 || true; done

  bold "Starting a clean installation…"
  cmd_up >/dev/null
  # Nothing may hold the databases while they are dropped and re-created
  # (the admin API keeps pools to the registry and to each app database).
  dc stop engine api >/dev/null

  bold "Restoring databases…"
  # shellcheck disable=SC2016
  sed -E 's/^CREATE ROLE ([^;]+);$/DO $r$ BEGIN CREATE ROLE \1; EXCEPTION WHEN duplicate_object THEN NULL; END $r$;/' "$tmp/roles.sql" \
    | grep -vE '^(CREATE|ALTER) ROLE postgres( |;)' | psql_q -d postgres >/dev/null
  local dump db
  for dump in "$tmp"/db/*.dump; do
    db="$(basename "$dump" .dump)"
    psql_q -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
    dc exec -T postgres pg_restore -U postgres --create --exit-on-error -d postgres < "$dump"
    info "$db"
  done

  if [ -d "$tmp/files" ] && [ -n "$(ls -A "$tmp/files" 2>/dev/null)" ]; then
    bold "Restoring stored files…"
    local b
    for b in "$tmp"/files/*; do
      b="$(basename "$b")"
      rclone_run -v "$tmp/files:/data:ro" "$RCLONE_IMAGE" copy "/data/$b" "box:$b" --quiet
      info "$b"
    done
  fi
  if [ -f "$tmp/apps.tar.gz" ]; then rm -rf "$HERE/apps"; tar -C "$HERE" -xzf "$tmp/apps.tar.gz"; fi

  bold "Starting…"
  dc up -d engine api >/dev/null
  admin caddyfile >/dev/null
  dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || dc restart caddy >/dev/null
  admin tenant-roles >/dev/null
  wait_healthy engine
  admin sync-schedules >/dev/null 2>&1 || true
  bold "Restored."
  admin list
}

# ─── Doctor ──────────────────────────────────────────────────────────────────

cmd_doctor() {
  need_docker; load_env
  bold "Services"
  dc ps --format '  {{.Service}}: {{.Status}}'
  local ip=""
  if [ "${BASE_DOMAIN:-localhost}" != "localhost" ]; then
    ip="${PUBLIC_IP:-$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)}"
    bold "This server's public IP: ${ip:-unknown (set PUBLIC_IP in .env)}"
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      ufw status | grep -qE "^(80|443)(/tcp)? .*ALLOW" || info "WARN firewall (ufw) is on and may block 80/443: sudo ufw allow 80,443/tcp"
    fi
  fi
  local p
  for p in "${HTTP_PORT:-80}" "${HTTPS_PORT:-443}"; do
    if dc port caddy "$p" >/dev/null 2>&1; then info "ok   port $p published by caddy"; else info "FAIL port $p is not published (is caddy running?)"; fi
  done
  admin doctor ${ip:+--ip "$ip"}
}
