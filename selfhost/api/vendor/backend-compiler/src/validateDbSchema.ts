// Schema-aware validation — Carril A (declarative, offline).
//
// Cross-checks the DECLARATIVE database steps of a flow (db.insert / db.update /
// db.list, where table + columns are explicit in the IR) against a snapshot of
// the project's real schema, so the agent is told at push time — not at runtime
// with a 500 — that it inserts into a table that does not exist, references a
// column that does not exist, or omits a NOT NULL column with no default.
//
// Free-SQL steps (db.query with a hand-written statement) are NOT handled here:
// joins/CTEs/aliases need the planner, which Postgres provides via PREPARE in
// the engine (Carril B). This module is pure and deterministic — it never opens
// a DB connection; the snapshot is passed in as data.
//
// See PLAN_SCHEMA_AWARE_VALIDATION.md.

import {
  extractNamedSqlParams,
  substituteNamedSqlParams,
  type WorkflowIR,
  type WorkflowStepIR,
} from "@dypai-ai/workflow-core";
import type { BackendDiagnostic } from "./types";

export type SchemaColumn = {
  nullable: boolean;
  hasDefault: boolean;
  type?: string;
};

export type SchemaTable = {
  columns: Record<string, SchemaColumn>;
};

export type SchemaSnapshot = {
  // "live" = read from information_schema right now (ground truth → findings are
  // errors). "schema_sql_cache" = parsed from the repo's dypai/schema.sql, which
  // can lag behind apply_migration → findings are downgraded to warnings so a
  // stale file never blocks a valid flow.
  source: "live" | "schema_sql_cache";
  tables: Record<string, SchemaTable>;
};

// Table refs in flows may be "citas", "public.citas", or quoted. Normalize to a
// bare lower-cased name and also try the schema-qualified form so a snapshot
// keyed either way still matches.
function tableLookupKeys(rawTable: string): string[] {
  const cleaned = rawTable.trim().replace(/"/g, "").toLowerCase();
  if (!cleaned) return [];
  const keys = new Set<string>([cleaned]);
  const parts = cleaned.split(".");
  if (parts.length === 2) keys.add(parts[1]); // public.citas → citas
  else keys.add(`public.${cleaned}`); // citas → public.citas
  return [...keys];
}

function resolveTable(
  snapshot: SchemaSnapshot,
  rawTable: string,
): { key: string; table: SchemaTable } | null {
  const tablesLower: Record<string, { key: string; table: SchemaTable }> = {};
  for (const [key, table] of Object.entries(snapshot.tables)) {
    tablesLower[key.toLowerCase()] = { key, table };
  }
  for (const candidate of tableLookupKeys(rawTable)) {
    const hit = tablesLower[candidate];
    if (hit) return hit;
  }
  return null;
}

function normalizeColumn(name: string): string {
  return name.trim().replace(/"/g, "").toLowerCase();
}

function diagnosticSeverity(snapshot: SchemaSnapshot): "error" | "warn" {
  // Only the live DB is ground truth. A stale schema.sql must never hard-block.
  return snapshot.source === "live" ? "error" : "warn";
}

function locOf(step: WorkflowStepIR): string | undefined {
  const src = step.source;
  if (!src) return undefined;
  if (typeof src.line === "number") return `${src.file ?? ""}:${src.line}`;
  return src.stepId ? `step ${src.stepId}` : undefined;
}

// Columns explicitly provided by a declarative step. For insert: keys of
// `values`. For update: keys of `set` (+ `where`). Values are RefIR or literals;
// presence is what matters for the NOT NULL check (a RefIR may still resolve to
// NULL at runtime, but an OMITTED required column is a guaranteed failure).
function providedColumns(config: Record<string, unknown>, keys: string[]): Set<string> {
  const provided = new Set<string>();
  for (const key of keys) {
    const obj = config[key];
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const col of Object.keys(obj as Record<string, unknown>)) {
        provided.add(normalizeColumn(col));
      }
    }
  }
  return provided;
}

