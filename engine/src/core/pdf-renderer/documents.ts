/**
 * HM-971 — document identity, fingerprint and the winner registry (contract §5).
 *
 * doc_key     = sha256("pdf:v1" | project_id | (document_key ?? execution_id) | step_id)
 * fingerprint = sha256(canonical JSON of { template, header, footer, data, options,
 *                      renderer_version, assets: [[name, sha256(bytes)] sorted] })
 * object      = pdf/<doc_key[0:32]>/<attempt_uuid>/<filename>   (immutable per attempt)
 *
 * The winner for a key is the first row inserted into `system.pdf_documents`
 * (`ON CONFLICT DO NOTHING`). Reuse only with an identical fingerprint; a
 * different fingerprint for the same key is PDF_DOCUMENT_CONFLICT.
 *
 * WHERE THE TABLE LIVES: in each PROJECT database (`system` schema), next to
 * `storage.objects` that describes the PDF it points to. Reasons: the engine's
 * per-request `sql` already routes to the project DB (no control-plane
 * connection exists in the engine), project isolation comes for free, and the
 * registry is deleted with the project. Same pattern as `system.signup_links`
 * and `system.auth_provisioning_requests`. The DDL is applied lazily (once per
 * project per process) and is also shipped as
 * `engine/sql/project-migrations/20261011-pdf-documents.sql` for the Core
 * project initializer.
 */

import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import { logger } from "../logger";
import { pdfErrors } from "./errors";

/**
 * The fingerprint includes the EFFECTIVE renderer version the engine is
 * configured for (`PDF_RENDERER_VERSION`, e.g.
 * `pdf-renderer/1.0.0+gotenberg/8.37.0`), known before rendering so it can take
 * part in the reuse decision. Changing it invalidates reuse ON PURPOSE: a fixed
 * renderer must not hand back PDFs produced by the old one. For the same
 * document key that surfaces as PDF_DOCUMENT_CONFLICT (contract §5).
 */

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computeDocKey(args: {
  projectId: string;
  documentKey?: string | null;
  executionId?: string | null;
  stepId: string;
}): string {
  const identity = args.documentKey ?? args.executionId;
  if (!args.projectId || !identity || !args.stepId) {
    throw new Error("document identity is incomplete");
  }
  return sha256Hex(["pdf:v1", args.projectId, identity, args.stepId].join("|"));
}

/** Deterministic JSON: object keys sorted, `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(",")}}`;
}

export interface FingerprintInput {
  template: string;
  header: string | null;
  footer: string | null;
  data: unknown;
  options: Record<string, unknown>;
  /** Effective renderer version (`PDF_RENDERER_VERSION`). Required. */
  rendererVersion: string;
  assets: Array<{ name: string; sha256: string }>;
}

export function computeFingerprint(input: FingerprintInput): string {
  if (!input.rendererVersion) throw new Error("renderer version is required for the fingerprint");
  const assets = input.assets
    .map((asset) => [asset.name, asset.sha256] as [string, string])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(canonicalJson({
    template: input.template,
    header: input.header,
    footer: input.footer,
    data: input.data,
    options: input.options,
    renderer_version: input.rendererVersion,
    assets,
  }));
}

export function attemptObjectPath(docKey: string, attemptId: string, filename: string): string {
  return `pdf/${docKey.slice(0, 32)}/${attemptId}/${filename}`;
}

const ATTEMPT_PATH_RE = /^pdf\/[0-9a-f]{32}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.pdf$/;

export function isAttemptObjectPath(path: string): boolean {
  return ATTEMPT_PATH_RE.test(path);
}

// ─── Registry ────────────────────────────────────────────────────────────────

export interface PdfDocumentRecord {
  projectId: string;
  docKey: string;
  fingerprint: string;
  bucket: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  pages: number;
  rendererVersion?: string | null;
  createdAt?: string;
}

export interface RegistryCallOptions {
  /** Server-side bound for the statement(s) (Postgres `statement_timeout`). */
  timeoutMs?: number;
}

export interface DocumentRegistry {
  get(projectId: string, docKey: string, options?: RegistryCallOptions): Promise<PdfDocumentRecord | null>;
  /**
   * Insert unless a winner exists; always returns the (possibly existing) winner.
   * If it throws, the outcome is UNKNOWN (the row may be committed).
   */
  insertIfAbsent(record: PdfDocumentRecord, options?: RegistryCallOptions): Promise<{ inserted: boolean; winner: PdfDocumentRecord }>;
  /** True when `bucket/path` is the published winner of some document. */
  isPublished(projectId: string, bucket: string, path: string): Promise<boolean>;
}

