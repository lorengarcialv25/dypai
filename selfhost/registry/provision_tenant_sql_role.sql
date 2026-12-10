-- VENDORED for DYPAI self-host from dypai-mcp
--   ops/tenant-sql-roles/provision_tenant_sql_role.sql (commit 2028be9,
--   generated from app/backend/mcp/db/tenant_sql_role.py)
-- Keep it byte-identical below this header so a box provisions exactly what
-- the cloud provisions. selfhost/admin/lib/tenant-role.ts runs it with the two
-- psql variables substituted (it has no psql), inside one transaction.
--
-- Per-project unprivileged SQL role (HM-1021). GENERATED from
-- app/backend/mcp/db/tenant_sql_role.py (render_psql_script) — do not edit.
--
-- Run as a superuser, connected to ONE project database:
--
--   psql "<admin url>/<project database>" \
--        -v tenant_role=tenant_<project database> \
--        -v tenant_verifier='<SCRAM-SHA-256 verifier>' \
--        -f provision_tenant_sql_role.sql
--
-- The verifier comes from `python scripts/provision_tenant_sql_roles.py
-- --print-verifier <project database>` (it derives the password from
-- MCP_TENANT_SQL_SECRET; the password itself is never typed or logged).
-- For the whole fleet use that script with --apply instead of this file.
--
-- Idempotent. Changes nothing when the database holds objects that defeat
-- the role (step 0 raises).

\set ON_ERROR_STOP on
BEGIN;
-- No tenant-owned schema on a superuser session's path (see PRIVILEGED_SEARCH_PATH).
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '3s';

-- 0. Quarantine scan: must return no rows.
DO $dypai_scan$
DECLARE found text;
BEGIN
    SELECT string_agg(kind || ':' || name, ', ') INTO found FROM (
SELECT 'function' AS kind, p.oid::regprocedure::text AS name, l.lanname AS detail
  FROM pg_proc p
  JOIN pg_language l ON l.oid = p.prolang
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
   AND (l.lanname IN ('c', 'internal') OR (l.lanispl AND NOT l.lanpltrusted))
   AND NOT EXISTS (
       SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
UNION ALL
SELECT 'extension', e.extname, e.extversion
  FROM pg_extension e
 WHERE e.extname = ANY(ARRAY['dblink', 'postgres_fdw', 'file_fdw', 'adminpack', 'plpython3u', 'plpython2u', 'plpythonu', 'plperlu', 'pltclu']::text[])
UNION ALL
SELECT 'language', l.lanname, ''
  FROM pg_language l
 WHERE l.lanispl AND NOT l.lanpltrusted
UNION ALL
SELECT 'event_trigger', t.evtname, t.evtevent
  FROM pg_event_trigger t
 WHERE t.evtname <> ALL(ARRAY['_realtime_default_policy_on_create_table', '_dypai_realtime_default_policy_trigger']::text[])
UNION ALL
SELECT 'platform_routine', p.oid::regprocedure::text, 'owner=' || o.rolname
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles o ON o.oid = p.proowner
  JOIN pg_language l ON l.oid = p.prolang
 WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
   AND ((n.nspname = 'public' AND p.proname = 'user_search') OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) pa             WHERE pa.privilege_type = 'EXECUTE' AND pa.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('cnpg_pooler_pgbouncer'))) OR (p.prosecdef AND o.rolsuper     AND p.prosrc ~* '\m(pg_shadow|pg_authid|pg_user_mappings?)\M'))
   AND NOT (n.nspname = 'public' AND p.proname = 'user_search' AND p.pronargs = 1 AND p.proargtypes[0] = 'pg_catalog.text'::pg_catalog.regtype AND p.prosecdef AND o.rolsuper AND l.lanname = 'sql' AND p.proconfig IS NULL AND pg_catalog.rtrim(pg_catalog.regexp_replace(pg_catalog.lower(p.prosrc), '\s+', '', 'g'), ';')     IN ('selectusename,passwdfrompg_catalog.pg_shadowwhereusename=$1',         'selectusename,passwdfrompg_shadowwhereusename=$1') AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) ka                  WHERE ka.privilege_type = 'EXECUTE'                    AND (ka.grantee = 0 OR ka.grantee IN                         (SELECT oid FROM pg_catalog.pg_roles WHERE rolname ~ '^tenant_'))))
    ) findings;
    IF found IS NOT NULL THEN
        RAISE EXCEPTION 'database quarantined, not provisioned: %', found;
    END IF;
