-- DYPAI self-host — seed for a NEW app database. GENERATED, do not edit.
-- Source: FastAPI_DYPAI c0ff7b0c41bc3f3480c6d8baadac1e7582c8ecdf initializer.py::initialize_internal_db
--         + dypai-engine adcb0f82968488be345ba84dd6d3a320e69dffa9 engine/sql/project-migrations/*.sql
-- Regenerate with selfhost/seed/generate.sh

-- Cluster-wide roles (pg_dump does not carry them).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOINHERIT LOGIN; END IF;
END $$;
GRANT anon, authenticated, service_role TO authenticator;

--
-- PostgreSQL database dump
--


-- Dumped from database version 17.11 (Debian 17.11-1.pgdg12+2)
-- Dumped by pg_dump version 17.11 (Debian 17.11-1.pgdg12+2)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: auth; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA auth;


--
-- Name: storage; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA storage;


--
-- Name: system; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA system;


--
-- Name: citext; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;


--
-- Name: EXTENSION citext; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';


--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;


--
-- Name: EXTENSION "uuid-ossp"; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)';


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: update_quota_usage(); Type: FUNCTION; Schema: storage; Owner: -
--

CREATE FUNCTION storage.update_quota_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    UPDATE storage.quota SET used_bytes = used_bytes + NEW.size WHERE id = 1;
                    RETURN NEW;
                ELSIF TG_OP = 'DELETE' THEN
                    UPDATE storage.quota SET used_bytes = GREATEST(0, used_bytes - OLD.size) WHERE id = 1;
                    RETURN OLD;
                ELSIF TG_OP = 'UPDATE' AND NEW.size IS DISTINCT FROM OLD.size THEN
                    UPDATE storage.quota SET used_bytes = GREATEST(0, used_bytes + NEW.size - OLD.size) WHERE id = 1;
                    RETURN NEW;
                END IF;
                RETURN COALESCE(NEW, OLD);
            END;
            $$;


--
-- Name: _compute_artifact_identity_immutable(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._compute_artifact_identity_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF (
        NEW.artifact_hash,
        NEW.source_hash,
        NEW.bundle_hash,
        NEW.runtime,
        NEW.bundle_format,
        NEW.compiler_version,
        NEW.storage_provider,
        NEW.storage_bucket,
        NEW.object_key,
        NEW.source_bytes,
        NEW.bundle_bytes,
        NEW.manifest
    ) IS DISTINCT FROM (
        OLD.artifact_hash,
        OLD.source_hash,
        OLD.bundle_hash,
        OLD.runtime,
        OLD.bundle_format,
        OLD.compiler_version,
        OLD.storage_provider,
        OLD.storage_bucket,
        OLD.object_key,
        OLD.source_bytes,
        OLD.bundle_bytes,
        OLD.manifest
    ) THEN
        RAISE EXCEPTION 'compute artifact identity is immutable: %', OLD.artifact_hash
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$;


--
-- Name: _create_default_realtime_policy(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._create_default_realtime_policy() RETURNS event_trigger
    LANGUAGE plpgsql
    AS $$
                DECLARE
                    obj record;
                BEGIN
                    FOR obj IN
                        SELECT * FROM pg_event_trigger_ddl_commands()
                        WHERE command_tag = 'CREATE TABLE'
                          AND schema_name = 'public'
                    LOOP
                        INSERT INTO system.realtime_policies
                            (target_type, target_name, required_role, auth_required)
                        VALUES
                            ('table', split_part(obj.object_identity, '.', 2), 'admin', true)
                        ON CONFLICT (target_type, target_name) DO NOTHING;
                    END LOOP;
                END;
                $$;


--
-- Name: _notify_channel_messages(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._notify_channel_messages() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE
                payload jsonb;
                payload_text text;
            BEGIN
                payload = jsonb_build_object(
                    'table', 'channel_messages',
                    'schema', 'system',
                    'event', TG_OP,
                    'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE row_to_json(NEW) END,
                    'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE row_to_json(OLD) END
                );
                payload_text = payload::text;

                IF octet_length(payload_text) > 7500 THEN
                    payload = jsonb_build_object(
                        'table', 'channel_messages',
                        'schema', 'system',
                        'event', TG_OP,
                        'truncated', true
                    );
                    payload_text = payload::text;
                END IF;

                PERFORM pg_notify('dypai_realtime', payload_text);
                RETURN COALESCE(NEW, OLD);
            END;
            $$;


--
-- Name: _notify_config_drafts_changed(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._notify_config_drafts_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE
                rec record;
            BEGIN
                rec = COALESCE(NEW, OLD);
                PERFORM pg_notify(
                    'draft_endpoints_changed',
                    jsonb_build_object(
                        'op', TG_OP,
                        'resource_type', rec.resource_type,
                        'resource_name', rec.resource_name,
                        'resource_id', rec.resource_id,
                        'pending_deletion', rec.pending_deletion
                    )::text
                );
                RETURN rec;
            END;
            $$;


--
-- Name: _notify_realtime_policies_changed(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._notify_realtime_policies_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE
                rec record;
            BEGIN
                rec = COALESCE(NEW, OLD);
                PERFORM pg_notify(
                    'realtime_policies_changed',
                    jsonb_build_object(
                        'op', TG_OP,
                        'target_type', rec.target_type,
                        'target_name', rec.target_name
                    )::text
                );
                RETURN rec;
            END;
            $$;


--
-- Name: _validate_draft_compute_artifacts(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._validate_draft_compute_artifacts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.resource_type = 'endpoint' AND NEW.pending_deletion = FALSE THEN
        IF system.compute_artifact_refs(NEW.payload->'workflow_code')
           IS DISTINCT FROM system.compute_artifact_hot_refs(NEW.payload->'workflow_code') THEN
            RAISE EXCEPTION 'draft Compute metadata/hot-path references differ'
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        PERFORM system.validate_compute_artifact_refs_bound(
            system.compute_artifact_refs(NEW.payload->'workflow_code'),
            NEW.resource_name
        );
    END IF;
    RETURN NEW;
END;
$$;


--
-- Name: _validate_endpoint_compute_artifacts(); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system._validate_endpoint_compute_artifacts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF system.compute_artifact_refs(NEW.workflow_code)
       IS DISTINCT FROM system.compute_artifact_hot_refs(NEW.workflow_code) THEN
        RAISE EXCEPTION 'workflow Compute metadata/hot-path references differ'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    PERFORM system.validate_compute_artifact_refs_bound(
        system.compute_artifact_refs(NEW.workflow_code),
        NEW.name
    );
    RETURN NEW;
END;
$$;


--
-- Name: compute_artifact_hot_refs(jsonb); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system.compute_artifact_hot_refs(workflow_code jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(jsonb_object_agg(node->>'id', node->'parameters'->'compute_artifact'), '{}'::jsonb)
    FROM jsonb_array_elements(
        CASE
            WHEN jsonb_typeof(workflow_code->'nodes') = 'array' THEN workflow_code->'nodes'
            ELSE '[]'::jsonb
        END
    ) AS node
    WHERE node->>'node_type' = 'javascript_code'
      AND node->'parameters'->'compute_artifact' IS NOT NULL;
$$;


--
-- Name: compute_artifact_refs(jsonb); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system.compute_artifact_refs(workflow_code jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(workflow_code #> '{metadata,compute_artifacts}', '{}'::jsonb);
$$;


--
-- Name: validate_compute_artifact_refs_bound(jsonb, text); Type: FUNCTION; Schema: system; Owner: -
--

CREATE FUNCTION system.validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql STABLE
    AS $_$
DECLARE
    node_id TEXT;
    ref JSONB;
    requested_hash TEXT;
    artifact_status TEXT;
    artifact_manifest JSONB;
    normalized_ref JSONB;
    expected_ref JSONB;
BEGIN
    refs := COALESCE(refs, '{}'::jsonb);
    IF jsonb_typeof(refs) <> 'object' THEN
        RAISE EXCEPTION 'workflow compute_artifacts must be a JSON object'
            USING ERRCODE = 'check_violation';
    END IF;

    FOR node_id, ref IN SELECT key, value FROM jsonb_each(refs)
    LOOP
        IF node_id = '' OR jsonb_typeof(ref) <> 'object' THEN
            RAISE EXCEPTION 'invalid compute artifact reference for node %', node_id
                USING ERRCODE = 'check_violation';
        END IF;
        requested_hash := ref->>'artifactHash';
        IF requested_hash IS NULL OR requested_hash !~ '^[a-f0-9]{64}$' THEN
            RAISE EXCEPTION 'invalid compute artifact hash for node %', node_id
                USING ERRCODE = 'check_violation';
        END IF;

        SELECT status, manifest INTO artifact_status, artifact_manifest
        FROM system.compute_artifacts
        WHERE artifact_hash = requested_hash;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'compute artifact not registered for node %: %', node_id, requested_hash
                USING ERRCODE = 'foreign_key_violation';
        END IF;
        IF artifact_status <> 'ready' THEN
            RAISE EXCEPTION 'compute artifact is not ready for node %: % (%)', node_id, requested_hash, artifact_status
                USING ERRCODE = 'object_not_in_prerequisite_state';
        END IF;
        IF artifact_manifest->>'nodeId' IS DISTINCT FROM node_id THEN
            RAISE EXCEPTION 'compute artifact node mismatch for %: %', node_id, requested_hash
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        IF endpoint_name IS NOT NULL
           AND artifact_manifest->>'endpointId' IS DISTINCT FROM endpoint_name THEN
            RAISE EXCEPTION 'compute artifact endpoint mismatch for %: %', node_id, requested_hash
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        normalized_ref := ref || jsonb_build_object(
            'httpAllowedHosts', COALESCE(ref->'httpAllowedHosts', '[]'::jsonb)
        );
        expected_ref := jsonb_build_object(
            'artifactHash', artifact_manifest->'artifactHash',
            'sourceHash', artifact_manifest->'sourceHash',
            'runtime', artifact_manifest->'runtime',
            'capabilities', artifact_manifest->'capabilities',
            'httpAllowedHosts', COALESCE(artifact_manifest->'httpAllowedHosts', '[]'::jsonb),
            'limits', artifact_manifest->'limits'
        );
        IF normalized_ref IS DISTINCT FROM expected_ref THEN
            RAISE EXCEPTION 'compute artifact policy mismatch for node %: %', node_id, requested_hash
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
    END LOOP;
END;
$_$;


--
-- Name: FUNCTION validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text); Type: COMMENT; Schema: system; Owner: -
--

COMMENT ON FUNCTION system.validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text) IS 'Fails closed unless every workflow compute artifact reference exists and is ready.';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: account; Type: TABLE; Schema: auth; Owner: -
--

CREATE TABLE auth.account (
    id text NOT NULL,
    "userId" text NOT NULL,
    "accountId" text NOT NULL,
    "providerId" text NOT NULL,
    "accessToken" text,
    "refreshToken" text,
    "accessTokenExpiresAt" timestamp with time zone,
    "refreshTokenExpiresAt" timestamp with time zone,
    scope text,
    "idToken" text,
    password text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: session; Type: TABLE; Schema: auth; Owner: -
--

CREATE TABLE auth.session (
    id text NOT NULL,
    "userId" text NOT NULL,
    token text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "ipAddress" text,
    "userAgent" text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user; Type: TABLE; Schema: auth; Owner: -
--

CREATE TABLE auth."user" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    "emailVerified" boolean DEFAULT false NOT NULL,
    image text,
    metadata text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
    role text,
    banned boolean DEFAULT false NOT NULL,
    "banReason" text,
    "banExpires" timestamp with time zone,
    "twoFactorEnabled" boolean DEFAULT false NOT NULL
);


--
-- Name: verification; Type: TABLE; Schema: auth; Owner: -
--

CREATE TABLE auth.verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: buckets; Type: TABLE; Schema: storage; Owner: -
--

CREATE TABLE storage.buckets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    public boolean DEFAULT false NOT NULL,
    provider text DEFAULT 'r2'::text NOT NULL,
    provider_bucket text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: objects; Type: TABLE; Schema: storage; Owner: -
--

CREATE TABLE storage.objects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    bucket_id uuid NOT NULL,
    name text NOT NULL,
    owner text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    size bigint NOT NULL,
    mime_type text,
    etag text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: quota; Type: TABLE; Schema: storage; Owner: -
--

CREATE TABLE storage.quota (
    id integer DEFAULT 1 NOT NULL,
    used_bytes bigint DEFAULT 0 NOT NULL,
    limit_bytes bigint DEFAULT 0 NOT NULL,
    CONSTRAINT quota_id_check CHECK ((id = 1))
);


--
-- Name: ai_chats; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.ai_chats (
    id text NOT NULL,
    user_id text,
    endpoint_id text,
    title text DEFAULT 'New Chat'::text NOT NULL,
    visibility text DEFAULT 'private'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: ai_messages; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.ai_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    chat_id text NOT NULL,
    role text NOT NULL,
    parts jsonb DEFAULT '[]'::jsonb NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: api_keys; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    key_hash text NOT NULL,
    key_prefix text NOT NULL,
    scopes jsonb DEFAULT '["run:workflow:all"]'::jsonb,
    is_active boolean DEFAULT true,
    expires_at timestamp with time zone,
    last_used_at timestamp with time zone,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: applied_migrations; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.applied_migrations (
    name text NOT NULL,
    checksum text NOT NULL,
    statements integer DEFAULT 0 NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_by text DEFAULT CURRENT_USER NOT NULL
);


--
-- Name: auth_config; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.auth_config (
    id text DEFAULT 'default'::text NOT NULL,
    allow_public_signup boolean DEFAULT true NOT NULL,
    default_signup_role text DEFAULT 'viewer'::text NOT NULL,
    require_email_verification boolean DEFAULT false NOT NULL,
    send_verification_on_signup boolean DEFAULT false NOT NULL,
    email_provider text DEFAULT 'resend'::text NOT NULL,
    resend_credential_id uuid,
    smtp_credential_id uuid,
    smtp_host text DEFAULT 'smtp.resend.com'::text NOT NULL,
    smtp_port integer DEFAULT 587 NOT NULL,
    smtp_user text DEFAULT ''::text NOT NULL,
    sender_name text DEFAULT 'DYPAI'::text NOT NULL,
    sender_email text DEFAULT 'noreply@dypai.ai'::text NOT NULL,
    subject_verification text DEFAULT 'Verify your email'::text NOT NULL,
    subject_password_reset text DEFAULT 'Reset your password'::text NOT NULL,
    subject_email_change text DEFAULT 'Confirm email change'::text NOT NULL,
    subject_magic_link text DEFAULT 'Your login link'::text NOT NULL,
    subject_invite text DEFAULT 'Set up your account'::text NOT NULL,
    auth_redirect_url text DEFAULT ''::text NOT NULL,
    password_min_length integer DEFAULT 8 NOT NULL,
    session_duration_seconds integer DEFAULT 604800 NOT NULL,
    template_verification text,
    template_password_reset text,
    template_email_change text,
    template_magic_link text,
    template_invite text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT auth_config_email_provider_check CHECK ((email_provider = ANY (ARRAY['resend'::text, 'smtp'::text]))),
    CONSTRAINT auth_config_password_min_length_check CHECK ((password_min_length >= 6)),
    CONSTRAINT auth_config_session_duration_check CHECK ((session_duration_seconds >= 300)),
    CONSTRAINT auth_config_singleton CHECK ((id = 'default'::text))
);


--
-- Name: auth_providers; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.auth_providers (
    provider text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    credential_id uuid,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: auth_provisioning_requests; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.auth_provisioning_requests (
    request_key text NOT NULL,
    request_hash text NOT NULL,
    user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: channel_members; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.channel_members (
    channel_id text NOT NULL,
    user_id text NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    last_read_at timestamp with time zone,
    joined_at timestamp with time zone DEFAULT now()
);


--
-- Name: channel_messages; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.channel_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    channel_id text NOT NULL,
    user_id text NOT NULL,
    content text NOT NULL,
    metadata jsonb,
    edited_at timestamp with time zone,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: channels; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.channels (
    id text NOT NULL,
    name text NOT NULL,
    type text DEFAULT 'group'::text NOT NULL,
    created_by text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: compute_artifacts; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.compute_artifacts (
    artifact_hash text NOT NULL,
    source_hash text NOT NULL,
    bundle_hash text NOT NULL,
    runtime text NOT NULL,
    bundle_format text NOT NULL,
    compiler_version text NOT NULL,
    storage_provider text DEFAULT 'r2'::text NOT NULL,
    storage_bucket text,
    object_key text NOT NULL,
    source_bytes bigint NOT NULL,
    bundle_bytes bigint NOT NULL,
    manifest jsonb NOT NULL,
    status text DEFAULT 'uploading'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    ready_at timestamp with time zone,
    last_verified_at timestamp with time zone,
    CONSTRAINT compute_artifacts_artifact_hash_check CHECK ((artifact_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT compute_artifacts_bundle_format_check CHECK ((bundle_format = ANY (ARRAY['source-v1'::text, 'eszip-v2'::text]))),
    CONSTRAINT compute_artifacts_bundle_hash_check CHECK ((bundle_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT compute_artifacts_manifest_check CHECK (((jsonb_typeof(manifest) = 'object'::text) AND ((manifest ->> 'artifactHash'::text) = artifact_hash) AND ((manifest ->> 'sourceHash'::text) = source_hash) AND ((manifest ->> 'runtime'::text) = runtime))),
    CONSTRAINT compute_artifacts_ready_check CHECK (((status <> 'ready'::text) OR ((ready_at IS NOT NULL) AND (last_verified_at IS NOT NULL)))),
    CONSTRAINT compute_artifacts_runtime_check CHECK ((runtime = 'deno-v1'::text)),
    CONSTRAINT compute_artifacts_size_check CHECK (((source_bytes > 0) AND (bundle_bytes > 0))),
    CONSTRAINT compute_artifacts_source_hash_check CHECK ((source_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT compute_artifacts_status_check CHECK ((status = ANY (ARRAY['uploading'::text, 'ready'::text, 'quarantined'::text, 'deleting'::text, 'deleted'::text]))),
    CONSTRAINT compute_artifacts_storage_provider_check CHECK ((storage_provider = ANY (ARRAY['r2'::text, 'local-lab'::text])))
);


--
-- Name: TABLE compute_artifacts; Type: COMMENT; Schema: system; Owner: -
--

COMMENT ON TABLE system.compute_artifacts IS 'Immutable metadata for DYPAI Compute bundles. Bundle bytes live in private object storage; secrets never belong here.';


--
-- Name: config_drafts; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.config_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    resource_type text NOT NULL,
    resource_id uuid,
    resource_name text NOT NULL,
    payload jsonb,
    pending_deletion boolean DEFAULT false NOT NULL,
    base_version_id uuid,
    expected_revision bigint,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT config_drafts_deletion_requires_id CHECK ((NOT (pending_deletion AND (resource_id IS NULL)))),
    CONSTRAINT config_drafts_payload_required_if_not_deletion CHECK ((pending_deletion OR (payload IS NOT NULL))),
    CONSTRAINT config_drafts_resource_type_check CHECK ((resource_type = ANY (ARRAY['endpoint'::text, 'endpoint_group'::text, 'role'::text, 'realtime_policy'::text])))
);


--
-- Name: credentials; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    data_encrypted text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    created_by text
);


--
-- Name: endpoint_versions; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.endpoint_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    endpoint_id uuid NOT NULL,
    version_number integer NOT NULL,
    workflow_code jsonb NOT NULL,
    workflow jsonb,
    workflow_source jsonb,
    workflow_registry_versions jsonb DEFAULT '{}'::jsonb NOT NULL,
    change_description text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT endpoint_versions_workflow_version_check CHECK (((workflow IS NULL) OR ((workflow ->> 'version'::text) = 'workflow-ir.v1'::text)))
);


--
-- Name: endpoints; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.endpoints (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    script text,
    workflow_code jsonb,
    workflow jsonb,
    workflow_source jsonb,
    workflow_registry_versions jsonb DEFAULT '{}'::jsonb NOT NULL,
    input jsonb,
    output jsonb,
    response_cardinality text,
    method text DEFAULT 'GET'::text,
    allowed_roles text[],
    execution_config jsonb DEFAULT '{"triggers": {"http_api": {"enabled": true, "auth_mode": "jwt"}}}'::jsonb,
    is_active boolean DEFAULT true NOT NULL,
    is_tool boolean DEFAULT false NOT NULL,
    tool_description text,
    group_id uuid,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    revision bigint DEFAULT 1 NOT NULL,
    embedding public.vector(768),
    CONSTRAINT endpoints_response_cardinality_check CHECK (((response_cardinality IS NULL) OR (response_cardinality = ANY (ARRAY['single'::text, 'many'::text, 'zero_or_one'::text])))),
    CONSTRAINT endpoints_workflow_version_check CHECK (((workflow IS NULL) OR ((workflow ->> 'version'::text) = 'workflow-ir.v1'::text)))
);


--
-- Name: endpoints_group; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.endpoints_group (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    description text,
    color text,
    icon text,
    "position" smallint DEFAULT 0,
    updated_at timestamp with time zone DEFAULT now(),
    created_by text
);


--
-- Name: mcp_effects; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.mcp_effects (
    effect_key text NOT NULL,
    status text NOT NULL,
    tool text NOT NULL,
    scope text,
    fingerprint text,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mcp_effects_status_check CHECK ((status = ANY (ARRAY['applied'::text, 'fenced'::text, 'untracked'::text])))
);


--
-- Name: pdf_documents; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.pdf_documents (
    project_id text NOT NULL,
    doc_key text NOT NULL,
    fingerprint text NOT NULL,
    bucket text NOT NULL,
    path text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    pages integer NOT NULL,
    renderer_version text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: realtime_policies; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.realtime_policies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    target_type text NOT NULL,
    target_name text NOT NULL,
    subscribe_filter text,
    events text[],
    required_role text,
    auth_required boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT realtime_policies_target_type_check CHECK ((target_type = ANY (ARRAY['table'::text, 'channel'::text])))
);


--
-- Name: roles; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.roles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    permissions jsonb,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: schedule_runs; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.schedule_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    schedule_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    scheduled_for timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    status text DEFAULT 'queued'::text NOT NULL,
    error text,
    job_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reason_code text,
    error_detail jsonb,
    CONSTRAINT schedule_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'success'::text, 'failed'::text, 'skipped'::text])))
);


--
-- Name: schedules; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.schedules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    cron_expression text NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    scheduler_job_key text,
    version integer DEFAULT 1 NOT NULL,
    last_run_at timestamp with time zone,
    last_status text,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sync_status text DEFAULT 'pending'::text NOT NULL,
    last_sync_error text,
    last_synced_at timestamp with time zone,
    sync_attempts integer DEFAULT 0 NOT NULL
);


--
-- Name: signup_links; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.signup_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    role text,
    max_uses integer,
    used_count integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone,
    redirect_to text,
    user_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone
);


--
-- Name: tool_execution_history; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.tool_execution_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tool_name text NOT NULL,
    tool_category text,
    operation_type text,
    entity_type text,
    entity_id uuid,
    entity_name text,
    input_arguments jsonb,
    output_result jsonb,
    snapshot_before jsonb,
    snapshot_after jsonb,
    executed_by text,
    executed_at timestamp with time zone DEFAULT now(),
    execution_time_ms integer,
    success boolean DEFAULT true,
    error_message text,
    error_type text,
    session_id text
);


--
-- Name: webhook_runs; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.webhook_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    webhook_id uuid NOT NULL,
    endpoint_id uuid,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    status text DEFAULT 'queued'::text NOT NULL,
    request_id uuid,
    error text,
    trigger_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    response_payload jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reason_code text,
    error_detail jsonb,
    dedup_key text,
    event_key text,
    attempt_number integer DEFAULT 1 NOT NULL,
    CONSTRAINT webhook_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'pending'::text, 'running'::text, 'success'::text, 'failed'::text, 'rejected'::text])))
);


--
-- Name: webhooks; Type: TABLE; Schema: system; Owner: -
--

CREATE TABLE system.webhooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    provider text DEFAULT 'custom'::text,
    secret text,
    endpoint_id uuid,
    is_active boolean DEFAULT true,
    last_called_at timestamp with time zone,
    last_status text,
    total_calls integer DEFAULT 0,
    created_by text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Data for Name: account; Type: TABLE DATA; Schema: auth; Owner: -
--

COPY auth.account (id, "userId", "accountId", "providerId", "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", scope, "idToken", password, "createdAt", "updatedAt") FROM stdin;
\.


--
-- Data for Name: session; Type: TABLE DATA; Schema: auth; Owner: -
--

COPY auth.session (id, "userId", token, "expiresAt", "ipAddress", "userAgent", "createdAt", "updatedAt") FROM stdin;
\.


--
-- Data for Name: user; Type: TABLE DATA; Schema: auth; Owner: -
--

COPY auth."user" (id, name, email, "emailVerified", image, metadata, "createdAt", "updatedAt", role, banned, "banReason", "banExpires", "twoFactorEnabled") FROM stdin;
\.


--
-- Data for Name: verification; Type: TABLE DATA; Schema: auth; Owner: -
--

COPY auth.verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") FROM stdin;
\.


--
-- Data for Name: buckets; Type: TABLE DATA; Schema: storage; Owner: -
--

COPY storage.buckets (id, name, public, provider, provider_bucket, created_by, created_at) FROM stdin;
\.


--
-- Data for Name: objects; Type: TABLE DATA; Schema: storage; Owner: -
--

COPY storage.objects (id, bucket_id, name, owner, metadata, size, mime_type, etag, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: quota; Type: TABLE DATA; Schema: storage; Owner: -
--

COPY storage.quota (id, used_bytes, limit_bytes) FROM stdin;
1	0	0
\.


--
-- Data for Name: ai_chats; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.ai_chats (id, user_id, endpoint_id, title, visibility, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: ai_messages; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.ai_messages (id, chat_id, role, parts, metadata, created_at) FROM stdin;
\.


--
-- Data for Name: api_keys; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.api_keys (id, name, key_hash, key_prefix, scopes, is_active, expires_at, last_used_at, created_by, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: applied_migrations; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.applied_migrations (name, checksum, statements, applied_at, applied_by) FROM stdin;
\.


--
-- Data for Name: auth_config; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.auth_config (id, allow_public_signup, default_signup_role, require_email_verification, send_verification_on_signup, email_provider, resend_credential_id, smtp_credential_id, smtp_host, smtp_port, smtp_user, sender_name, sender_email, subject_verification, subject_password_reset, subject_email_change, subject_magic_link, subject_invite, auth_redirect_url, password_min_length, session_duration_seconds, template_verification, template_password_reset, template_email_change, template_magic_link, template_invite, created_at, updated_at) FROM stdin;
default	t	viewer	f	f	resend	\N	\N	smtp.resend.com	587		DYPAI	noreply@dypai.ai	Verify your email	Reset your password	Confirm email change	Your login link	Set up your account		8	604800	\N	\N	\N	\N	\N	2026-12-08 17:13:43.546988+00	2026-12-08 17:13:43.546988+00
\.


--
-- Data for Name: auth_providers; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.auth_providers (provider, enabled, credential_id, config, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: auth_provisioning_requests; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.auth_provisioning_requests (request_key, request_hash, user_id, created_at) FROM stdin;
\.


--
-- Data for Name: channel_members; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.channel_members (channel_id, user_id, role, last_read_at, joined_at) FROM stdin;
\.


--
-- Data for Name: channel_messages; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.channel_messages (id, channel_id, user_id, content, metadata, edited_at, deleted_at, created_at) FROM stdin;
\.


--
-- Data for Name: channels; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.channels (id, name, type, created_by, metadata, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: compute_artifacts; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.compute_artifacts (artifact_hash, source_hash, bundle_hash, runtime, bundle_format, compiler_version, storage_provider, storage_bucket, object_key, source_bytes, bundle_bytes, manifest, status, created_at, ready_at, last_verified_at) FROM stdin;
\.


--
-- Data for Name: config_drafts; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.config_drafts (id, resource_type, resource_id, resource_name, payload, pending_deletion, base_version_id, expected_revision, created_by, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: credentials; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.credentials (id, name, type, data_encrypted, created_at, updated_at, created_by) FROM stdin;
\.


--
-- Data for Name: endpoint_versions; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.endpoint_versions (id, endpoint_id, version_number, workflow_code, workflow, workflow_source, workflow_registry_versions, change_description, created_at) FROM stdin;
\.


--
-- Data for Name: endpoints; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.endpoints (id, name, description, script, workflow_code, workflow, workflow_source, workflow_registry_versions, input, output, response_cardinality, method, allowed_roles, execution_config, is_active, is_tool, tool_description, group_id, created_by, created_at, updated_at, revision, embedding) FROM stdin;
\.


--
-- Data for Name: endpoints_group; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.endpoints_group (id, name, created_at, description, color, icon, "position", updated_at, created_by) FROM stdin;
\.


--
-- Data for Name: mcp_effects; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.mcp_effects (effect_key, status, tool, scope, fingerprint, result, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: pdf_documents; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.pdf_documents (project_id, doc_key, fingerprint, bucket, path, sha256, size_bytes, pages, renderer_version, created_at) FROM stdin;
\.


--
-- Data for Name: realtime_policies; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.realtime_policies (id, target_type, target_name, subscribe_filter, events, required_role, auth_required, created_at, updated_at) FROM stdin;
\.


--
-- Data for Name: roles; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.roles (id, name, description, permissions, created_by, created_at, updated_at) FROM stdin;
9f481c35-77fe-4a32-bfad-bdc5bc4a5010	admin	Administrador con acceso completo	{"manage_roles": true, "manage_users": true, "manage_system": true}	\N	2026-12-08 17:13:43.545713+00	2026-12-08 17:13:43.545713+00
5b1df0f6-3cf9-4319-8b8b-3ad69d81fb71	editor	Editor con permisos de escritura	\N	\N	2026-12-08 17:13:43.546136+00	2026-12-08 17:13:43.546136+00
917c90b4-d1a6-4c38-a31e-f72f00a33378	viewer	Visualizador con permisos de solo lectura	\N	\N	2026-12-08 17:13:43.546406+00	2026-12-08 17:13:43.546406+00
\.


--
-- Data for Name: schedule_runs; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.schedule_runs (id, schedule_id, endpoint_id, scheduled_for, started_at, finished_at, status, error, job_id, created_at, reason_code, error_detail) FROM stdin;
\.


--
-- Data for Name: schedules; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.schedules (id, project_id, endpoint_id, cron_expression, timezone, is_active, payload, scheduler_job_key, version, last_run_at, last_status, created_by, created_at, updated_at, sync_status, last_sync_error, last_synced_at, sync_attempts) FROM stdin;
\.


--
-- Data for Name: signup_links; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.signup_links (id, token, role, max_uses, used_count, expires_at, redirect_to, user_metadata, created_at, revoked_at) FROM stdin;
\.


--
-- Data for Name: tool_execution_history; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.tool_execution_history (id, tool_name, tool_category, operation_type, entity_type, entity_id, entity_name, input_arguments, output_result, snapshot_before, snapshot_after, executed_by, executed_at, execution_time_ms, success, error_message, error_type, session_id) FROM stdin;
\.


--
-- Data for Name: webhook_runs; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.webhook_runs (id, webhook_id, endpoint_id, received_at, started_at, finished_at, status, request_id, error, trigger_payload, response_payload, created_at, reason_code, error_detail, dedup_key, event_key, attempt_number) FROM stdin;
\.


--
-- Data for Name: webhooks; Type: TABLE DATA; Schema: system; Owner: -
--

COPY system.webhooks (id, name, description, provider, secret, endpoint_id, is_active, last_called_at, last_status, total_calls, created_by, created_at, updated_at) FROM stdin;
\.


--
-- Name: account account_pkey; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);


--
-- Name: session session_pkey; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);


--
-- Name: session session_token_key; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_token_key UNIQUE (token);


--
-- Name: user user_email_key; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth."user"
    ADD CONSTRAINT user_email_key UNIQUE (email);


--
-- Name: user user_pkey; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);


--
-- Name: verification verification_pkey; Type: CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);


--
-- Name: buckets buckets_name_key; Type: CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.buckets
    ADD CONSTRAINT buckets_name_key UNIQUE (name);


--
-- Name: buckets buckets_pkey; Type: CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.buckets
    ADD CONSTRAINT buckets_pkey PRIMARY KEY (id);


--
-- Name: objects objects_bucket_name_unique; Type: CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.objects
    ADD CONSTRAINT objects_bucket_name_unique UNIQUE (bucket_id, name);


--
-- Name: objects objects_pkey; Type: CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.objects
    ADD CONSTRAINT objects_pkey PRIMARY KEY (id);


--
-- Name: quota quota_pkey; Type: CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.quota
    ADD CONSTRAINT quota_pkey PRIMARY KEY (id);


--
-- Name: ai_chats ai_chats_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.ai_chats
    ADD CONSTRAINT ai_chats_pkey PRIMARY KEY (id);


--
-- Name: ai_messages ai_messages_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.ai_messages
    ADD CONSTRAINT ai_messages_pkey PRIMARY KEY (id);


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);


--
-- Name: applied_migrations applied_migrations_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.applied_migrations
    ADD CONSTRAINT applied_migrations_pkey PRIMARY KEY (name);


--
-- Name: auth_config auth_config_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_config
    ADD CONSTRAINT auth_config_pkey PRIMARY KEY (id);


--
-- Name: auth_providers auth_providers_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_providers
    ADD CONSTRAINT auth_providers_pkey PRIMARY KEY (provider);


--
-- Name: auth_provisioning_requests auth_provisioning_requests_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_provisioning_requests
    ADD CONSTRAINT auth_provisioning_requests_pkey PRIMARY KEY (request_key);


--
-- Name: channel_members channel_members_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.channel_members
    ADD CONSTRAINT channel_members_pkey PRIMARY KEY (channel_id, user_id);


--
-- Name: channel_messages channel_messages_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.channel_messages
    ADD CONSTRAINT channel_messages_pkey PRIMARY KEY (id);


--
-- Name: channels channels_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.channels
    ADD CONSTRAINT channels_pkey PRIMARY KEY (id);


--
-- Name: compute_artifacts compute_artifacts_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.compute_artifacts
    ADD CONSTRAINT compute_artifacts_pkey PRIMARY KEY (artifact_hash);


--
-- Name: config_drafts config_drafts_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.config_drafts
    ADD CONSTRAINT config_drafts_pkey PRIMARY KEY (id);


--
-- Name: credentials credentials_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.credentials
    ADD CONSTRAINT credentials_pkey PRIMARY KEY (id);


--
-- Name: endpoint_versions endpoint_versions_endpoint_id_version_number_key; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoint_versions
    ADD CONSTRAINT endpoint_versions_endpoint_id_version_number_key UNIQUE (endpoint_id, version_number);


--
-- Name: endpoint_versions endpoint_versions_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoint_versions
    ADD CONSTRAINT endpoint_versions_pkey PRIMARY KEY (id);


--
-- Name: endpoints_group endpoints_group_name_unique; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoints_group
    ADD CONSTRAINT endpoints_group_name_unique UNIQUE (name);


--
-- Name: endpoints_group endpoints_group_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoints_group
    ADD CONSTRAINT endpoints_group_pkey PRIMARY KEY (id);


--
-- Name: endpoints endpoints_name_unique; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoints
    ADD CONSTRAINT endpoints_name_unique UNIQUE (name);


--
-- Name: endpoints endpoints_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoints
    ADD CONSTRAINT endpoints_pkey PRIMARY KEY (id);


--
-- Name: mcp_effects mcp_effects_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.mcp_effects
    ADD CONSTRAINT mcp_effects_pkey PRIMARY KEY (effect_key);


--
-- Name: pdf_documents pdf_documents_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.pdf_documents
    ADD CONSTRAINT pdf_documents_pkey PRIMARY KEY (project_id, doc_key);


--
-- Name: realtime_policies realtime_policies_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.realtime_policies
    ADD CONSTRAINT realtime_policies_pkey PRIMARY KEY (id);


--
-- Name: realtime_policies realtime_policies_target_type_target_name_key; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.realtime_policies
    ADD CONSTRAINT realtime_policies_target_type_target_name_key UNIQUE (target_type, target_name);


--
-- Name: roles roles_name_unique; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.roles
    ADD CONSTRAINT roles_name_unique UNIQUE (name);


--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);


--
-- Name: schedule_runs schedule_runs_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.schedule_runs
    ADD CONSTRAINT schedule_runs_pkey PRIMARY KEY (id);


--
-- Name: schedules schedules_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (id);


--
-- Name: signup_links signup_links_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.signup_links
    ADD CONSTRAINT signup_links_pkey PRIMARY KEY (id);


--
-- Name: signup_links signup_links_token_key; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.signup_links
    ADD CONSTRAINT signup_links_token_key UNIQUE (token);


--
-- Name: tool_execution_history tool_execution_history_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.tool_execution_history
    ADD CONSTRAINT tool_execution_history_pkey PRIMARY KEY (id);


--
-- Name: webhook_runs webhook_runs_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhook_runs
    ADD CONSTRAINT webhook_runs_pkey PRIMARY KEY (id);


--
-- Name: webhooks webhooks_name_unique; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhooks
    ADD CONSTRAINT webhooks_name_unique UNIQUE (name);


--
-- Name: webhooks webhooks_pkey; Type: CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (id);


--
-- Name: idx_auth_account_user; Type: INDEX; Schema: auth; Owner: -
--

CREATE INDEX idx_auth_account_user ON auth.account USING btree ("userId");


--
-- Name: idx_auth_session_token; Type: INDEX; Schema: auth; Owner: -
--

CREATE INDEX idx_auth_session_token ON auth.session USING btree (token);


--
-- Name: idx_auth_session_user; Type: INDEX; Schema: auth; Owner: -
--

CREATE INDEX idx_auth_session_user ON auth.session USING btree ("userId");


--
-- Name: idx_auth_verification_identifier; Type: INDEX; Schema: auth; Owner: -
--

CREATE INDEX idx_auth_verification_identifier ON auth.verification USING btree (identifier);


--
-- Name: compute_artifacts_object_key_unique; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX compute_artifacts_object_key_unique ON system.compute_artifacts USING btree (storage_provider, object_key);


--
-- Name: compute_artifacts_source_hash; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX compute_artifacts_source_hash ON system.compute_artifacts USING btree (source_hash);


--
-- Name: compute_artifacts_status_created; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX compute_artifacts_status_created ON system.compute_artifacts USING btree (status, created_at);


--
-- Name: config_drafts_unique_active_name; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX config_drafts_unique_active_name ON system.config_drafts USING btree (resource_type, resource_name) WHERE (pending_deletion = false);


--
-- Name: credentials_custom_name_uniq; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX credentials_custom_name_uniq ON system.credentials USING btree (name) WHERE (type = 'custom'::text);


--
-- Name: idx_ai_chats_endpoint; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_ai_chats_endpoint ON system.ai_chats USING btree (endpoint_id, updated_at DESC);


--
-- Name: idx_ai_chats_user; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_ai_chats_user ON system.ai_chats USING btree (user_id, updated_at DESC);


--
-- Name: idx_ai_messages_chat; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_ai_messages_chat ON system.ai_messages USING btree (chat_id, created_at);


--
-- Name: idx_api_keys_hash; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_api_keys_hash ON system.api_keys USING btree (key_hash);


--
-- Name: idx_api_keys_prefix; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_api_keys_prefix ON system.api_keys USING btree (key_prefix);


--
-- Name: idx_applied_migrations_applied_at; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_applied_migrations_applied_at ON system.applied_migrations USING btree (applied_at DESC);


--
-- Name: idx_channel_members_user; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_channel_members_user ON system.channel_members USING btree (user_id);


--
-- Name: idx_channel_messages_channel; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_channel_messages_channel ON system.channel_messages USING btree (channel_id, created_at);


--
-- Name: idx_channels_type; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_channels_type ON system.channels USING btree (type);


--
-- Name: idx_config_drafts_resource_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_config_drafts_resource_id ON system.config_drafts USING btree (resource_id) WHERE (resource_id IS NOT NULL);


--
-- Name: idx_config_drafts_resource_type; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_config_drafts_resource_type ON system.config_drafts USING btree (resource_type);


--
-- Name: idx_endpoint_versions_endpoint_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_endpoint_versions_endpoint_id ON system.endpoint_versions USING btree (endpoint_id);


--
-- Name: idx_endpoints_group_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_endpoints_group_id ON system.endpoints USING btree (group_id);


--
-- Name: idx_endpoints_group_position; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_endpoints_group_position ON system.endpoints_group USING btree ("position");


--
-- Name: idx_endpoints_is_tool_active; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_endpoints_is_tool_active ON system.endpoints USING btree (is_tool) WHERE ((is_tool = true) AND (is_active = true));


--
-- Name: idx_endpoints_method; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_endpoints_method ON system.endpoints USING btree (method);


--
-- Name: idx_mcp_effects_created_at; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_mcp_effects_created_at ON system.mcp_effects USING btree (created_at);


--
-- Name: idx_mcp_effects_scope; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_mcp_effects_scope ON system.mcp_effects USING btree (scope) WHERE (scope IS NOT NULL);


--
-- Name: idx_pdf_documents_object; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_pdf_documents_object ON system.pdf_documents USING btree (bucket, path);


--
-- Name: idx_realtime_policies_lookup; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_realtime_policies_lookup ON system.realtime_policies USING btree (target_type, target_name);


--
-- Name: idx_roles_name; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_roles_name ON system.roles USING btree (name);


--
-- Name: idx_schedule_runs_finished; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedule_runs_finished ON system.schedule_runs USING btree (finished_at, id) WHERE (finished_at IS NOT NULL);


--
-- Name: idx_schedule_runs_schedule_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedule_runs_schedule_id ON system.schedule_runs USING btree (schedule_id);


--
-- Name: idx_schedule_runs_scheduled_for; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedule_runs_scheduled_for ON system.schedule_runs USING btree (scheduled_for DESC);


--
-- Name: idx_schedule_runs_status; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedule_runs_status ON system.schedule_runs USING btree (status);


--
-- Name: idx_schedules_endpoint_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedules_endpoint_id ON system.schedules USING btree (endpoint_id);


--
-- Name: idx_schedules_is_active; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedules_is_active ON system.schedules USING btree (is_active);


--
-- Name: idx_schedules_project_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_schedules_project_id ON system.schedules USING btree (project_id);


--
-- Name: idx_signup_links_token; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_signup_links_token ON system.signup_links USING btree (token);


--
-- Name: idx_tool_execution_history_entity; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_tool_execution_history_entity ON system.tool_execution_history USING btree (entity_type, entity_id);


--
-- Name: idx_tool_execution_history_executed_at; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_tool_execution_history_executed_at ON system.tool_execution_history USING btree (executed_at DESC);


--
-- Name: idx_tool_execution_history_tool; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_tool_execution_history_tool ON system.tool_execution_history USING btree (tool_name);


--
-- Name: idx_webhook_runs_endpoint_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_endpoint_id ON system.webhook_runs USING btree (endpoint_id);


--
-- Name: idx_webhook_runs_event_key; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_event_key ON system.webhook_runs USING btree (webhook_id, event_key, received_at DESC) WHERE (event_key IS NOT NULL);


--
-- Name: idx_webhook_runs_finished; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_finished ON system.webhook_runs USING btree (finished_at, id) WHERE (finished_at IS NOT NULL);


--
-- Name: idx_webhook_runs_received_at; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_received_at ON system.webhook_runs USING btree (received_at DESC);


--
-- Name: idx_webhook_runs_request_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_request_id ON system.webhook_runs USING btree (request_id);


--
-- Name: idx_webhook_runs_status; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_status ON system.webhook_runs USING btree (status);


--
-- Name: idx_webhook_runs_webhook_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhook_runs_webhook_id ON system.webhook_runs USING btree (webhook_id);


--
-- Name: idx_webhooks_endpoint_id; Type: INDEX; Schema: system; Owner: -
--

CREATE INDEX idx_webhooks_endpoint_id ON system.webhooks USING btree (endpoint_id);


--
-- Name: uq_schedule_runs_unique_fire; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX uq_schedule_runs_unique_fire ON system.schedule_runs USING btree (schedule_id, scheduled_for);


--
-- Name: uq_schedules_scheduler_job_key; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX uq_schedules_scheduler_job_key ON system.schedules USING btree (scheduler_job_key) WHERE (scheduler_job_key IS NOT NULL);


--
-- Name: webhook_runs_dedup_uniq; Type: INDEX; Schema: system; Owner: -
--

CREATE UNIQUE INDEX webhook_runs_dedup_uniq ON system.webhook_runs USING btree (webhook_id, dedup_key) WHERE (dedup_key IS NOT NULL);


--
-- Name: objects trg_quota_usage; Type: TRIGGER; Schema: storage; Owner: -
--

CREATE TRIGGER trg_quota_usage AFTER INSERT OR DELETE OR UPDATE OF size ON storage.objects FOR EACH ROW EXECUTE FUNCTION storage.update_quota_usage();


--
-- Name: compute_artifacts _compute_artifact_identity_immutable; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _compute_artifact_identity_immutable BEFORE UPDATE ON system.compute_artifacts FOR EACH ROW EXECUTE FUNCTION system._compute_artifact_identity_immutable();


--
-- Name: config_drafts _config_drafts_notify; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _config_drafts_notify AFTER INSERT OR DELETE OR UPDATE ON system.config_drafts FOR EACH ROW EXECUTE FUNCTION system._notify_config_drafts_changed();


--
-- Name: config_drafts _draft_compute_artifacts_validate; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _draft_compute_artifacts_validate BEFORE INSERT OR UPDATE OF payload, pending_deletion ON system.config_drafts FOR EACH ROW EXECUTE FUNCTION system._validate_draft_compute_artifacts();


--
-- Name: endpoints _endpoint_compute_artifacts_validate; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _endpoint_compute_artifacts_validate BEFORE INSERT OR UPDATE OF workflow_code ON system.endpoints FOR EACH ROW EXECUTE FUNCTION system._validate_endpoint_compute_artifacts();


--
-- Name: channel_messages _realtime_channel_messages; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _realtime_channel_messages AFTER INSERT OR DELETE OR UPDATE ON system.channel_messages FOR EACH ROW EXECUTE FUNCTION system._notify_channel_messages();


--
-- Name: realtime_policies _realtime_policies_notify; Type: TRIGGER; Schema: system; Owner: -
--

CREATE TRIGGER _realtime_policies_notify AFTER INSERT OR DELETE OR UPDATE ON system.realtime_policies FOR EACH ROW EXECUTE FUNCTION system._notify_realtime_policies_changed();


--
-- Name: account account_userId_fkey; Type: FK CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES auth."user"(id) ON DELETE CASCADE;


--
-- Name: session session_userId_fkey; Type: FK CONSTRAINT; Schema: auth; Owner: -
--

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES auth."user"(id) ON DELETE CASCADE;


--
-- Name: objects objects_bucket_id_fkey; Type: FK CONSTRAINT; Schema: storage; Owner: -
--

ALTER TABLE ONLY storage.objects
    ADD CONSTRAINT objects_bucket_id_fkey FOREIGN KEY (bucket_id) REFERENCES storage.buckets(id) ON DELETE CASCADE;


--
-- Name: ai_messages ai_messages_chat_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.ai_messages
    ADD CONSTRAINT ai_messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES system.ai_chats(id) ON DELETE CASCADE;


--
-- Name: auth_config auth_config_resend_credential_fk; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_config
    ADD CONSTRAINT auth_config_resend_credential_fk FOREIGN KEY (resend_credential_id) REFERENCES system.credentials(id) ON DELETE SET NULL;


--
-- Name: auth_config auth_config_smtp_credential_fk; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_config
    ADD CONSTRAINT auth_config_smtp_credential_fk FOREIGN KEY (smtp_credential_id) REFERENCES system.credentials(id) ON DELETE SET NULL;


--
-- Name: auth_providers auth_providers_credential_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.auth_providers
    ADD CONSTRAINT auth_providers_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES system.credentials(id) ON DELETE SET NULL;


--
-- Name: channel_members channel_members_channel_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.channel_members
    ADD CONSTRAINT channel_members_channel_id_fkey FOREIGN KEY (channel_id) REFERENCES system.channels(id) ON DELETE CASCADE;


--
-- Name: channel_messages channel_messages_channel_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.channel_messages
    ADD CONSTRAINT channel_messages_channel_id_fkey FOREIGN KEY (channel_id) REFERENCES system.channels(id) ON DELETE CASCADE;


--
-- Name: endpoint_versions endpoint_versions_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoint_versions
    ADD CONSTRAINT endpoint_versions_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES system.endpoints(id) ON DELETE CASCADE;


--
-- Name: endpoints endpoints_group_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.endpoints
    ADD CONSTRAINT endpoints_group_id_fkey FOREIGN KEY (group_id) REFERENCES system.endpoints_group(id) ON DELETE SET NULL;


--
-- Name: schedule_runs schedule_runs_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.schedule_runs
    ADD CONSTRAINT schedule_runs_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES system.endpoints(id) ON DELETE CASCADE;


--
-- Name: schedule_runs schedule_runs_schedule_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.schedule_runs
    ADD CONSTRAINT schedule_runs_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES system.schedules(id) ON DELETE CASCADE;


--
-- Name: schedules schedules_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.schedules
    ADD CONSTRAINT schedules_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES system.endpoints(id) ON DELETE CASCADE;


--
-- Name: webhook_runs webhook_runs_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhook_runs
    ADD CONSTRAINT webhook_runs_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES system.endpoints(id) ON DELETE SET NULL;


--
-- Name: webhook_runs webhook_runs_webhook_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhook_runs
    ADD CONSTRAINT webhook_runs_webhook_id_fkey FOREIGN KEY (webhook_id) REFERENCES system.webhooks(id) ON DELETE CASCADE;


--
-- Name: webhooks webhooks_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: system; Owner: -
--

ALTER TABLE ONLY system.webhooks
    ADD CONSTRAINT webhooks_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES system.endpoints(id) ON DELETE SET NULL;


--
-- Name: SCHEMA auth; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA auth TO anon;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT USAGE ON SCHEMA auth TO service_role;


--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA public TO anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT ALL ON SCHEMA public TO service_role;


--
-- Name: SCHEMA storage; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA storage TO anon;
GRANT USAGE ON SCHEMA storage TO authenticated;
GRANT USAGE ON SCHEMA storage TO service_role;


--
-- Name: SCHEMA system; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA system TO anon;
GRANT USAGE ON SCHEMA system TO authenticated;
GRANT USAGE ON SCHEMA system TO service_role;


--
-- Name: FUNCTION citextin(cstring); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citextin(cstring) TO service_role;


--
-- Name: FUNCTION citextout(public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citextout(public.citext) TO service_role;


--
-- Name: FUNCTION citextrecv(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citextrecv(internal) TO service_role;


--
-- Name: FUNCTION citextsend(public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citextsend(public.citext) TO service_role;


--
-- Name: FUNCTION gtrgm_in(cstring); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_in(cstring) TO service_role;


--
-- Name: FUNCTION gtrgm_out(public.gtrgm); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_out(public.gtrgm) TO service_role;


--
-- Name: FUNCTION halfvec_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_in(cstring, oid, integer) TO service_role;


--
-- Name: FUNCTION halfvec_out(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_out(public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_recv(internal, oid, integer) TO service_role;


--
-- Name: FUNCTION halfvec_send(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_send(public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_typmod_in(cstring[]) TO service_role;


--
-- Name: FUNCTION sparsevec_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_in(cstring, oid, integer) TO service_role;


--
-- Name: FUNCTION sparsevec_out(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_out(public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_recv(internal, oid, integer) TO service_role;


--
-- Name: FUNCTION sparsevec_send(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_send(public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_typmod_in(cstring[]) TO service_role;


--
-- Name: FUNCTION vector_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_in(cstring, oid, integer) TO service_role;


--
-- Name: FUNCTION vector_out(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_out(public.vector) TO service_role;


--
-- Name: FUNCTION vector_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_recv(internal, oid, integer) TO service_role;


--
-- Name: FUNCTION vector_send(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_send(public.vector) TO service_role;


--
-- Name: FUNCTION vector_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_typmod_in(cstring[]) TO service_role;


--
-- Name: FUNCTION array_to_halfvec(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(real[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_sparsevec(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(real[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_vector(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(real[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_halfvec(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(double precision[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_sparsevec(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(double precision[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_vector(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(double precision[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_halfvec(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(integer[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_sparsevec(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(integer[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_vector(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(integer[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_halfvec(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(numeric[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_sparsevec(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(numeric[], integer, boolean) TO service_role;


--
-- Name: FUNCTION array_to_vector(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(numeric[], integer, boolean) TO service_role;


--
-- Name: FUNCTION citext(boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext(boolean) TO service_role;


--
-- Name: FUNCTION citext(character); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext(character) TO service_role;


--
-- Name: FUNCTION halfvec_to_float4(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_float4(public.halfvec, integer, boolean) TO service_role;


--
-- Name: FUNCTION halfvec(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec(public.halfvec, integer, boolean) TO service_role;


--
-- Name: FUNCTION halfvec_to_sparsevec(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_sparsevec(public.halfvec, integer, boolean) TO service_role;


--
-- Name: FUNCTION halfvec_to_vector(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_vector(public.halfvec, integer, boolean) TO service_role;


--
-- Name: FUNCTION citext(inet); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext(inet) TO service_role;


--
-- Name: FUNCTION sparsevec_to_halfvec(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_to_halfvec(public.sparsevec, integer, boolean) TO service_role;


--
-- Name: FUNCTION sparsevec(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec(public.sparsevec, integer, boolean) TO service_role;


--
-- Name: FUNCTION sparsevec_to_vector(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_to_vector(public.sparsevec, integer, boolean) TO service_role;


--
-- Name: FUNCTION vector_to_float4(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_float4(public.vector, integer, boolean) TO service_role;


--
-- Name: FUNCTION vector_to_halfvec(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_halfvec(public.vector, integer, boolean) TO service_role;


--
-- Name: FUNCTION vector_to_sparsevec(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_sparsevec(public.vector, integer, boolean) TO service_role;


--
-- Name: FUNCTION vector(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector(public.vector, integer, boolean) TO service_role;


--
-- Name: FUNCTION binary_quantize(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.binary_quantize(public.halfvec) TO service_role;


--
-- Name: FUNCTION binary_quantize(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.binary_quantize(public.vector) TO service_role;


--
-- Name: FUNCTION citext_cmp(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_cmp(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_eq(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_eq(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_ge(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_ge(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_gt(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_gt(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_hash(public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_hash(public.citext) TO service_role;


--
-- Name: FUNCTION citext_hash_extended(public.citext, bigint); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_hash_extended(public.citext, bigint) TO service_role;


--
-- Name: FUNCTION citext_larger(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_larger(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_le(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_le(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_lt(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_lt(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_ne(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_ne(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_pattern_cmp(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_pattern_cmp(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_pattern_ge(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_pattern_ge(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_pattern_gt(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_pattern_gt(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_pattern_le(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_pattern_le(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_pattern_lt(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_pattern_lt(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION citext_smaller(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.citext_smaller(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION cosine_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION cosine_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION cosine_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION gin_extract_query_trgm(text, internal, smallint, internal, internal, internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gin_extract_query_trgm(text, internal, smallint, internal, internal, internal, internal) TO service_role;


--
-- Name: FUNCTION gin_extract_value_trgm(text, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gin_extract_value_trgm(text, internal) TO service_role;


--
-- Name: FUNCTION gin_trgm_consistent(internal, smallint, text, integer, internal, internal, internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gin_trgm_consistent(internal, smallint, text, integer, internal, internal, internal, internal) TO service_role;


--
-- Name: FUNCTION gin_trgm_triconsistent(internal, smallint, text, integer, internal, internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gin_trgm_triconsistent(internal, smallint, text, integer, internal, internal, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_compress(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_compress(internal) TO service_role;


--
-- Name: FUNCTION gtrgm_consistent(internal, text, smallint, oid, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_consistent(internal, text, smallint, oid, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_decompress(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_decompress(internal) TO service_role;


--
-- Name: FUNCTION gtrgm_distance(internal, text, smallint, oid, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_distance(internal, text, smallint, oid, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_options(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_options(internal) TO service_role;


--
-- Name: FUNCTION gtrgm_penalty(internal, internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_penalty(internal, internal, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_picksplit(internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_picksplit(internal, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_same(public.gtrgm, public.gtrgm, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_same(public.gtrgm, public.gtrgm, internal) TO service_role;


--
-- Name: FUNCTION gtrgm_union(internal, internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.gtrgm_union(internal, internal) TO service_role;


--
-- Name: FUNCTION halfvec_accum(double precision[], public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_accum(double precision[], public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_add(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_add(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_avg(double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_avg(double precision[]) TO service_role;


--
-- Name: FUNCTION halfvec_cmp(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_cmp(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_combine(double precision[], double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_combine(double precision[], double precision[]) TO service_role;


--
-- Name: FUNCTION halfvec_concat(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_concat(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_eq(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_eq(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_ge(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_ge(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_gt(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_gt(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_l2_squared_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_l2_squared_distance(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_le(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_le(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_lt(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_lt(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_mul(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_mul(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_ne(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_ne(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_negative_inner_product(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_negative_inner_product(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_spherical_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_spherical_distance(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION halfvec_sub(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_sub(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION hamming_distance(bit, bit); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hamming_distance(bit, bit) TO service_role;


--
-- Name: FUNCTION hnsw_bit_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_bit_support(internal) TO service_role;


--
-- Name: FUNCTION hnsw_halfvec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_halfvec_support(internal) TO service_role;


--
-- Name: FUNCTION hnsw_sparsevec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_sparsevec_support(internal) TO service_role;


--
-- Name: FUNCTION hnswhandler(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnswhandler(internal) TO service_role;


--
-- Name: FUNCTION inner_product(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION inner_product(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION inner_product(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION ivfflat_bit_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflat_bit_support(internal) TO service_role;


--
-- Name: FUNCTION ivfflat_halfvec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflat_halfvec_support(internal) TO service_role;


--
-- Name: FUNCTION ivfflathandler(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflathandler(internal) TO service_role;


--
-- Name: FUNCTION jaccard_distance(bit, bit); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.jaccard_distance(bit, bit) TO service_role;


--
-- Name: FUNCTION l1_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION l1_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION l1_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION l2_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.halfvec, public.halfvec) TO service_role;


--
-- Name: FUNCTION l2_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION l2_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION l2_norm(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_norm(public.halfvec) TO service_role;


--
-- Name: FUNCTION l2_norm(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_norm(public.sparsevec) TO service_role;


--
-- Name: FUNCTION l2_normalize(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.halfvec) TO service_role;


--
-- Name: FUNCTION l2_normalize(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.sparsevec) TO service_role;


--
-- Name: FUNCTION l2_normalize(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.vector) TO service_role;


--
-- Name: FUNCTION regexp_match(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_match(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION regexp_match(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_match(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION regexp_matches(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_matches(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION regexp_matches(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_matches(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION regexp_replace(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_replace(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION regexp_replace(public.citext, public.citext, text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_replace(public.citext, public.citext, text, text) TO service_role;


--
-- Name: FUNCTION regexp_split_to_array(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_split_to_array(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION regexp_split_to_array(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_split_to_array(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION regexp_split_to_table(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_split_to_table(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION regexp_split_to_table(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.regexp_split_to_table(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION replace(public.citext, public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.replace(public.citext, public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION set_limit(real); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.set_limit(real) TO service_role;


--
-- Name: FUNCTION show_limit(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.show_limit() TO service_role;


--
-- Name: FUNCTION show_trgm(text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.show_trgm(text) TO service_role;


--
-- Name: FUNCTION similarity(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.similarity(text, text) TO service_role;


--
-- Name: FUNCTION similarity_dist(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.similarity_dist(text, text) TO service_role;


--
-- Name: FUNCTION similarity_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.similarity_op(text, text) TO service_role;


--
-- Name: FUNCTION sparsevec_cmp(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_cmp(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_eq(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_eq(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_ge(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_ge(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_gt(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_gt(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_le(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_le(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_lt(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_lt(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_ne(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_ne(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION sparsevec_negative_inner_product(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_negative_inner_product(public.sparsevec, public.sparsevec) TO service_role;


--
-- Name: FUNCTION split_part(public.citext, public.citext, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.split_part(public.citext, public.citext, integer) TO service_role;


--
-- Name: FUNCTION strict_word_similarity(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strict_word_similarity(text, text) TO service_role;


--
-- Name: FUNCTION strict_word_similarity_commutator_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strict_word_similarity_commutator_op(text, text) TO service_role;


--
-- Name: FUNCTION strict_word_similarity_dist_commutator_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strict_word_similarity_dist_commutator_op(text, text) TO service_role;


--
-- Name: FUNCTION strict_word_similarity_dist_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strict_word_similarity_dist_op(text, text) TO service_role;


--
-- Name: FUNCTION strict_word_similarity_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strict_word_similarity_op(text, text) TO service_role;


--
-- Name: FUNCTION strpos(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.strpos(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION subvector(public.halfvec, integer, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.subvector(public.halfvec, integer, integer) TO service_role;


--
-- Name: FUNCTION subvector(public.vector, integer, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.subvector(public.vector, integer, integer) TO service_role;


--
-- Name: FUNCTION texticlike(public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticlike(public.citext, text) TO service_role;


--
-- Name: FUNCTION texticlike(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticlike(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION texticnlike(public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticnlike(public.citext, text) TO service_role;


--
-- Name: FUNCTION texticnlike(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticnlike(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION texticregexeq(public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticregexeq(public.citext, text) TO service_role;


--
-- Name: FUNCTION texticregexeq(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticregexeq(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION texticregexne(public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticregexne(public.citext, text) TO service_role;


--
-- Name: FUNCTION texticregexne(public.citext, public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.texticregexne(public.citext, public.citext) TO service_role;


--
-- Name: FUNCTION translate(public.citext, public.citext, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.translate(public.citext, public.citext, text) TO service_role;


--
-- Name: FUNCTION uuid_generate_v1(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_generate_v1() TO service_role;


--
-- Name: FUNCTION uuid_generate_v1mc(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_generate_v1mc() TO service_role;


--
-- Name: FUNCTION uuid_generate_v3(namespace uuid, name text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_generate_v3(namespace uuid, name text) TO service_role;


--
-- Name: FUNCTION uuid_generate_v4(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_generate_v4() TO service_role;


--
-- Name: FUNCTION uuid_generate_v5(namespace uuid, name text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_generate_v5(namespace uuid, name text) TO service_role;


--
-- Name: FUNCTION uuid_nil(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_nil() TO service_role;


--
-- Name: FUNCTION uuid_ns_dns(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_ns_dns() TO service_role;


--
-- Name: FUNCTION uuid_ns_oid(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_ns_oid() TO service_role;


--
-- Name: FUNCTION uuid_ns_url(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_ns_url() TO service_role;


--
-- Name: FUNCTION uuid_ns_x500(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.uuid_ns_x500() TO service_role;


--
-- Name: FUNCTION vector_accum(double precision[], public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_accum(double precision[], public.vector) TO service_role;


--
-- Name: FUNCTION vector_add(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_add(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_avg(double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_avg(double precision[]) TO service_role;


--
-- Name: FUNCTION vector_cmp(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_cmp(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_combine(double precision[], double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_combine(double precision[], double precision[]) TO service_role;


--
-- Name: FUNCTION vector_concat(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_concat(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_dims(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_dims(public.halfvec) TO service_role;


--
-- Name: FUNCTION vector_dims(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_dims(public.vector) TO service_role;


--
-- Name: FUNCTION vector_eq(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_eq(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_ge(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_ge(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_gt(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_gt(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_l2_squared_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_l2_squared_distance(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_le(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_le(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_lt(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_lt(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_mul(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_mul(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_ne(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_ne(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_negative_inner_product(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_negative_inner_product(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_norm(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_norm(public.vector) TO service_role;


--
-- Name: FUNCTION vector_spherical_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_spherical_distance(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION vector_sub(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_sub(public.vector, public.vector) TO service_role;


--
-- Name: FUNCTION word_similarity(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.word_similarity(text, text) TO service_role;


--
-- Name: FUNCTION word_similarity_commutator_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.word_similarity_commutator_op(text, text) TO service_role;


--
-- Name: FUNCTION word_similarity_dist_commutator_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.word_similarity_dist_commutator_op(text, text) TO service_role;


--
-- Name: FUNCTION word_similarity_dist_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.word_similarity_dist_op(text, text) TO service_role;


--
-- Name: FUNCTION word_similarity_op(text, text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.word_similarity_op(text, text) TO service_role;


--
-- Name: FUNCTION update_quota_usage(); Type: ACL; Schema: storage; Owner: -
--

GRANT ALL ON FUNCTION storage.update_quota_usage() TO service_role;


--
-- Name: FUNCTION _compute_artifact_identity_immutable(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._compute_artifact_identity_immutable() TO service_role;


--
-- Name: FUNCTION _create_default_realtime_policy(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._create_default_realtime_policy() TO service_role;


--
-- Name: FUNCTION _notify_channel_messages(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._notify_channel_messages() TO service_role;


--
-- Name: FUNCTION _notify_config_drafts_changed(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._notify_config_drafts_changed() TO service_role;


--
-- Name: FUNCTION _notify_realtime_policies_changed(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._notify_realtime_policies_changed() TO service_role;


--
-- Name: FUNCTION _validate_draft_compute_artifacts(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._validate_draft_compute_artifacts() TO service_role;


--
-- Name: FUNCTION _validate_endpoint_compute_artifacts(); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system._validate_endpoint_compute_artifacts() TO service_role;


--
-- Name: FUNCTION compute_artifact_hot_refs(workflow_code jsonb); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system.compute_artifact_hot_refs(workflow_code jsonb) TO service_role;


--
-- Name: FUNCTION compute_artifact_refs(workflow_code jsonb); Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON FUNCTION system.compute_artifact_refs(workflow_code jsonb) TO service_role;


--
-- Name: FUNCTION validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text); Type: ACL; Schema: system; Owner: -
--

REVOKE ALL ON FUNCTION system.validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION system.validate_compute_artifact_refs_bound(refs jsonb, endpoint_name text) TO service_role;


--
-- Name: FUNCTION avg(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.avg(public.halfvec) TO service_role;


--
-- Name: FUNCTION avg(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.avg(public.vector) TO service_role;


--
-- Name: FUNCTION max(public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.max(public.citext) TO service_role;


--
-- Name: FUNCTION min(public.citext); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.min(public.citext) TO service_role;


--
-- Name: FUNCTION sum(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sum(public.halfvec) TO service_role;


--
-- Name: FUNCTION sum(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sum(public.vector) TO service_role;


--
-- Name: TABLE account; Type: ACL; Schema: auth; Owner: -
--

GRANT ALL ON TABLE auth.account TO service_role;


--
-- Name: TABLE session; Type: ACL; Schema: auth; Owner: -
--

GRANT ALL ON TABLE auth.session TO service_role;


--
-- Name: TABLE "user"; Type: ACL; Schema: auth; Owner: -
--

GRANT ALL ON TABLE auth."user" TO service_role;


--
-- Name: TABLE verification; Type: ACL; Schema: auth; Owner: -
--

GRANT ALL ON TABLE auth.verification TO service_role;


--
-- Name: TABLE buckets; Type: ACL; Schema: storage; Owner: -
--

GRANT ALL ON TABLE storage.buckets TO service_role;


--
-- Name: TABLE objects; Type: ACL; Schema: storage; Owner: -
--

GRANT ALL ON TABLE storage.objects TO service_role;


--
-- Name: TABLE quota; Type: ACL; Schema: storage; Owner: -
--

GRANT ALL ON TABLE storage.quota TO service_role;


--
-- Name: TABLE ai_chats; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.ai_chats TO service_role;


--
-- Name: TABLE ai_messages; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.ai_messages TO service_role;


--
-- Name: TABLE api_keys; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.api_keys TO service_role;


--
-- Name: TABLE applied_migrations; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.applied_migrations TO service_role;


--
-- Name: TABLE auth_config; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.auth_config TO service_role;


--
-- Name: TABLE auth_providers; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.auth_providers TO service_role;


--
-- Name: TABLE auth_provisioning_requests; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.auth_provisioning_requests TO service_role;


--
-- Name: TABLE channel_members; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.channel_members TO service_role;


--
-- Name: TABLE channel_messages; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.channel_messages TO service_role;


--
-- Name: TABLE channels; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.channels TO service_role;


--
-- Name: TABLE compute_artifacts; Type: ACL; Schema: system; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN ON TABLE system.compute_artifacts TO service_role;


--
-- Name: TABLE config_drafts; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.config_drafts TO service_role;


--
-- Name: TABLE credentials; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.credentials TO service_role;


--
-- Name: TABLE endpoint_versions; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.endpoint_versions TO service_role;


--
-- Name: TABLE endpoints; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.endpoints TO service_role;


--
-- Name: TABLE endpoints_group; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.endpoints_group TO service_role;


--
-- Name: TABLE mcp_effects; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.mcp_effects TO service_role;


--
-- Name: TABLE pdf_documents; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.pdf_documents TO service_role;


--
-- Name: TABLE realtime_policies; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.realtime_policies TO service_role;


--
-- Name: TABLE roles; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.roles TO service_role;


--
-- Name: TABLE schedule_runs; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.schedule_runs TO service_role;


--
-- Name: TABLE schedules; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.schedules TO service_role;


--
-- Name: TABLE signup_links; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.signup_links TO service_role;


--
-- Name: TABLE tool_execution_history; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.tool_execution_history TO service_role;


--
-- Name: TABLE webhook_runs; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.webhook_runs TO service_role;


--
-- Name: TABLE webhooks; Type: ACL; Schema: system; Owner: -
--

GRANT ALL ON TABLE system.webhooks TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: auth; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA auth GRANT SELECT,USAGE ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: auth; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA auth GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: auth; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA auth GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: storage; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT SELECT,USAGE ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: storage; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: storage; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA storage GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: system; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA system GRANT SELECT,USAGE ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: system; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA system GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: system; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA system GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: -; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: -; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: -; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO service_role;


--
-- Name: _realtime_default_policy_on_create_table; Type: EVENT TRIGGER; Schema: -; Owner: -
--

CREATE EVENT TRIGGER _realtime_default_policy_on_create_table ON ddl_command_end
         WHEN TAG IN ('CREATE TABLE')
   EXECUTE FUNCTION system._create_default_realtime_policy();


--
-- PostgreSQL database dump complete
--


