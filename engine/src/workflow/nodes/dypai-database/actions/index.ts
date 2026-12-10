// ── Canonical (catalog-visible) operations ──────────────────────────────────
// `query`    — SQL crudo (SELECT / INSERT / UPDATE / DELETE / WITH). Power tool.
// `mutation` — declarative CRUD writes (insert / update / delete / upsert via shape).
// `semantic_search` — managed pgvector search over tables enabled by manage_table_semantics.
export * from "./query";
export * from "./mutation";
export * from "./semantic_search";

// ── Legacy operations (still functional, hidden from catalog) ───────────────
// Existing endpoints in production keep working. The dispatcher (../index.ts)
// hides these from the operation enum exposed to the agent.
export * from "./aggregate";
export * from "./copy_to";
export * from "./custom_query";
export * from "./delete";
export * from "./insert";
export * from "./select";
export * from "./update";
export * from "./upsert";