END
$dypai_scan$;

SELECT set_config('dypai.tenant_role', :'tenant_role', true);
SELECT set_config('dypai.tenant_password_verifier', :'tenant_verifier', true);
SELECT set_config('dypai.tenant_reown_all', 'false', true);

-- 1. The effect ledger the tools write next to each statement.
CREATE TABLE IF NOT EXISTS system.mcp_effects (
    effect_key  TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('applied', 'fenced', 'untracked')),
    tool        TEXT NOT NULL,
    scope       TEXT,
    fingerprint TEXT,
    result      JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mcp_effects_created_at ON system.mcp_effects(created_at);
ALTER TABLE system.mcp_effects ADD COLUMN IF NOT EXISTS scope TEXT;
CREATE INDEX IF NOT EXISTS idx_mcp_effects_scope ON system.mcp_effects(scope) WHERE scope IS NOT NULL;

-- 2. Role, database ACL, grants, ownership, default privileges.
DO $dypai_tenant$
DECLARE
    r         text    := current_setting('dypai.tenant_role');
    verifier  text    := current_setting('dypai.tenant_password_verifier');
    reown_all boolean := coalesce(nullif(current_setting('dypai.tenant_reown_all', true), ''), 'false')::boolean;
    db        text    := current_database();
    rec       record;
    cols      text;
    s         text;
