<p align="center">
  <img src="selfhost/panel-ui/public/dypai-logo.svg" width="72" alt="DYPAI logo">
</p>

<h1 align="center">DYPAI</h1>

<p align="center"><b>The backend of your apps, on your own server.</b><br>Database, auth, files, cron, hosting and an MCP server for your AI. One Docker Compose.</p>

<p align="center"><a href="README.es.md">Español</a> · <a href="selfhost/README.md">Full guide</a> · <a href="LICENSE">AGPL-3.0</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-apps-dark.png">
    <img src="docs/images/panel-apps.png" width="860" alt="The DYPAI panel: your apps, their domains, services and versions">
  </picture>
</p>

DYPAI runs the backend of your apps on **one server you own**: a workflow
engine for your API endpoints, one Postgres database per app, user auth,
file storage, scheduled jobs (cron), static hosting for each app's web
frontend, and an MCP server so your AI assistant (Claude, Cursor, Codex…)
can edit your apps for you. Many apps share one machine.

Everything runs with Docker Compose. No Kubernetes, no cloud account.

## Quickstart

On a machine with Docker (Linux or macOS; 4 GB of RAM minimum, 8 GB better):

```bash
git clone https://github.com/lorengarcialv25/dypai.git dypai && cd dypai/selfhost
./dypai up              # first run builds the images and writes .env with random secrets
./dypai new-app shop    # creates an app called "shop"
```

Then open <http://shop.localhost> and call its API at
`http://api.shop.localhost/api/v0/...`. `./dypai status` shows what is
running; `./dypai help` lists every command.

**Back up `selfhost/.env`**: it holds the keys that encrypt your apps'
secrets. Without it, a backup of the databases cannot be read.

For a real server with your own domain and HTTPS, backups, email, importing
an app and connecting your AI assistant, read the full guide:
[`selfhost/README.md`](selfhost/README.md) (in Spanish for now).

## Coming from DYPAI cloud?

In DYPAI, open your app → **«Llévate tu app»** (Take your app) → **«Preparar mi app»**
and paste the message you get into Claude (or the AI you use): it walks you
through renting a server, installing DYPAI and bringing your app over with its
data, users and website. To do it yourself, on a fresh Ubuntu server:

```bash
curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh
cd /opt/dypai/selfhost && ./dypai import-cloud     # asks for the move code
```

Every step (in Spanish): [Mudarte desde DYPAI cloud](selfhost/README.md#mudarte-desde-dypai-cloud-con-un-código).

## Connect your AI

The panel walks you through connecting Claude Code, Claude Desktop, Cursor
or Codex. Then you can ask: *"Show me the apps on my server"* or
*"Add a bookings table to my shop app"*.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-connect-ai-dark.png">
    <img src="docs/images/panel-connect-ai.png" width="760" alt="Connecting Claude Code to your DYPAI server">
  </picture>
</p>

## Architecture

```mermaid
flowchart LR
  user(["Browser / mobile app"]) -->|HTTPS 443| caddy
  ai(["Your AI assistant<br/>MCP client"]) -->|"admin.your-domain + token"| api
  subgraph box ["One server · docker compose"]
    caddy["Caddy<br/>TLS, static frontends,<br/>api.app / files.domain"]
    engine["Engine (Bun)<br/>workflows, auth,<br/>storage, cron, realtime"]
    api["Admin API<br/>pull/push, versions,<br/>migrations, deploy"]
    js["JS runner<br/>app JavaScript,<br/>no keys, no internet"]
    pg[("Postgres 17 + pgvector<br/>registry + 1 DB per app")]
    kv[("Valkey<br/>cache, rate limits,<br/>cron queue")]
    s3[("Garage<br/>S3-compatible storage")]
    caddy --> engine
    caddy --> s3
    caddy --> api
    engine --> pg
    engine --> kv
    engine --> s3
    engine --> js
    api --> pg
    api --> engine
  end
```

- **Caddy** is the only public door (ports 80/443): automatic HTTPS, each
  app's static web build, `api.<app>.<domain>` to the engine, signed file
  URLs to storage.
- **Engine** (`engine/`, TypeScript on Bun) serves every app from one
  process ("pool mode"): it picks the app from the host name, loads its
  configuration from the registry database and runs its endpoints
  (workflows of nodes: SQL, JavaScript, HTTP, AI with your own keys, email,
  60+ integrations).
- **JS runner** (`selfhost/jsrunner/`) runs the JavaScript code nodes of
  your apps in a separate container with no secrets and no network except
  a narrow RPC back to the engine.
- **Postgres** holds a small registry (which apps exist, their encrypted
  keys) and one database per app. Each app's SQL runs as its own
  unprivileged role, so one app cannot read another's data.
- **Admin API** (`selfhost/api/`) is what the `./dypai` CLI and the MCP
  server talk to: download an app as files, push changes, keep every
  version, apply migrations and build the web frontend.

## Repository layout

| Path | What it is |
|---|---|
| `engine/` | The runtime (Bun + Hono). `src/workflow/nodes/` has one folder per node type. |
| `selfhost/` | The self-host package: `docker-compose.yml`, the `./dypai` CLI, the admin API, the MCP client, the seed schema of a new app, and end-to-end tests. |
| `selfhost/api/vendor/backend-compiler/` | The Flow/YAML compiler the admin API uses to build apps. |
| `.github/` | CI for pull requests (public runners), issue templates. |

## What is NOT included

This repository is the self-hosted box. The hosted DYPAI service has
pieces that are not part of it, and the corresponding code paths in the
engine are switched off in `selfhost/docker-compose.yml`:

- the web dashboard and visual Studio, the control plane, billing and plans;
- managed AI credits (use your own provider keys as app credentials),
  managed Google sign-in, managed PDF rendering, managed Stripe Connect,
  the hosted email relay (use your own SMTP server or Resend key);
- the cloud's per-invocation JavaScript sandbox (Compute / Cloudflare
  Functions): here JavaScript runs in the local `jsrunner` container. The
  box is built for **your own apps**; read [SECURITY.md](SECURITY.md) for
  the threat model before hosting code you don't trust;
- server-side rendered frontends (only static `dist/` builds are served).

## Development

```bash
# Engine unit tests (no cloud needed)
cd engine && bun install && bun test

# End-to-end tests of the box (needs Docker)
selfhost/test/all.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

DYPAI is free software under the **GNU Affero General Public License v3.0**
(`AGPL-3.0-only`), see [LICENSE](LICENSE). If you run a modified version as
a network service, you must offer its source code to its users.

Third-party components and their licenses: [NOTICE](NOTICE).
