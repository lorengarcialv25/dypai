-- DYPAI self-host — app registry (database `dypai_registry`).
--
-- Stands in for the cloud control plane. The engine (pool mode) reads it with
-- CONFIG_DATABASE_URL; the columns below are EXACTLY the ones
-- engine/src/core/project-config.ts::fetchFromDb (+ fetchEnabledAiModels,
-- fetchAiModelAliases, fetchActiveCustomDomains) reads. Do not rename them: the
-- engine runs unmodified against this schema.
--
-- Secrets (jwt_secret, engine_encryption_key, api_key, engine_service_key,
-- connection_uri_encrypted) are Fernet tokens of json.dumps(value) under
-- PLATFORM_ENCRYPTION_KEY, the same format Core's encrypt_data() writes.
--
-- Idempotent: applied on every `./dypai up`.

CREATE TABLE IF NOT EXISTS plan_config (
    plan_name                    TEXT PRIMARY KEY,
    storage_limit_gb             NUMERIC,
    js_code_max_timeout_ms       INTEGER,
    js_code_max_db_calls         INTEGER,
    js_code_max_http_calls       INTEGER,
    js_code_max_storage_calls    INTEGER,
    js_code_max_dypai_calls      INTEGER,
    rate_limit_rps               INTEGER,
    max_concurrency              INTEGER,
    workflow_timeout_seconds     INTEGER,
    plan_priority                INTEGER,
    max_endpoints                INTEGER,
    capacity_weight              NUMERIC,
    email_monthly_limit          INTEGER,
    cf_max_invocations_per_month INTEGER,
    db_max_rows                  INTEGER,
    db_statement_timeout_ms      INTEGER,
    ai_managed_enabled           BOOLEAN,
    ai_monthly_included_usd      NUMERIC,
    ai_monthly_hard_limit_usd    NUMERIC,
    ai_markup_rate               NUMERIC,
    ai_rate_limit_rpm            INTEGER,
    ai_max_output_tokens         INTEGER
);