export class InMemoryDocumentRegistry implements DocumentRegistry {
  readonly rows = new Map<string, PdfDocumentRecord>();

  private key(projectId: string, docKey: string) {
    return `${projectId}\u0000${docKey}`;
  }

  async get(projectId: string, docKey: string, _options?: RegistryCallOptions) {
    const row = this.rows.get(this.key(projectId, docKey));
    return row ? { ...row } : null;
  }

  async insertIfAbsent(record: PdfDocumentRecord, _options?: RegistryCallOptions) {
    const key = this.key(record.projectId, record.docKey);
    const existing = this.rows.get(key);
    if (existing) return { inserted: false, winner: { ...existing } };
    const row = { ...record, createdAt: record.createdAt ?? new Date().toISOString() };
    this.rows.set(key, row);
    return { inserted: true, winner: { ...row } };
  }

  async isPublished(projectId: string, bucket: string, path: string) {
    for (const row of this.rows.values()) {
      if (row.projectId === projectId && row.bucket === bucket && row.path === path) return true;
    }
    return false;
  }
}

/** Keep identical to engine/sql/project-migrations/20261011-pdf-documents.sql (a test enforces it). */
export const PDF_DOCUMENTS_DDL = `
CREATE TABLE IF NOT EXISTS system.pdf_documents (
    project_id TEXT NOT NULL,
    doc_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    bucket TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    pages INTEGER NOT NULL,
    renderer_version TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, doc_key)
);
CREATE INDEX IF NOT EXISTS idx_pdf_documents_object ON system.pdf_documents (bucket, path);
REVOKE ALL ON system.pdf_documents FROM PUBLIC;
`;

