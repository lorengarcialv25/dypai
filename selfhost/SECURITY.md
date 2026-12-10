# Security policy — DYPAI self-host

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private vulnerability
reporting on this repository ("Security" tab → "Report a vulnerability"), or
write to `security@<domain to be decided>`. Include the version (commit), what
an attacker needs (internet access, an app user account, an app you wrote, the
admin token…), and the steps or a proof of concept.

We answer within 5 working days, agree a fix date with you, and credit you in
the release notes unless you prefer otherwise. Please give us 90 days before
publishing details.

## What the box is

One machine (a VPS) runs several apps for **one owner**. `./dypai up` starts:
Caddy (the only published ports, 80/443), the DYPAI engine (every app's API),
`jsrunner` (the apps' JavaScript), the admin API and the owner's web panel
(`admin.<domain>`), Postgres
(one database per app plus the registry), Redis and Garage (S3 storage).

## Threat model: what it protects against

| Attacker | Protection |
|---|---|
| Anyone on the internet | Only Caddy is published. The engine's platform routes (`/internal/*`, `/_hooks/*`, `/metrics`) answer 404 from outside, whatever the case or encoding. Admin API: a 256-bit token, compared in constant time, or a panel session. HTTPS + HSTS on real domains. |
| Anyone on the internet, against the panel | One user, password generated on the first `up` (~95 bits) or set with `./dypai panel password` (10+ characters), stored as an argon2id hash. Unknown user and wrong password cost the same. After 5 failures from one IP that IP is locked for 60 s, doubling on each further failure (max 1 h); at most 30 failures a minute across all IPs. The IP is the one Caddy saw (it overwrites `X-Forwarded-For`). The session is a random 256-bit cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, 12 h, `__Host-` prefix on https), stored only as its SHA-256; a new password closes every session. Every write with a session needs the session's CSRF token in a header, and is refused when the browser says it is cross-site (`Origin`, `Sec-Fetch-Site`); login only takes JSON from the same origin. Every answer carries a strict CSP (`default-src 'none'`, scripts and styles only from the panel itself, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer` and COOP. Without a session the only things served are the login page (no data) and the MCP client file. The token is only shown to a session; credentials and secrets are never returned, with or without one. |
| A user of app A (valid JWT or session) | Tokens are signed with app A's own secret and rejected by every other app (HTTP and realtime). Caddy fixes the `Host` the engine sees, so headers cannot switch app. Only app A's own web (its `<A>.<domain>` and its own **live** domains) can make credentialed (cookie) cross-origin calls to `api.<A>`. |
| Anyone pointing a domain at the box | Own domains are registered by the owner only (token or panel session). Caddy serves and certifies only hosts in the Caddyfile: an own domain enters it only after the public DNS (`PUBLIC_DNS`, never Docker's resolver) shows it pointing at this server's IP and no other address. A pending or unknown domain gets no site, no certificate request and no CORS or auth trust; a domain already taken by another app or under the box's own domain is refused. We did **not** use Caddy's `on_demand_tls` (a certificate for any name that reaches the box, gated by an `ask` URL): the explicit list keeps failed challenges (rate limits) and certificate requests for names nobody registered off the box, and the Caddyfile stays the single truth. A domain that later stops pointing here is not dropped by itself: `./dypai doctor` reports it. |
| A malicious or buggy app (its SQL, its JavaScript, its flows, its web build) | App SQL runs **logged in** as `tenant_<db>` (no admin attribute, CONNECT only to its database, read-only on `auth`/`storage`/`system`); `execute_sql` uses the same login, so `RESET ROLE`/`SET ROLE` lead nowhere. JavaScript code nodes run in `jsrunner`: no platform secrets, no network except the engine's helper bridge, one process per run as a per-app uid. `push` (flow compiler) and `deploy` (bun install + build) run the app's code as a per-app unprivileged uid with no secrets; links in the build output are refused. Storage keys are always under the app's own prefix. Redis requires a password. |
| Someone with a backup or a `.dypai` bundle | Backups are written `600`. In a bundle, the app's keys are encrypted with the export passphrase (12+ characters). |

## What it does NOT protect against

- **The admin token, the panel password and `.env` are the keys to
  everything.** Whoever has the token, or the panel password, controls every
  app (code, data, deploys) and can read the token. Rotate the token with
  «Cambiar la clave» in the panel or `./dypai token --rotate` (the live copy is
  in `dypai_registry`, `.env` keeps a copy); change the password with
  `./dypai panel password`. Use `admin.<domain>` over HTTPS only: with
  `BASE_DOMAIN=localhost` the panel runs over plain http, for local tests.
- **The panel has no second factor** and one shared user. The lock per IP
  slows guessing; it does not stop someone with many IPs from trying slowly.
  Use the generated password, or a long one.
- **Importing a `.dypai` bundle is trusting it.** Its database dump is restored
  by `pg_restore` as the Postgres superuser; a crafted dump can run SQL as
  superuser. Only import bundles you produced or trust.
- **Backups are not encrypted.** A backup contains every database, every file
  and, unless `--no-secrets`, the `.env`. Remote copies (`--upload`) are only as
  safe as that bucket. The rest of a `.dypai` bundle (data, files) is plaintext.
- **node:vm is not a sandbox.** App JavaScript *can* escape the VM inside
  `jsrunner`; the protection is what that process does not have (secrets, root,
  network). Two runs of the same app share a uid; runs of different apps can
  share one by hash collision (1 in 20 000 per pair).
- **Web builds have internet access** (they download npm packages) and can
  reach the internal services on the compose network (all of which need a
  password or token) and the host's own network.
- **The machine's owner, the host OS, Docker and their admins** are trusted.
  Anyone in the `docker` group is root on the host.
- Denial of service by an app (CPU, memory, disk, Postgres connections) is
  limited by container limits only, not per app.

## Supply chain

Images are pulled by tag (`pgvector/pgvector:pg17`, `redis:7-alpine`,
`caddy:2-alpine`, `dxflrs/garage:v2.6.0`, `oven/bun:1`, `rclone/rclone:1.68`).
`install.sh` downloads over HTTPS only and verifies the package with
`--sha256` when given; Docker itself comes from `get.docker.com`.

## Checking it yourself

`selfhost/test/security.sh` runs the attacks above against a throwaway
install and fails if any of them works, and `selfhost/test/panel.sh` does the
same for the panel (login, lockout, session expiry, CSRF, headers, token
only behind a session, rotation); both are part of `selfhost/test/all.sh`.
