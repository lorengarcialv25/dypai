# `.dypai` app bundle — format v1

One file per app. Written by `selfhost/export/export.ts` (from DYPAI cloud) or
`./dypai export <app>` (from a self-host box); read by `./dypai import` and
`./dypai import-cloud` / the MCP tool `import_from_cloud`.

## Move codes (DYPAI cloud → box)

«Llévate tu app» in the dashboard runs the exporter as a Kubernetes Job that
uploads the bundle to a private R2 key (`DYPAI_BUNDLE_UPLOAD_URL`, presigned
PUT) and gives the person a code `dypai-move-<token>.<passphrase>`
(base64url parts). The box sends the token in `Authorization: Bearer` to
`GET <DYPAI_CLOUD_URL>/app-moves/download`, follows the 302 to a presigned URL
(without the header) and opens `keys.json` with the passphrase. Core keeps
only sha256(token); the passphrase is never stored by Core.
Library: `selfhost/admin/commands/bundle.ts`.

The file is a **gzip-compressed tar** (`tar -czf … -C dir .`):

```
manifest.json          what is inside + warnings (plain JSON, no secrets)
db.dump                pg_dump --format=custom --no-owner of the app database
keys.json              the app's keys, sealed with a passphrase (below)
storage-index.jsonl    one line per stored file: {"bucket","path","size","content_type"[,"file"]}
storage/<bucket>/<path>   the file bytes (bucket = storage.buckets.name); when "file" is set, the
                       bytes are at storage/<bucket>/<file> instead: object storage allows a key
                       that is both a file and a folder (a.pdf and a.pdf/1.pdf), a disk does not
frontend/dist/…        the static frontend (absent if there is none)
```

## Identity

The **project id is kept** on import. Storage keys are
`{project_id}/{bucket}/{path}` in every DYPAI storage, so the rows in
`storage.objects` stay valid, and schedules/webhooks keep their ids.

## manifest.json

| Field | Meaning |
|---|---|
| `format`, `format_version` | `"dypai-app-bundle"`, `1`. A reader refuses other versions. |
| `created_at`, `source.kind` | `cloud` or `selfhost`; `source.engine` = the cloud's `engine_versions` row when known |
| `project` | `id`, `name`, `slug` (default app name on import), `subscription_plan`, `created_at` |
| `domains` | `frontend_subdomain`, `custom` (active custom domains), `engine_url`, `files_url` (only from a box: where its public files are served) |
| `db` | `sha256` + `size_bytes` of `db.dump` (checked before restoring), `server_version`, `extensions`, `extra_roles` (non-standard roles that hold grants/policies in the dump), `applied_migrations` |
| `keys` | `{"file":"keys.json","sealed_with":"scrypt+aes-256-gcm"}` |
| `storage` | per bucket: `name`, `public`, `objects`, `bytes`; totals |
| `frontend` | `present`, `source` (`r2-release:<key>`, `r2-legacy-tree`, `selfhost-dist`), `files`, `bytes`, `provider_kind`, `ssr` |
| `features` | lists of endpoints per cloud-only feature: `uses_npm`, `uses_compute`, `uses_managed_ai`, `uses_dypai_mail`, `uses_managed_pdf`, `uses_managed_oauth`, `uses_managed_auth_email` (bool), `provider_triggers`, `webhooks`, `ssr_frontend` (bool) |
| `counts` | `auth_users`, `auth_sessions_active`, `endpoints`, `endpoints_active`, `schedules_active`, `credentials`, `webhooks_active`, `public_tables`, `compute_artifacts`, `storage_objects` |
| `warnings` | `[{code, message}]` — printed by `./dypai import` at the end |

Warning codes: `npm_imports`, `compute`, `managed_ai`, `dypai_mail`,
`managed_pdf`, `managed_oauth`, `auth_email`, `webhooks`, `provider_triggers`,
`extensions` (import refuses unless `--force`), `db_roles`, `ssr_frontend`,
`no_frontend`, `no_index_html`, `storage_missing`, `storage_skipped`,
`external_db`, `db_uri`, `inactive`, `deleted`.

## keys.json (sealed)

```json
{
  "format": "dypai-sealed", "v": 1,
  "kdf":    { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<base64 16 B>" },
  "cipher": { "name": "aes-256-gcm", "iv": "<base64 12 B>", "tag": "<base64 16 B>" },
  "aad":    "dypai-bundle-keys:v1:<project_id>",
  "ciphertext": "<base64>"
}
```

`key = scrypt(NFC(passphrase), salt, 32 bytes, N, r, p)`; plaintext = JSON
`{"jwt_secret","engine_encryption_key","api_key","engine_service_key"}`. The
AAD binds the keys to the project id (keys.json cannot be moved to another
bundle). Passphrase: 12+ characters (`DYPAI_BUNDLE_PASSPHRASE` or a prompt).

Why not age: it would add a binary (or a dependency) to both ends. scrypt +
AES-GCM is in `node:crypto` and Python's `cryptography`, so the bundle can be
opened with standard tools if this code is lost.

What the keys are for:

- `jwt_secret` — better-auth's secret. It signs session cookies/tokens and
  encrypts the JWKS private key stored in the dump. **Keeping it is what keeps
  users signed in** (old session tokens and JWTs stay valid).
- `engine_encryption_key` — Fernet key of `system.credentials` (API keys of
  integrations). Without it every stored credential is lost.
- `api_key`, `engine_service_key` — the app's public key and service key;
  kept so frontends and integrations do not need new keys.

On import they are re-encrypted with the box's `PLATFORM_ENCRYPTION_KEY` (same
Fernet format Core uses) into `dypai_registry.projects`.

## db.dump

`pg_dump --format=custom --no-owner` (privileges stay in the file, for
other readers). On import:

1. restored into an empty `<db>__incoming` (from `template0`) with
   `pg_restore --no-owner --no-privileges --exit-on-error`: no cloud grant
   reaches the box. Roles in `db.extra_roles` that the box lacks are created
   NOLOGIN just for the restore (row-level-security policies name them);
2. `DROP OWNED BY` each extra role (their grants, policies and default
   privileges), then the temporary roles are dropped;
3. what the box's app template has and the dump lacks is added (missing
   schemas, functions, event triggers, whole tables with their indexes,
   constraints, triggers, grants and seed rows; missing columns of existing
   tables). Nothing that exists is replaced;
4. swapped in: `DROP DATABASE <db> WITH (FORCE)`, `ALTER DATABASE
   <db>__incoming RENAME TO <db>`. A failed restore leaves the previous
   version untouched;
5. the app's tables are handed to its tenant SQL role
   (`admin/lib/tenant-role.ts` → `ensureTenantRole`, when present on the box).

## Frontend

Cloud: the live immutable release (`frontend_deployments.live_release_id` →
`frontend_releases.prefix` in bucket `dypai-frontends`); if there is none,
the legacy tree `{slug}/` (without `releases/` and `.dypai-live.json`).
SSR frontends (Vercel / CF Pages providers) are not exported: warning
`ssr_frontend`.