BEGIN
    IF r !~ '^tenant_[a-z][a-z0-9_]{0,55}$' THEN
        RAISE EXCEPTION 'dypai tenant role: invalid role name %', r;
    END IF;
    IF verifier !~ '^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$' THEN
        RAISE EXCEPTION 'dypai tenant role: password must be a SCRAM-SHA-256 verifier';
    END IF;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        RAISE EXCEPTION 'dypai tenant role: provisioning must run as a superuser';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('dypai:tenant_role:' || r, 0));

    -- 1. The role: a plain login, no administrative attribute, member of nothing.
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('CREATE ROLE %I', r);
    END IF;
    EXECUTE format(
        'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS '
        'INHERIT CONNECTION LIMIT -1 PASSWORD %L', r, verifier);
    EXECUTE format('ALTER ROLE %I RESET ALL', r);
    EXECUTE format('ALTER ROLE %I IN DATABASE %I RESET ALL', r, db);
    FOR rec IN
        SELECT g.rolname
          FROM pg_auth_members m
          JOIN pg_roles g ON g.oid = m.roleid
          JOIN pg_roles u ON u.oid = m.member
         WHERE u.rolname = r
    LOOP
        EXECUTE format('REVOKE %I FROM %I', rec.rolname, r);
    END LOOP;

    -- 2. Only this tenant's role (and the platform's own logins) may connect
    --    here. Roles that could connect before keep that right explicitly;
    --    other tenants' roles lose it with PUBLIC.
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', db);
    FOR rec IN
        SELECT rolname FROM pg_roles
         WHERE rolcanlogin AND NOT rolsuper
           AND rolname !~ '^tenant_' AND rolname !~ '^pg_'
    LOOP
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', db, rec.rolname);
    END LOOP;
    FOR rec IN
        SELECT a.grantee::regrole::text AS rolname
          FROM pg_database d, aclexplode(d.datacl) a
         WHERE d.datname = db AND a.privilege_type = 'CONNECT'
           AND a.grantee <> 0
           AND a.grantee::regrole::text ~ '^tenant_'
           AND a.grantee::regrole::text <> r
    LOOP
        EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM %I', db, rec.rolname);
    END LOOP;
    EXECUTE format('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO %I', db, r);

    -- 3. Platform schemas: read-only. FKs to auth tables need REFERENCES.
    FOREACH s IN ARRAY ARRAY['auth', 'system', 'storage'] LOOP
        IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s) THEN
            EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, r);
            EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, r);
            EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, r);
            EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I', s, r);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN
        EXECUTE format('GRANT REFERENCES ON ALL TABLES IN SCHEMA auth TO %I', r);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'system') THEN
        EXECUTE format('GRANT USAGE ON ALL SEQUENCES IN SCHEMA system TO %I', r);
    END IF;

    -- The encrypted credential blob is never readable; its metadata is (the
    -- platform's own push/pull builds its name<->id maps from it).
    IF to_regclass('system.credentials') IS NOT NULL THEN
        EXECUTE format('REVOKE SELECT ON system.credentials FROM %I', r);
        SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
          FROM pg_attribute
         WHERE attrelid = 'system.credentials'::regclass
           AND attnum > 0 AND NOT attisdropped AND attname <> 'data_encrypted';
        IF cols IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON system.credentials TO %I', cols, r);
        END IF;
    END IF;

    -- Bookkeeping the platform writes in the SAME transaction as the tenant's
    -- statement (atomicity), so it has to be writable by the tenant role:
    --   applied_migrations       append-only (no UPDATE/DELETE: history stays)
    --   mcp_effects              idempotency ledger of the project's own calls
    --   realtime_policies        written by the platform event trigger on CREATE TABLE
    --   semantic_embedding_jobs  queued by the platform trigger on indexed tables
    -- All four hold the project's own state; none is readable by other projects.
    IF to_regclass('system.applied_migrations') IS NOT NULL THEN
        EXECUTE format('GRANT INSERT ON system.applied_migrations TO %I', r);
    END IF;
    IF to_regclass('system.mcp_effects') IS NOT NULL THEN
        EXECUTE format('GRANT INSERT, UPDATE, DELETE ON system.mcp_effects TO %I', r);
    END IF;
    IF to_regclass('system.realtime_policies') IS NOT NULL THEN
        EXECUTE format('GRANT INSERT ON system.realtime_policies TO %I', r);
    END IF;
    IF to_regclass('system.semantic_embedding_jobs') IS NOT NULL THEN
        EXECUTE format('GRANT INSERT, UPDATE ON system.semantic_embedding_jobs TO %I', r);
    END IF;

    -- 4. The tenant's own schemas: `public` plus anything it created.
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA public TO %I', r);
    FOR rec IN
        SELECT n.nspname
          FROM pg_namespace n
          JOIN pg_roles o ON o.oid = n.nspowner
         WHERE n.nspname !~ '^pg_'
           AND n.nspname NOT IN ('information_schema', 'public', 'auth', 'system', 'storage')
           AND o.rolname <> r
           AND (reown_all OR o.rolsuper OR o.rolbypassrls)
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(n.nspacl) xa WHERE xa.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('cnpg_pooler_pgbouncer')))
           AND NOT EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
    LOOP
        BEGIN
            EXECUTE format('ALTER SCHEMA %I OWNER TO %I', rec.nspname, r);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'dypai tenant role: schema % not reassigned: %', rec.nspname, SQLERRM;
        END;
    END LOOP;

    -- 5. Ownership. Objects created before this role existed belong to the
    --    superuser: the tenant could not ALTER/DROP them, and a SECURITY
    --    DEFINER function among them would run as superuser. Hand them over.
    --    Extension members stay with the extension; platform objects (the
    --    pooler's public.user_search, anything a platform service role holds
    --    a privilege on) stay with the platform: see PLATFORM_ROUTINE_SQL.
    FOR rec IN
        SELECT c.oid::regclass::text AS obj, c.relkind AS kind
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_roles o ON o.oid = c.relowner
         WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S')
           AND n.nspname !~ '^pg_'
           AND n.nspname NOT IN ('information_schema', 'auth', 'system', 'storage')
           AND o.rolname <> r
           AND (reown_all OR o.rolsuper OR o.rolbypassrls)
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) xa WHERE xa.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('cnpg_pooler_pgbouncer')))
           AND NOT EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
           -- a sequence owned by a column follows its table
           AND NOT (c.relkind = 'S' AND EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                  AND d.deptype IN ('a', 'i')))
         ORDER BY (c.relkind = 'S'), c.oid
    LOOP
        BEGIN
            IF rec.kind = 'S' THEN
                EXECUTE format('ALTER SEQUENCE %s OWNER TO %I', rec.obj, r);
            ELSE
                EXECUTE format('ALTER TABLE %s OWNER TO %I', rec.obj, r);
            END IF;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'dypai tenant role: % not reassigned: %', rec.obj, SQLERRM;
        END;
    END LOOP;

    FOR rec IN
        SELECT p.oid::regprocedure::text AS obj
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_roles o ON o.oid = p.proowner
          JOIN pg_language l ON l.oid = p.prolang
         WHERE n.nspname !~ '^pg_'
           AND n.nspname NOT IN ('information_schema', 'auth', 'system', 'storage')
           AND o.rolname <> r
           AND (o.rolsuper OR o.rolbypassrls)
           AND l.lanname NOT IN ('c', 'internal')
           -- platform routines (public.user_search, the pooler's auth function) stay put
           AND NOT ((n.nspname = 'public' AND p.proname = 'user_search') OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) pa             WHERE pa.privilege_type = 'EXECUTE' AND pa.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('cnpg_pooler_pgbouncer'))) OR (p.prosecdef AND o.rolsuper     AND p.prosrc ~* '\m(pg_shadow|pg_authid|pg_user_mappings?)\M'))
           AND NOT EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    LOOP
        BEGIN
            EXECUTE format('ALTER ROUTINE %s OWNER TO %I', rec.obj, r);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'dypai tenant role: routine % not reassigned: %', rec.obj, SQLERRM;
        END;
    END LOOP;

    FOR rec IN
        SELECT t.oid::regtype::text AS obj
          FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          JOIN pg_roles o ON o.oid = t.typowner
          LEFT JOIN pg_class c ON c.oid = t.typrelid
         WHERE n.nspname !~ '^pg_'
           AND n.nspname NOT IN ('information_schema', 'auth', 'system', 'storage')
           AND o.rolname <> r
           AND (o.rolsuper OR o.rolbypassrls)
           AND (t.typtype IN ('e', 'd', 'r', 'm') OR (t.typtype = 'c' AND c.relkind = 'c'))
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(t.typacl) xa WHERE xa.grantee IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('cnpg_pooler_pgbouncer')))
           AND NOT EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype IN ('e', 'i'))
    LOOP
        BEGIN
            EXECUTE format('ALTER TYPE %s OWNER TO %I', rec.obj, r);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'dypai tenant role: type % not reassigned: %', rec.obj, SQLERRM;
        END;
    END LOOP;

    -- 6. What the tenant creates from now on stays usable by the runtime role
    --    (service_role) and by the Studio SQL editor role, as before.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL PRIVILEGES ON TABLES TO service_role', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL PRIVILEGES ON SEQUENCES TO service_role', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL PRIVILEGES ON FUNCTIONS TO service_role', r);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_sql') THEN
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO studio_sql', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO studio_sql', r);
    END IF;
END
$dypai_tenant$;

-- 3. Post-check: the pooler's auth function is still the platform's. On
--    failure the transaction is never committed. (The Python path also runs
--    the pooler's auth_query as the pooler role; see verify_platform_routines.)
DO $dypai_check$
DECLARE f oid;
BEGIN
    SELECT p.oid INTO f
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'user_search'
       AND p.pronargs = 1 AND p.proargtypes[0] = 'pg_catalog.text'::pg_catalog.regtype;
    IF f IS NULL THEN
        RETURN;
    END IF;
    IF NOT (SELECT o.rolsuper FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE p.oid = f) THEN
        RAISE EXCEPTION 'public.user_search(text) is not owned by a superuser: not committed';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cnpg_pooler_pgbouncer')
       AND NOT pg_catalog.has_function_privilege('cnpg_pooler_pgbouncer', f, 'EXECUTE') THEN
        RAISE EXCEPTION 'cnpg_pooler_pgbouncer cannot execute public.user_search(text): not committed';
    END IF;
END
$dypai_check$;

COMMIT;
