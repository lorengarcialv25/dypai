# shellcheck shell=bash
# Keys of an app's services, its secrets and "Sign in with Google":
#
#   ./dypai credentials <app>                      list (names and types, never values)
#   ./dypai credentials types <app> [type]         what can be saved
#   ./dypai credentials add <app>                  asks: kind, name, then each field (keys hidden)
#   ./dypai credentials add <app> --type openai [--name openai] < key.txt   (or JSON of fields)
#   ./dypai credentials rm <app> <name>
#   ./dypai secret list <app>
#   ./dypai secret set <app> <NAME>                asks the value hidden, or reads it from stdin
#   ./dypai secret rm <app> <NAME>
#   ./dypai auth <app>                             sign-in providers and their callback URLs
#   ./dypai auth google <app> [--off]              asks Client ID + secret (also github, apple, discord, microsoft)
#
# Sourced by ./dypai. Everything goes through the admin API (same client as
# the MCP, mcp/dypai-mcp.ts). Values travel on stdin only: never in argv
# (visible in `ps` and shell history), never printed back.

keys_api() {
  # The token is inherited from the environment (-e NAME), not written in argv.
  DYPAI_TOKEN="$DYPAI_ADMIN_TOKEN" dc run --rm --no-deps -T \
    -e HOME=/tmp -e DYPAI_URL=http://api:8080 -e DYPAI_TOKEN \
    --entrypoint bun api /opt/dypai-mcp/dypai-mcp.ts "$@"
}

# Calls that read nothing: keep the terminal away from docker.
keys_api_q() { keys_api "$@" </dev/null; }

b64() { printf '%s' "$1" | base64 | tr -d '\n'; }

need_app() { [ -n "${1:-}" ] || die "$2"; }

credentials_add_interactive() {
  local app="$1" type="${2:-}" name="${3:-}"
  local types; types="$(keys_api_q credential-types "$app" --plain)" || exit 1
  if [ -z "$type" ]; then
    echo "What do you want to connect? Common ones:"
    echo "   openai      OpenAI (ChatGPT models)          stripe      Stripe (payments)"
    echo "   anthropic   Anthropic (Claude models)        resend      Resend (email)"
    echo "   gemini      Google Gemini                    http_request  any other API with a key"
    echo "                                                (OpenRouter: use http_request)"
    read -r -p "Type the kind (or 'list' to see all): " type
    if [ "$type" = "list" ]; then
      printf '%s\n' "$types" | awk -F'\t' '{printf "   %-22s %s\n", $1, $2}'
      read -r -p "Kind: " type
    fi
  fi
  printf '%s\n' "$types" | cut -f1 | grep -qx -- "$type" || die "unknown kind '$type' (./dypai credentials types $app)"
  if [ -z "$name" ]; then
    read -r -p "Name to use it by [$type]: " name
    name="${name:-$type}"
  fi
  local fields payload="#fields-b64"$'\n'
  fields="$(keys_api_q credential-types "$app" "$type" --plain)" || exit 1
  local fname req secret label placeholder options value
  # Unit separator, not tab: tabs are IFS whitespace and empty columns would collapse.
  while IFS=$'\x1f' read -r fname req secret label placeholder options; do
    [ -n "$fname" ] || continue
    local hint=""
    [ -n "$placeholder" ] && hint=" (e.g. $placeholder)"
    [ -n "$options" ] && hint=" (one of: ${options//|/, })"
    [ "$req" = "1" ] || hint="$hint [optional, Enter to skip]"
    while :; do
      if [ "$secret" = "1" ]; then
        read -r -s -p "$label$hint: " value </dev/tty; echo
      else
        read -r -p "$label$hint: " value </dev/tty
      fi
      [ -n "$value" ] || [ "$req" != "1" ] && break
      echo "  this one is required"
    done
    [ -n "$value" ] && payload+="$fname"$'\t'"$(b64 "$value")"$'\n'
  done <<<"$fields"
  printf '%s' "$payload" | keys_api credential-save "$app" --type "$type" --name "$name"
}

