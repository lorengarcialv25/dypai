-- PROJECT database migration. Never run against the control-plane database.
-- HM-971: winner registry for dypai.pdf.renderHtml (one row per document key).
-- The engine also applies this DDL lazily on first use (PostgresDocumentRegistry);
-- the Core project initializer should include it for new project databases.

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
