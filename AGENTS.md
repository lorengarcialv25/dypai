# AGENTS.md — guide for AI contributors

Read this before changing anything. It applies to every AI coding assistant
(Claude Code, Codex, Cursor…) and to humans too.

## What this repo is

A self-hosted backend for apps: one Docker Compose stack (`selfhost/`) that
runs the DYPAI engine (`engine/`) for many apps on one machine, with
Postgres (one database per app), Valkey, Garage (S3), Caddy, a JS runner and an admin API.

## Layout

| Path | What lives there |
|---|---|
| `engine/src/index.ts` | HTTP entry point (Hono on Bun); mounts the routers |
| `engine/src/routers/` | HTTP routes: endpoints, auth, webhooks, admin, internal |
| `engine/src/workflow/` | Workflow orchestrator, graph scheduler, SQL helpers |
| `engine/src/workflow/nodes/<name>/` | One folder per node type; registered lazily in `registry.ts` |
| `engine/src/core/` | Config (`config.ts`), DB pools, auth, storage, mail, security, project resolution |
| `engine/src/**/__tests__/` | Unit tests (`bun test`) |
| `selfhost/docker-compose.yml` | The stack. Cloud-only features are switched off here |
| `selfhost/dypai` | The CLI (bash); app logic in `selfhost/admin/cli.ts` |
| `selfhost/api/` | Admin API: pull/push/versions/migrate/deploy; vendored compiler in `api/vendor/` |
| `selfhost/jsrunner/` | Secret-less container that runs apps' JavaScript code nodes (engine side: `engine/src/workflow/nodes/javascript-code/js-runner.ts`) |
| `selfhost/mcp/dypai-mcp.ts` | Single-file MCP client/CLI for AI assistants |
| `selfhost/registry/schema.sql` | Registry database (which apps exist, their keys) |
| `selfhost/seed/project-db.sql` | Schema of a new app database (generated; do not hand-edit) |
| `selfhost/test/` | End-to-end tests (Docker) |

## How to run the tests

```bash
cd engine && bun install && bun test                       # all unit tests in one process
cd engine && bun run test:isolated                         # one process per test file (what CI runs)
cd engine && bun test src/workflow/nodes/__tests__/http-request.test.ts   # a single file
selfhost/test/all.sh                                       # smoke, hardening, import, edit, security (Docker, ~4 GB RAM)
SMOKE_PORT=28080 selfhost/test/smoke.sh                    # only the smoke test, on another port
```

Unit tests never call the network or paid APIs: `engine/src/test-preload.ts`
fakes DNS and tests mock `fetch`. Keep it that way.

## Rules

- **No secrets, ever.** No real keys, tokens, passwords, `.env` files,
  database dumps or customer data in commits, tests or fixtures. Use
  obvious placeholders (`sk-test-xxx`, `example.com`, `00000000-…`).
- **Parameterized SQL only.** Never build SQL with string interpolation of
  user input. Identifiers go through the existing quoting helpers.
- **Every PR comes with tests.** New node → test in
  `engine/src/workflow/nodes/__tests__/<name>.test.ts` (use `mockContext()`
  from `helpers.ts`, mock `fetch` with `spyOn(globalThis, "fetch")`).
  Behaviour of the box → extend a test in `selfhost/test/`.
- **Keep it simple.** Small, focused changes. No new services in the
  compose file without a strong reason. Don't refactor what you weren't
  asked to touch.
- **Security-sensitive areas** (JavaScript sandbox, expression evaluator,
  SQL execution, auth, tenant isolation, `PLATFORM_ENCRYPTION_KEY`): assume
  apps on one box trust each other, but never weaken per-app SQL roles,
  token checks or the internal-route lockdown in Caddy.
- Cloud-only code paths in the engine (managed AI, Compute, CF Functions
  dispatch, PDF renderer, usage tracking, vertical apps) are off by
  configuration. Note: `routers/internal-cf-rpc.ts` IS used by the box (the
  JS runner calls back through it).
  Don't remove them in drive-by changes; don't make the box depend on them.
- Commits need a DCO sign-off (`git commit -s`), see CONTRIBUTING.md.