cmd_credentials() {
  need_docker; load_env
  local sub="${1:-}"
  case "$sub" in
    add)
      shift
      local app="${1:-}"; need_app "$app" "usage: ./dypai credentials add <app> [--type kind] [--name name]"; shift
      local type="" name=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --type) type="${2:-}"; shift 2 ;;
          --name) name="${2:-}"; shift 2 ;;
          *) die "unknown option $1 (values are asked, or read from stdin: never on the command line)" ;;
        esac
      done
      if [ -t 0 ]; then
        credentials_add_interactive "$app" "$type" "$name"
      else
        [ -n "$type" ] || die "--type is required when the value comes from stdin"
        keys_api credential-save "$app" --type "$type" --name "${name:-$type}"
      fi
      ;;
    rm|remove|delete)
      need_app "${2:-}" "usage: ./dypai credentials rm <app> <name>"
      need_app "${3:-}" "usage: ./dypai credentials rm <app> <name>"
      keys_api_q credential-rm "$2" "$3" ;;
    types)
      need_app "${2:-}" "usage: ./dypai credentials types <app> [kind]"
      keys_api_q credential-types "$2" ${3:+"$3"} ;;
    ""|-h|--help) die "usage: ./dypai credentials <app> | add <app> | rm <app> <name> | types <app>" ;;
    *) keys_api_q credentials "$sub" ;;
  esac
}

cmd_secret() {
  need_docker; load_env
  local sub="${1:-}" app="${2:-}" name="${3:-}"
  case "$sub" in
    list|ls)
      need_app "$app" "usage: ./dypai secret list <app>"
      keys_api_q secrets "$app" ;;
    set)
      need_app "$app" "usage: ./dypai secret set <app> <NAME>   (the value is asked, or read from stdin)"
      need_app "$name" "usage: ./dypai secret set <app> <NAME>"
      [ $# -le 3 ] || die "the value is never given on the command line: it is asked, or read from stdin"
      if [ -t 0 ]; then
        local value
        read -r -s -p "Value of $name (hidden): " value; echo
        [ -n "$value" ] || die "empty value"
        printf '%s' "$value" | keys_api secret-set "$app" "$name"
      else
        keys_api secret-set "$app" "$name"
      fi ;;
    rm|remove|delete)
      need_app "$app" "usage: ./dypai secret rm <app> <NAME>"
      need_app "$name" "usage: ./dypai secret rm <app> <NAME>"
      keys_api_q secret-rm "$app" "$name" ;;
    *) die "usage: ./dypai secret set|list|rm <app> [NAME]" ;;
  esac
}

cmd_auth() {
  need_docker; load_env
  local provider="${1:-}"
  case "$provider" in
    google|github|apple|discord|microsoft)
      local app="${2:-}"
      need_app "$app" "usage: ./dypai auth $provider <app> [--off]"
      if [ "${3:-}" = "--off" ]; then keys_api_q auth-set "$app" "$provider" --off; return; fi
      local cb; cb="$(keys_api_q auth-status "$app" "$provider" --plain)" || exit 1
      local id secret
      if [ -t 0 ]; then
        if [ "$provider" = "google" ]; then
          echo "Sign in with Google for the users of '$app'. In Google Cloud Console:"
          echo "  1. https://console.cloud.google.com/apis/credentials  (create a project if asked)"
          echo "  2. Create credentials > OAuth client ID > Web application"
          echo "     (first time it asks for the 'OAuth consent screen': app name + your email is enough)"
          echo "  3. In 'Authorized redirect URIs' add:"
        else
          echo "Create an OAuth app in $provider's developer console and add this callback / redirect URL:"
        fi
        echo
        echo "     $cb"
        echo
        read -r -p "Client ID: " id
        read -r -s -p "Client secret (hidden): " secret; echo
      else
        # Non-interactive: two lines on stdin, client id then client secret.
        IFS= read -r id || true
        IFS= read -r secret || true
      fi
      [ -n "$id" ] && [ -n "$secret" ] || die "both the Client ID and the Client secret are needed"
      printf '#fields-b64\nclient_id\t%s\nclient_secret\t%s\n' "$(b64 "$id")" "$(b64 "$secret")" | keys_api auth-set "$app" "$provider"
      ;;
    "") die "usage: ./dypai auth <app> | auth google <app> [--off]" ;;
    *) keys_api_q auth-status "$provider" ;;
  esac
}
