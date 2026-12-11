#!/bin/sh
# DYPAI self-host installer for a fresh Ubuntu / Debian server.
#
#   curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh -s -- --domain example.com --email me@example.com
#
# What it does, in order (nothing else):
#   1. checks it is Linux (Ubuntu/Debian) on x86_64 or arm64 and can use sudo
#   2. installs Docker Engine + the compose plugin if missing (get.docker.com)
#   3. downloads and unpacks the DYPAI package into /opt/dypai (DYPAI_DIR)
#   4. asks for your domain and an email for the HTTPS certificates
#   5. runs ./dypai up (first start builds the engine: a few minutes)
#
# Re-running it is safe: an existing install keeps its .env (secrets) and data;
# the package files are replaced by the downloaded version.
#
# Options / environment:
#   --domain D   DYPAI_DOMAIN   base domain; apps become <app>.D, api.<app>.D
#   --email E    ACME_EMAIL     email for Let's Encrypt notices
#   --dir P      DYPAI_DIR      install folder (default /opt/dypai)
#   --url U      DYPAI_PACKAGE_URL   package tarball (default: latest release)
#   --sha256 H   DYPAI_PACKAGE_SHA256  expected SHA-256 of the tarball (from the
#                                    release page); the install stops if it differs
#   --yes                       no questions (needs --domain and --email)
#   --dry-run                   print what would be done, change nothing
set -eu

# The package of the latest GitHub release: the tarball contains selfhost/
# and engine/ at its top level.
DEFAULT_URL="https://github.com/lorengarcialv25/dypai/releases/latest/download/dypai-selfhost.tar.gz"

DOMAIN="${DYPAI_DOMAIN:-}"
EMAIL="${ACME_EMAIL:-}"
DIR="${DYPAI_DIR:-/opt/dypai}"
URL="${DYPAI_PACKAGE_URL:-$DEFAULT_URL}"
SHA256="${DYPAI_PACKAGE_SHA256:-}"
YES=0
DRY=0

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
run() {
  if [ "$DRY" = 1 ]; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --dir) DIR="${2:-}"; shift 2 ;;
    --url) URL="${2:-}"; shift 2 ;;
    --sha256) SHA256="${2:-}"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,25p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

# ─── 1. Machine ───────────────────────────────────────────────────────────────
[ "$(uname -s)" = "Linux" ] || [ "$DRY" = 1 ] || die "this installer is for Linux servers (Ubuntu/Debian). On a laptop, unpack the package and run ./dypai up."
case "$(uname -m)" in
  x86_64|amd64|aarch64|arm64) ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}${ID_LIKE:-}" in
    *debian*|*ubuntu*) ;;
    *) say "Warning: tested on Ubuntu/Debian, this is ${PRETTY_NAME:-unknown}. Continuing." ;;
  esac
fi

case "$URL" in https://*) ;; *) [ "$DRY" = 1 ] || die "the package URL must be https: $URL" ;; esac

# Private temp folder for everything downloaded (never a fixed /tmp path).
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