-- One generous plan for every self-hosted app. The machine is the limit, not
-- the plan. 0 = unlimited where the engine supports it (email, CF quota).
INSERT INTO plan_config (
    plan_name, storage_limit_gb,
    js_code_max_timeout_ms, js_code_max_db_calls, js_code_max_http_calls,
    js_code_max_storage_calls, js_code_max_dypai_calls,
    rate_limit_rps, max_concurrency, workflow_timeout_seconds, plan_priority,
    max_endpoints, capacity_weight, email_monthly_limit, cf_max_invocations_per_month,
    db_max_rows, db_statement_timeout_ms,
    ai_managed_enabled, ai_monthly_included_usd, ai_monthly_hard_limit_usd,
    ai_markup_rate, ai_rate_limit_rpm, ai_max_output_tokens
) VALUES (
    'selfhost', 1000,
    30000, 500, 100,
    200, 50,
    1000, 50, 300, 2,
    10000, 20, 0, 0,
    NULL, NULL,
    false, 0, 0,
    0, 60, 8192
)
ON CONFLICT (plan_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS projects (
    id                      UUID PRIMARY KEY,
    organization_id         UUID,
    name                    TEXT NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    jwt_secret              TEXT NOT NULL,
    engine_encryption_key   TEXT NOT NULL,
    api_key                 TEXT NOT NULL,
    engine_service_key      TEXT NOT NULL,
    engine_url              TEXT,
    frontend_slug           TEXT,
    subscription_plan       TEXT NOT NULL DEFAULT 'selfhost',
    billing_state           TEXT,
    billing_subscription_id TEXT,
    trial_ends_at           TIMESTAMPTZ,
    vertical_slug           TEXT,
    plan_tier               TEXT,
    end_users_limit         INTEGER,
    trial_end_users_limit   INTEGER,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS database_credentials (
    project_id_internal      UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    -- 'internal' => the engine connects as postgres:<FREE_MASTER_DB_PASS>@<FREE_MASTER_DB_HOST>
    -- and only takes the database NAME from this URI.
    provider                 TEXT NOT NULL DEFAULT 'internal',
    connection_uri_encrypted TEXT NOT NULL
);

-- Domains the app answers on (auth trustedOrigins when MANAGED_OAUTH is on).
CREATE TABLE IF NOT EXISTS project_domains (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    domain     TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'active',
    PRIMARY KEY (project_id, domain)
);

-- Managed AI is off in self-host; empty tables keep the engine from logging a
-- warning on every config load.
CREATE TABLE IF NOT EXISTS ai_model_catalog (
    model_id      TEXT PRIMARY KEY,
    provider_name TEXT,
    display_name  TEXT,
    enabled       BOOLEAN NOT NULL DEFAULT false,
    sort_order    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ai_model_aliases (
    alias    TEXT PRIMARY KEY,
    model_id TEXT NOT NULL
);

-- Self-host bookkeeping (the engine never reads this table).
CREATE TABLE IF NOT EXISTS selfhost_apps (
    slug       TEXT PRIMARY KEY CHECK (slug ~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$'),
    project_id UUID NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
    db_name    TEXT NOT NULL UNIQUE,
    domain     TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Addresses an app had in DYPAI cloud, so apps moved to this server can keep
-- linking to each other (admin/commands/import.ts).
CREATE TABLE IF NOT EXISTS selfhost_moved_hosts (
    host text PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES selfhost_apps(project_id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('web', 'api'))
);

-- Own domains of an app (mitienda.com, www.mitienda.com), on top of its
-- <app>.<base domain>. `pending` until the public DNS points at this server:
-- only `active` hosts reach the Caddyfile, so Caddy never asks for a
-- certificate of a domain that does not point here yet. redirect_to set =
-- 301 to that host (www ↔ no-www); NULL = serves the app's web.
-- Also created by the admin API at start (api/src/domains.ts).
CREATE TABLE IF NOT EXISTS selfhost_domains (
    host         TEXT PRIMARY KEY CHECK (host ~ '^[a-z0-9][a-z0-9.-]{1,252}$'),
    app          TEXT NOT NULL REFERENCES selfhost_apps(slug) ON DELETE CASCADE ON UPDATE CASCADE,
    redirect_to  TEXT,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active')),
    last_check   JSONB,
    checked_at   TIMESTAMPTZ,
    activated_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Execution history («logs»). In pool mode the engine writes and reads these
-- through METRICS_DATABASE_URL (docker-compose.yml points it at this database).
-- Without it the engine falls back to DATABASE_URL, which pool mode does not
-- have, and /api/v0/admin/executions failed with ECONNREFUSED 127.0.0.1:5432.
CREATE TABLE IF NOT EXISTS engine_executions (
    time          TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id       UUID,
    workflow_id   UUID NOT NULL,
    status        TEXT NOT NULL,
    duration_ms   INTEGER,
    project_id    UUID NOT NULL,
    endpoint_name TEXT,
    error_message TEXT,
    trigger_source TEXT DEFAULT 'api',
    request_id    TEXT,
    metadata      JSONB,
    failure_trace JSONB,
    environment   TEXT,
    app_id        UUID
);
CREATE INDEX IF NOT EXISTS engine_executions_project_time ON engine_executions (project_id, time DESC);
CREATE TABLE IF NOT EXISTS engine_logs (
    time          TIMESTAMPTZ NOT NULL DEFAULT now(),
    project_id    UUID,
    execution_id  UUID,
    request_id    UUID,
    endpoint_name TEXT,
    level         TEXT,
    cat           TEXT,
    msg           TEXT,
    meta          JSONB,
    environment   TEXT
);
CREATE INDEX IF NOT EXISTS engine_logs_project_time ON engine_logs (project_id, time DESC);

-- Bots of an app (Telegram, Twilio) the owner switched on on this server.
-- An app imported from DYPAI cloud leaves them registered with the cloud
-- until then (admin/lib/automations.ts). Also created on demand.
CREATE TABLE IF NOT EXISTS selfhost_triggers_on (
    project_id uuid NOT NULL REFERENCES selfhost_apps(project_id) ON DELETE CASCADE,
    endpoint   text NOT NULL,
    PRIMARY KEY (project_id, endpoint)
);

-- Webs of an app hosted elsewhere, allowed to call its API with the visitor's
-- session (admin/lib/web-origins.ts). Also created on demand.
CREATE TABLE IF NOT EXISTS selfhost_web_origins (
    app        TEXT NOT NULL REFERENCES selfhost_apps(slug) ON DELETE CASCADE ON UPDATE CASCADE,
    origin     TEXT NOT NULL CHECK (origin ~ '^https?://[a-z0-9.-]+(:[0-9]+)?$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (app, origin)
);
