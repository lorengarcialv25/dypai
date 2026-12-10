import type { Sql } from "postgres";
import {
  EVENTS_TABLE,
  EVIDENCE_TABLE,
  FILES_TABLE,
  WORKSPACES_TABLE,
} from "./constants";

const ensuredTables = new WeakSet<Sql>();

export async function ensureTables(sql: Sql): Promise<void> {
  if (ensuredTables.has(sql)) return;

  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ${WORKSPACES_TABLE} (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      owner_user_id TEXT,
      workflow_run_id TEXT,
      scope_key TEXT,
      state JSONB NOT NULL DEFAULT '{}'::jsonb,
      version INTEGER NOT NULL DEFAULT 0,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finalized_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_agent_workspaces_owner
      ON ${WORKSPACES_TABLE} (owner_user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_workspaces_scope
      ON ${WORKSPACES_TABLE} (scope_key);

    CREATE TABLE IF NOT EXISTS ${EVENTS_TABLE} (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES ${WORKSPACES_TABLE}(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      operation TEXT NOT NULL,
      path TEXT,
      patch JSONB,
      value_preview TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_agent_workspace_events_ws
      ON ${EVENTS_TABLE} (workspace_id, version DESC);

    CREATE TABLE IF NOT EXISTS ${EVIDENCE_TABLE} (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES ${WORKSPACES_TABLE}(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT,
      chunk_id TEXT,
      quote TEXT,
      score DOUBLE PRECISION,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_agent_workspace_evidence_ws
      ON ${EVIDENCE_TABLE} (workspace_id, path);

    CREATE TABLE IF NOT EXISTS ${FILES_TABLE} (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES ${WORKSPACES_TABLE}(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      mime_type TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  ensuredTables.add(sql);
}
