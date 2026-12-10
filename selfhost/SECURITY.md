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
`jsrunner` (the apps' JavaScript), the admin API (`admin.<domain>`), Postgres
(one database per app plus the registry), Redis and Garage (S3 storage).

## Threat model: what it protects against

| Attacker | Protection |
|---|---|
| Anyone on the internet | Only Caddy is published. The engine's platform routes (`/internal/*`, `/_hooks/*`, `/metrics`) answer 404 from outside, whatever the case or encoding. Admin API: a 256-bit token, compared in constant time. HTTPS + HSTS on real domains. |
| A user of app A (valid JWT or session) | Tokens are signed with app A's own secret and rejected by every other app (HTTP and realtime). Caddy fixes the `Host` the engine sees, so headers cannot switch app. Only app A's own web can make credentialed (cookie) cross-origin calls to `api.<A>`. |
| A malicious or buggy app (its SQL, its JavaScript, its flows, its web build) | App SQL runs **logged in** as `tenant_<db>` (no admin attribute, CONNECT only to its database, read-only on `auth`/`storage`/`system`); `execute_sql` uses the same login, so `RESET ROLE`/`SET ROLE` lead nowhere. JavaScript code nodes run in `jsrunner`: no platform secrets, no network except the engine's helper bridge, one process per run as a per-app uid. `push` (flow compiler) and `deploy` (bun install + build) run the app's code as a per-app unprivileged uid with no secrets; links in the build output are refused. Storage keys are always under the app's own prefix. Redis requires a password. |
| Someone with a backup or a `.dypai` bundle | Backups are written `600`. In a bundle, the app's keys are encrypted with the export passphrase (12+ characters). |

## What it does NOT protect against

- **The admin token and `.env` are the keys to everything.** Whoever has the
  token controls every app (code, data, deploys). Rotate it with
  `./dypai token --rotate`. Use `admin.<domain>` over HTTPS only.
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
install and fails if any of them works (part of `selfhost/test/all.sh`).
