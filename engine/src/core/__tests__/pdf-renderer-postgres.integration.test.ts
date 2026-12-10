/**
 * Real-PostgreSQL check of the PDF winner registry and the usage-ledger writer.
 * Skipped unless PDF_RENDER_TEST_DATABASE_URL points at a DISPOSABLE local
 * database named `pdf_render_test` (its `system` schema and
 * `public.organization_usage_ledger` are dropped and recreated):
 *
 *   initdb -D /tmp/pdfpg -U pdf_test --auth=trust
 *   pg_ctl -D /tmp/pdfpg -o "-p 5491 -c listen_addresses=127.0.0.1" start
 *   createdb -h 127.0.0.1 -p 5491 -U pdf_test pdf_render_test
 *   PDF_RENDER_TEST_DATABASE_URL=postgres://pdf_test@127.0.0.1:5491/pdf_render_test \
 *     bun --no-env-file test ./src/core/__tests__/pdf-renderer-postgres.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import {
  MANAGED_PDF_METRIC_CODE,
  PostgresDocumentRegistry,
  recordManagedPdfRender,
  type ManagedPdfLedgerEntry,
} from "../pdf-renderer";

const url = process.env.PDF_RENDER_TEST_DATABASE_URL;
const local = Boolean(url && /^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost)(:\d+)?\/pdf_render_test$/.test(url));

// Columns of the control-plane table the writer uses (api migrations
// 2026_04_03_aggregated_org_billing.sql + 2026_04_06_ledger_polar_sync.sql), minus FKs.
const LEDGER_DDL = `
CREATE TABLE public.organization_usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  organization_id UUID NOT NULL,
  project_id UUID,
  metric_code TEXT NOT NULL,
  quantity NUMERIC(18, 6) NOT NULL DEFAULT 0,
  quantity_unit TEXT NOT NULL DEFAULT 'seconds',
  project_class TEXT,
  usage_start_at TIMESTAMP,
  usage_end_at TIMESTAMP,
  recorded_at TIMESTAMP NOT NULL DEFAULT NOW(),
  source TEXT NOT NULL DEFAULT 'system',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  polar_sync_status TEXT
);`;

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";

describe.skipIf(!local)("pdf registry + ledger on real PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    sql = postgres(url!, { max: 10, onnotice: () => {} });
  });

  beforeEach(async () => {
    PostgresDocumentRegistry.resetEnsuredForTests();
    await sql.unsafe(`
      DROP SCHEMA IF EXISTS system CASCADE;
      CREATE SCHEMA system;
      DROP TABLE IF EXISTS public.organization_usage_ledger;
      ${LEDGER_DDL}
    `);
  });

  afterAll(async () => {
    await sql.end();
  });

  const entry = (docKey: string): ManagedPdfLedgerEntry => ({
    organizationId: ORG, projectId: PROJECT, docKey, subscriptionPlan: "pro",
    bucket: "docs", path: `pdf/${docKey}/x.pdf`, pages: 2, sizeBytes: 1234, executionId: "e1", nodeId: "make_pdf",
  });

  it("registry: creates its table lazily, keeps the first winner, honours the timeout option", async () => {
    const registry = new PostgresDocumentRegistry(sql as any);
    const projectId = `p-${crypto.randomUUID()}`; // fresh "ensured" cache entry
    const row = { projectId, docKey: "k", fingerprint: "f1", bucket: "docs", path: "a.pdf", sha256: "s", sizeBytes: 10, pages: 1, rendererVersion: "v1" };
    expect(await registry.get(projectId, "k", { timeoutMs: 2_000 })).toBeNull();
    expect((await registry.insertIfAbsent(row, { timeoutMs: 2_000 })).inserted).toBe(true);
    const second = await registry.insertIfAbsent({ ...row, fingerprint: "f2", path: "b.pdf" }, { timeoutMs: 2_000 });
    expect(second).toMatchObject({ inserted: false, winner: { path: "a.pdf", fingerprint: "f1", sizeBytes: 10, rendererVersion: "v1" } });
    expect(await registry.isPublished(projectId, "docs", "a.pdf")).toBe(true);
    expect(await registry.isPublished(projectId, "docs", "b.pdf")).toBe(false);
    const [{ timeout }] = await sql`SHOW statement_timeout`.then((rows) => rows.map((r: any) => ({ timeout: r.statement_timeout })));
    expect(timeout).toBe("0"); // SET LOCAL did not leak to the pool
  });

  it("registry: concurrent creators ⇒ exactly one winner", async () => {
    const registry = new PostgresDocumentRegistry(sql as any);
    const projectId = `p-${crypto.randomUUID()}`;
    await registry.get(projectId, "warmup");
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => registry.insertIfAbsent({
      projectId, docKey: "race", fingerprint: "f", bucket: "docs", path: `p${i}.pdf`, sha256: "s", sizeBytes: 1, pages: 1,
    })));
    expect(results.filter((r) => r.inserted)).toHaveLength(1);
    expect(new Set(results.map((r) => r.winner.path)).size).toBe(1);
  });

  it("engine role WITHOUT CREATE: missing table ⇒ PDF_UNAVAILABLE; after the platform migration it works with zero DDL", async () => {
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pdf_engine_nocreate') THEN
          CREATE ROLE pdf_engine_nocreate LOGIN;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA system TO pdf_engine_nocreate;
      REVOKE CREATE ON SCHEMA system FROM pdf_engine_nocreate;
    `);
    const engineUrl = url!.replace(/\/\/[^@]+@/, "//pdf_engine_nocreate@");
    const engine = postgres(engineUrl, { max: 2, onnotice: () => {} });
    try {
      const projectId = `p-${crypto.randomUUID()}`;
      const registry = new PostgresDocumentRegistry(engine as any);
      let error: any;
      try {
        await registry.get(projectId, "k");
      } catch (caught) {
        error = caught;
      }
      expect(error?.code).toBe("PDF_UNAVAILABLE");
      expect(error?.details?.reason).toBe("pdf_documents_missing");

      // Platform migration (api 0010_pdf_documents.sql = this file) by the owner, plus grants.
      const migration = readFileSync(new URL("../../../sql/project-migrations/20261011-pdf-documents.sql", import.meta.url), "utf8");
      await sql.unsafe(migration);
      await sql.unsafe("GRANT SELECT, INSERT ON system.pdf_documents TO pdf_engine_nocreate");

      const row = { projectId, docKey: "k", fingerprint: "f", bucket: "docs", path: "a.pdf", sha256: "s", sizeBytes: 1, pages: 1 };
      expect((await registry.insertIfAbsent(row, { timeoutMs: 2_000 })).inserted).toBe(true);
      expect((await registry.get(projectId, "k"))?.path).toBe("a.pdf");
    } finally {
      await engine.end();
    }
  });

  it("engine role WITH CREATE on a project without the table ⇒ creates it (legacy path)", async () => {
    const registry = new PostgresDocumentRegistry(sql as any);
    expect(await registry.get(`p-${crypto.randomUUID()}`, "k")).toBeNull();
    const [exists] = await sql`SELECT to_regclass('system.pdf_documents') AS relation`;
    expect(exists.relation).toBe("system.pdf_documents");
  });

  it("ledger: one row per document, idempotent on retry and under concurrency", async () => {
    expect(await recordManagedPdfRender(sql as any, entry("doc-a"))).toEqual({ inserted: true });
    expect(await recordManagedPdfRender(sql as any, entry("doc-a"))).toEqual({ inserted: false });
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => recordManagedPdfRender(sql as any, entry("doc-b"))));
    expect(concurrent.filter((r) => r.inserted)).toHaveLength(1);
    expect((await recordManagedPdfRender(sql as any, entry("doc-c"))).inserted).toBe(true);

    const rows = await sql`
      SELECT metric_code, quantity::int AS quantity, quantity_unit, project_class, source, polar_sync_status, metadata
      FROM public.organization_usage_ledger ORDER BY id
    `;
    expect(rows.map((r: any) => r.metadata.doc_key)).toEqual(["doc-a", "doc-b", "doc-c"]);
    expect(rows[0]).toMatchObject({
      metric_code: MANAGED_PDF_METRIC_CODE, quantity: 1, quantity_unit: "document", project_class: "pro",
      source: "engine_managed_pdf", polar_sync_status: "synced",
    });
    expect(rows[0].metadata).toMatchObject({ bucket: "docs", pages: 2, size_bytes: 1234, execution_id: "e1", node_id: "make_pdf" });
  });

  it("ledger: a failed write is recovered by the next call with the same document", async () => {
    await sql`ALTER TABLE public.organization_usage_ledger RENAME TO organization_usage_ledger_off`;
    await expect(recordManagedPdfRender(sql as any, entry("doc-r"))).rejects.toThrow();
    await sql`ALTER TABLE public.organization_usage_ledger_off RENAME TO organization_usage_ledger`;
    expect((await recordManagedPdfRender(sql as any, entry("doc-r"))).inserted).toBe(true);
    expect((await recordManagedPdfRender(sql as any, entry("doc-r"))).inserted).toBe(false);
  });
});
