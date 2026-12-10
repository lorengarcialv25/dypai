#!/bin/sh
# Engine entrypoint for self-host. Only adds something in local mode.
#
# Bun's fetch() sends every *.localhost name to 127.0.0.1 without asking DNS
# (WHATWG rule), so inside this container http://files.localhost:<port> — the
# storage URL the engine itself fetches for server-side uploads and `read` —
# would hit the engine container, not Caddy. When LOOPBACK_FORWARD_PORT is set
# we forward 127.0.0.1:<port> to Caddy. With a real domain it is unset.
if [ -n "$LOOPBACK_FORWARD_PORT" ]; then
  if [ $# -gt 0 ]; then
    bun /app/selfhost-shim/loopback-forward.ts >/dev/null 2>&1 &
  else
    bun /app/selfhost-shim/loopback-forward.ts &
  fi
  sleep 0.3
fi
# With arguments: run that script (the admin tool). Without: the engine.
if [ $# -gt 0 ]; then exec bun "$@"; fi
exec bun run src/index.ts