SUDO=""
if [ "$(id -u)" != 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "run as root or install sudo"
  SUDO="sudo"
fi

# Questions read from the terminal even when the script comes from a pipe.
ask() {
  # ask VAR "Question" [default]
  _var="$1"; _q="$2"; _def="${3:-}"
  if [ "$YES" = 1 ]; then eval "$_var=\$_def"; return; fi
  [ -r /dev/tty ] || die "no terminal to ask '$_q': pass it as an option (--help)"
  printf '%s%s: ' "$_q" "${_def:+ [$_def]}" > /dev/tty
  IFS= read -r _ans < /dev/tty || true
  eval "$_var=\${_ans:-\$_def}"
}

# ─── 2. Docker ────────────────────────────────────────────────────────────────
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  say "Docker is installed ($(docker --version 2>/dev/null | cut -d, -f1))"
else
  say "Installing Docker (official script from get.docker.com)…"
  command -v curl >/dev/null 2>&1 || run $SUDO sh -c 'apt-get update -qq && apt-get install -y -qq curl ca-certificates'
  if [ "$DRY" = 1 ]; then
    printf '  [dry-run] curl -fsSL https://get.docker.com | %s sh\n' "$SUDO"
  else
    curl -fsSL --proto '=https' --tlsv1.2 https://get.docker.com -o "$TMP/get-docker.sh"
    $SUDO sh "$TMP/get-docker.sh"
  fi
  run $SUDO systemctl enable --now docker
fi
DOCKER_SUDO=""
if [ "$DRY" = 0 ] && ! docker info >/dev/null 2>&1; then DOCKER_SUDO="$SUDO"; fi

# ─── 3. Package ───────────────────────────────────────────────────────────────
say "Downloading DYPAI into $DIR"
run $SUDO mkdir -p "$DIR"
if [ "$DRY" = 1 ]; then
  printf '  [dry-run] curl -fsSL %s | tar -xz -C %s\n' "$URL" "$DIR"
else
  curl -fsSL --proto '=https' --tlsv1.2 "$URL" -o "$TMP/pkg.tar.gz" || die "could not download $URL"
  if [ -n "$SHA256" ]; then
    got="$(sha256sum "$TMP/pkg.tar.gz" | cut -d' ' -f1)"
    [ "$got" = "$SHA256" ] || die "the package checksum does not match (expected $SHA256, got $got)"
    say "Package checksum verified"
  else
    say "Warning: no --sha256 given, the package is not verified beyond HTTPS"
  fi
  mkdir "$TMP/pkg"
  tar -xzf "$TMP/pkg.tar.gz" -C "$TMP/pkg"
  [ -x "$TMP/pkg/selfhost/dypai" ] || die "the package does not contain selfhost/dypai"
  # Keep what belongs to this server: secrets, state, apps, backups.
  for keep in .env .state apps backups; do
    if [ -e "$DIR/selfhost/$keep" ]; then rm -rf "${TMP:?}/pkg/selfhost/$keep"; fi
  done
  $SUDO cp -a "$TMP/pkg/." "$DIR/"
  [ "$(id -u)" = 0 ] || $SUDO chown -R "$(id -u):$(id -g)" "$DIR"
fi

# ─── 4. Domain + email ────────────────────────────────────────────────────────
if [ -f "$DIR/selfhost/.env" ]; then
  say "Existing installation found: keeping its settings (.env)."
else
  [ -n "$DOMAIN" ] || ask DOMAIN "Your domain (apps will be <app>.yourdomain.com)"
  [ -n "$DOMAIN" ] || die "a domain is required (use 'localhost' only for a test machine)"
  case "$DOMAIN" in
    *[!a-zA-Z0-9.-]*|.*|*.) die "invalid domain: $DOMAIN" ;;
  esac
  if [ "$DOMAIN" != "localhost" ]; then
    [ -n "$EMAIL" ] || ask EMAIL "Email for the HTTPS certificates (expiry notices only)"
    case "$EMAIL" in *@*.*) ;; *) die "invalid email: $EMAIL" ;; esac
    IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || echo '<this server IP>')"
    say "Before your first app, point these DNS records to $IP:"
    echo "    A   *.$DOMAIN        → $IP   (the apps' web addresses)"
    echo "    A   *.<app>.$DOMAIN  → $IP   (each app's api. address; some DNS providers"
    echo "                                    already cover it with the first record)"
    echo "  and open ports 80 and 443 in your provider's firewall. ./dypai doctor checks it all."
  fi
fi

# ─── 5. Start ─────────────────────────────────────────────────────────────────
say "Starting DYPAI (first start builds the engine: a few minutes)…"
if [ "$DRY" = 1 ]; then
  printf '  [dry-run] cd %s/selfhost && DYPAI_DOMAIN=%s ./dypai up\n' "$DIR" "$DOMAIN"
else
  cd "$DIR/selfhost"
  if [ ! -f .env ]; then
    $DOCKER_SUDO env DYPAI_DOMAIN="$DOMAIN" ACME_EMAIL="$EMAIL" ./dypai up
  else
    $DOCKER_SUDO ./dypai up
  fi
  if [ -n "$DOCKER_SUDO" ]; then
    # This user could not use Docker yet: let it from the next login on.
    $SUDO chown -R "$(id -u):$(id -g)" "$DIR"
    $SUDO usermod -aG docker "$(id -un)" 2>/dev/null || true
    say "Log out and back in to run ./dypai without sudo."
  fi
fi

say "Done."
cat <<EOF

  Tu panel:        https://admin.$DOMAIN   (usuario admin; la contraseña te salió
                   justo arriba, en «Tu panel». ¿Perdida? ./dypai panel password)
  Folder:          $DIR/selfhost
  Create an app:   in the panel («Crear app») or ./dypai new-app myshop
  Check domains:   ./dypai doctor
  Email:           ./dypai mail setup
  Backups:         ./dypai backup schedule 03:30

EOF