function validateStep(
  step: WorkflowStepIR,
  snapshot: SchemaSnapshot,
  endpoint: string,
  file: string,
): BackendDiagnostic[] {
  if (step.node !== "dypai.db") return [];
  const op = step.operation;
  if (op !== "insert" && op !== "update" && op !== "list") return [];

  const rawTable = typeof step.config.table === "string" ? step.config.table : "";
  if (!rawTable) return [];

  const severity = diagnosticSeverity(snapshot);
  const loc = locOf(step);
  const base = { endpoint, file, ...(loc ? { loc } : {}) };
  const diagnostics: BackendDiagnostic[] = [];

  const resolved = resolveTable(snapshot, rawTable);
  if (!resolved) {
    diagnostics.push({
      ...base,
      severity,
      rule: "db_table_not_found",
      message: `${op} targets table '${rawTable}', which does not exist in the project database.`,
      fix_hint: `Create the table first (apply_migration / execute_sql) or fix the table name.`,
    });
    return diagnostics; // Without the table we cannot check columns.
  }

  const { table } = resolved;
  const schemaCols = new Set(Object.keys(table.columns).map(normalizeColumn));

  // Columns referenced by this step (insert values, update set/where).
  const refKeys = op === "insert" ? ["values"] : op === "update" ? ["set", "where"] : ["where"];
  const provided = providedColumns(step.config, refKeys);

  for (const col of provided) {
    if (!schemaCols.has(col)) {
      diagnostics.push({
        ...base,
        severity,
        rule: "db_column_not_found",
        message: `${op} references column '${col}' which does not exist in '${rawTable}'.`,
        fix_hint: `Check the column name against the table schema, or add the column via a migration.`,
      });
    }
  }

  // NOT NULL without default, omitted from an insert → guaranteed runtime failure
  // ("Required field missing"). Only meaningful for insert (update/list don't
  // require all columns). PREPARE can't catch this (it's a constraint, not a
  // plan error) — this carril is the only place it's caught at build time.
  if (op === "insert") {
    for (const [colName, colDef] of Object.entries(table.columns)) {
      const col = normalizeColumn(colName);
      if (!colDef.nullable && !colDef.hasDefault && !provided.has(col)) {
        diagnostics.push({
          ...base,
          severity,
          rule: "db_required_column_missing",
          message: `insert into '${rawTable}' omits required column '${col}' (NOT NULL, no default).`,
          fix_hint: `Add '${col}' to the inserted values, or give the column a default / make it nullable.`,
        });
      }
    }
  }

  return diagnostics;
}

// ── Carril B support: extract free-SQL queries ready for PREPARE ───────────────
//
// The compiler (which owns the SQL tokenizer) turns each db.query/custom_query
// statement into a PREPARE-able string with $1,$2 markers; the MCP (which owns
// the live DB connection) runs PREPARE against the project schema to catch
// missing tables/columns in joins/CTEs that the declarative carril can't see.
// Splitting it this way keeps the compiler pure (no DB) and the MCP simple
// (no SQL parsing).

export type DbSqlCheck = {
  endpoint: string;
  file: string;
  loc?: string;
  stepId?: string;
  // SQL with named :params rewritten to positional $1..$N, safe to PREPARE.
  sql: string;
  paramCount: number;
};

/**
 * Rewrite a db.query statement to a PREPARE-able form: each distinct `:param`
 * becomes a positional `$N`. Returns null when the statement still contains
 * `${...}` template placeholders after substitution (legacy form we will not
 * risk transforming) — the MCP simply skips those, never guesses.
 */
export function toPreparableSql(sql: string): { sql: string; paramCount: number } | null {
  const trimmed = typeof sql === "string" ? sql.trim() : "";
  if (!trimmed) return null;
  const names = extractNamedSqlParams(trimmed);
  const placeholders: Record<string, string> = {};
  names.forEach((name, index) => {
    placeholders[name] = `$${index + 1}`;
  });
  const prepared = names.length ? substituteNamedSqlParams(trimmed, placeholders) : trimmed;
  // Any remaining ${...} means the agent used the legacy placeholder syntax we
  // do not rewrite here — skip rather than produce malformed SQL.
  if (prepared.includes("${")) return null;
  return { sql: prepared, paramCount: names.length };
}

export function collectWorkflowDbSqlChecks(
  workflow: WorkflowIR,
  endpoint: string,
  file: string,
): DbSqlCheck[] {
  const checks: DbSqlCheck[] = [];
  for (const step of workflow.steps) {
    if (step.node !== "dypai.db") continue;
    if (step.operation !== "query" && step.operation !== "custom_query") continue;
    const sql = typeof step.config.sql === "string" ? step.config.sql : "";
    const preparable = toPreparableSql(sql);
    if (!preparable) continue;
    const loc = locOf(step);
    checks.push({
      endpoint,
      file,
      ...(loc ? { loc } : {}),
      ...(step.source?.stepId ? { stepId: step.source.stepId } : {}),
      sql: preparable.sql,
      paramCount: preparable.paramCount,
    });
  }
  return checks;
}

/**
 * Validate every declarative db step of a workflow against the schema snapshot.
 * Returns [] when there is no snapshot or no declarative db steps — never throws,
 * so it can be folded into the existing diagnostics pipeline safely.
 */
export function validateWorkflowDbSchema(
  workflow: WorkflowIR,
  endpoint: string,
  file: string,
  snapshot: SchemaSnapshot | null | undefined,
): BackendDiagnostic[] {
  if (!snapshot || !snapshot.tables || Object.keys(snapshot.tables).length === 0) return [];
  const diagnostics: BackendDiagnostic[] = [];
  for (const step of workflow.steps) {
    diagnostics.push(...validateStep(step, snapshot, endpoint, file));
  }
  return diagnostics;
}