function rowToRecord(row: Record<string, any>): PdfDocumentRecord {
  return {
    projectId: String(row.project_id),
    docKey: String(row.doc_key),
    fingerprint: String(row.fingerprint),
    bucket: String(row.bucket),
    path: String(row.path),
    sha256: String(row.sha256),
    sizeBytes: Number(row.size_bytes),
    pages: Number(row.pages),
    rendererVersion: row.renderer_version ?? null,
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

/** `system.pdf_documents` in the current project's database. */
export class PostgresDocumentRegistry implements DocumentRegistry {
  /** Projects whose table is known to EXIST (a missing table is never cached). */
  private static ensured = new Set<string>();

  constructor(private readonly sql: Sql) {}

  /** Test hook: forget the per-process "exists" cache. */
  static resetEnsuredForTests(): void {
    PostgresDocumentRegistry.ensured.clear();
  }

  private async tableExists(): Promise<boolean> {
    const [ready] = await this.sql`SELECT to_regclass('system.pdf_documents') AS relation`;
    return Boolean(ready?.relation);
  }

  /**
   * The table is a PLATFORM migration (api `0010_pdf_documents.sql`, HM-892:
   * the engine role loses CREATE). Read-only existence check first; DDL only if
   * missing, kept for today's projects whose engine role can still CREATE. If
   * that DDL fails (42501 insufficient_privilege or anything else) the render
   * is refused with PDF_UNAVAILABLE; the operator log names the migration.
   */
  private async ensure(projectId: string): Promise<void> {
    if (PostgresDocumentRegistry.ensured.has(projectId)) return;
    if (await this.tableExists()) {
      PostgresDocumentRegistry.ensured.add(projectId);
      return;
    }
    try {
      logger.info(`[pdf] system.pdf_documents missing for project ${projectId}; creating it (legacy DDL path)`);
      await this.sql.unsafe(PDF_DOCUMENTS_DDL);
    } catch (error: any) {
      // A concurrent creator may have won the race; only a still-missing table is fatal.
      const existsNow = await this.tableExists().catch(() => false);
      if (!existsNow) {
        logger.error(
          `[pdf] pdf_documents missing: platform migration 0010_pdf_documents required ` +
          `(project ${projectId}, ${error?.code ?? "?"}: ${error?.message ?? error})`,
        );
        throw pdfErrors.unavailable("pdf_documents_missing");
      }
    }
    PostgresDocumentRegistry.ensured.add(projectId);
  }

  /** Run with a server-side statement timeout so an abandoned call cannot linger. */
  private async bounded<T>(options: RegistryCallOptions | undefined, fn: (db: Sql) => Promise<T>): Promise<T> {
    const timeoutMs = options?.timeoutMs;
    if (!timeoutMs || !Number.isFinite(timeoutMs)) return fn(this.sql);
    const ms = Math.max(1, Math.floor(timeoutMs));
    return this.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${ms}`);
      return fn(tx as unknown as Sql);
    }) as Promise<T>;
  }

  async get(projectId: string, docKey: string, options?: RegistryCallOptions) {
    await this.ensure(projectId);
    const [row] = await this.bounded(options, (db) => db`
      SELECT * FROM system.pdf_documents WHERE project_id = ${projectId} AND doc_key = ${docKey}
    `);
    return row ? rowToRecord(row) : null;
  }

  async insertIfAbsent(record: PdfDocumentRecord, options?: RegistryCallOptions) {
    await this.ensure(record.projectId);
    const [inserted] = await this.bounded(options, (db) => db`
      INSERT INTO system.pdf_documents
        (project_id, doc_key, fingerprint, bucket, path, sha256, size_bytes, pages, renderer_version)
      VALUES (${record.projectId}, ${record.docKey}, ${record.fingerprint}, ${record.bucket}, ${record.path},
              ${record.sha256}, ${record.sizeBytes}, ${record.pages}, ${record.rendererVersion ?? null})
      ON CONFLICT (project_id, doc_key) DO NOTHING
      RETURNING *
    `);
    if (inserted) return { inserted: true, winner: rowToRecord(inserted) };
    const winner = await this.get(record.projectId, record.docKey, options);
    if (!winner) throw new Error("pdf_documents winner vanished after conflict");
    return { inserted: false, winner };
  }

  async isPublished(projectId: string, bucket: string, path: string) {
    await this.ensure(projectId);
    const [row] = await this.sql`
      SELECT 1 AS hit FROM system.pdf_documents
      WHERE project_id = ${projectId} AND bucket = ${bucket} AND path = ${path} LIMIT 1
    `;
    return Boolean(row);
  }
}

// ─── Orphan cleanup ──────────────────────────────────────────────────────────

/**
 * Delete attempt objects that never became a winner (lost race, lease lost,
 * deadline after upload, ledger hook failure before registration…).
 *
 * Only touches names matching the exact attempt layout
 * `pdf/<32 hex>/<uuid>/<file>.pdf` and older than `olderThanMs` (must exceed the
 * render deadline + lease TTL so in-flight attempts are never removed).
 *
 * TODO(HM-971): not scheduled yet. Hook it into a periodic, per-project job
 * (candidate: the engine's schedules runner or a Core CronJob calling an admin
 * route per project with PDF enabled), with a per-run cap. Until then orphans
 * only cost storage.
 */
export async function cleanupOrphanedPdfObjects(args: {
  projectId: string;
  bucket: string;
  registry: Pick<DocumentRegistry, "isPublished">;
  listObjects: (prefix: string, limit: number, offset: number) => Promise<Array<{ name: string; created_at?: string | Date }>>;
  deleteObject: (name: string) => Promise<void>;
  olderThanMs?: number;
  maxScan?: number;
  now?: () => number;
}): Promise<{ scanned: number; deleted: string[] }> {
  const now = args.now ?? Date.now;
  const olderThan = args.olderThanMs ?? 60 * 60 * 1000;
  const maxScan = args.maxScan ?? 1_000;
  const deleted: string[] = [];
  let scanned = 0;
  let offset = 0;
  const pageSize = 100;

  while (scanned < maxScan) {
    const page = await args.listObjects("pdf/", pageSize, offset);
    if (!page.length) break;
    let deletedInPage = 0;
    for (const object of page) {
      scanned += 1;
      if (!isAttemptObjectPath(object.name)) continue;
      const createdAt = object.created_at ? new Date(object.created_at).getTime() : NaN;
      if (!Number.isFinite(createdAt) || now() - createdAt < olderThan) continue;
      if (await args.registry.isPublished(args.projectId, args.bucket, object.name)) continue;
      await args.deleteObject(object.name);
      deleted.push(object.name);
      deletedInPage += 1;
    }
    // Deleted rows shift the listing: only advance past what is still there.
    offset += page.length - deletedInPage;
    if (page.length < pageSize) break;
  }
  return { scanned, deleted };
}
