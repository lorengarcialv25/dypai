/**
 * `pdf_render` pipeline (HM-969 + HM-970 + HM-971):
 *
 *   1. verified tenant + flag/org allowlist         → PDF_DISABLED
 *   2. input validation (pure, before any I/O)      → PDF_INPUT_* / PDF_REQUIRED_MISSING
 *   3. output bucket must exist and be private      → PDF_INPUT_INVALID
 *   4. admission: org + global slot (lease)         → PDF_BUSY / PDF_UNAVAILABLE
 *   5. download + hash assets                       → PDF_ASSET_ERROR
 *   6. fingerprint; per-document lock (lease)
 *   7. winner already registered? same fp → reuse; different fp → PDF_DOCUMENT_CONFLICT
 *   8. render (one retry on 503/refused)            → PDF_TEMPLATE_* / PDF_OUTPUT_TOO_LARGE / …
 *   9. upload to an immutable per-attempt object
 *  10. register winner (ON CONFLICT DO NOTHING); lost the race → reuse or conflict
 *  11. onDocumentPublished hook (ledger, HM-972)
 *  finally: release lock and admission (idempotent, bounded wait), also any lease
 *           that is granted only after the operation already gave up
 *
 * Every step shares one 25 s deadline combined with the workflow abort signal.
 * External waits run inside `yieldWorkWhile` so the node does not hold a work
 * slot while it waits on Redis, storage or the renderer.
 */

import { randomUUID } from "node:crypto";
import { logger } from "../../../core/logger";
import { requestConfigStorage, requestProjectIdStorage } from "../../../core/db";
import { isPoolMode } from "../../../core/pool-mode";
import { getSettings } from "../../../core/config";
import { yieldWorkWhile } from "../../../core/work-slot";
import {
  PdfRenderError,
  pdfErrors,
} from "../../../core/pdf-renderer/errors";
import { isOrgAllowed, isRendererConfigured, loadPdfRendererConfig, type PdfRendererConfig } from "../../../core/pdf-renderer/config";
import { PdfOperation, PDF_DEADLINE_MS } from "../../../core/pdf-renderer/operation";
import { acquirePdfAdmission, RedisAdmissionStore, type AdmissionStore } from "../../../core/pdf-renderer/admission";
import { acquireDocumentLock, documentLockKey, RedisDocumentLockStore, type DocumentLockStore } from "../../../core/pdf-renderer/lock";
import {
  attemptObjectPath,
  computeDocKey,
  computeFingerprint,
  PostgresDocumentRegistry,
  type DocumentRegistry,
  type PdfDocumentRecord,
} from "../../../core/pdf-renderer/documents";
import { buildRendererOptions, PdfRendererClient } from "../../../core/pdf-renderer/client";
import type { LeaseHandle } from "../../../core/pdf-renderer/lease";
import { getPdfLedgerDb, recordManagedPdfRender } from "../../../core/pdf-renderer/ledger";
import type { NodeExecutionContext } from "../types";
import { parsePdfRenderInput } from "./validation";
import { assertPrivateOutputBucket, downloadAssets, uploadAttempt, type PdfStoragePort } from "./storage";

/** How long the error path waits for lease releases before returning (they continue in background). */
const RELEASE_WAIT_MS = 250;
/** Time kept back from the renderer for upload + registration + signed URL. */
export const POST_RENDER_RESERVE_MS = 3_000;
/** Do not take a slot if less than this would be left to render and publish. */
const MIN_REMAINING_AFTER_ADMISSION_MS = 6_000;

export interface PdfTenant {
  projectId: string;
  organizationId: string;
}

export interface PdfPublishedEvent {
  projectId: string;
  organizationId: string;
  docKey: string;
  bucket: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  pages: number;
  reused: boolean;
  executionId: string | null;
  workflowId: string | null;
  endpointName: string | null;
  nodeId: string;
}

export interface PdfRenderDeps {
  config: () => PdfRendererConfig;
  resolveTenant: () => PdfTenant;
  storage: (ctx: NodeExecutionContext) => PdfStoragePort;
  admission: AdmissionStore;
  locks: DocumentLockStore;
  registry: (ctx: NodeExecutionContext) => DocumentRegistry;
  renderer: (config: PdfRendererConfig) => PdfRendererClient;
  /**
   * Wrap an external wait (default: `yieldWorkWhile`, which releases the work
   * slot while waiting). It must resume within `deadlineAt` / `signal`.
   */
  external: <T>(fn: () => Promise<T>, options: { signal: AbortSignal; deadlineAt: number }) => Promise<T>;
  /**
   * Meter the published document (HM-972: `managed_pdf_renders` ledger row).
   * Called for fresh AND reused results; the writer is idempotent per
   * (project, doc_key), so a reuse never adds a row but does recover a row whose
   * write failed after the upload. Throwing fails the node (retryable); the
   * winner is already registered, so the retry reuses it and meters again.
   */
  onDocumentPublished?: (event: PdfPublishedEvent, options: { timeoutMs: number }) => Promise<void>;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
  /** Lease renewal cadence override (tests). */
  renewEveryMs?: number;
}

/**
 * Project and organization come ONLY from the verified per-request config
 * (seeded by the project middleware / runtime from the control plane), never
 * from workflow input. In pool mode without that context we fail closed. A
 * dedicated engine has no organization in its config, so PDF is refused there
 * until the rollout decides how to allowlist dedicated projects.
 */
export function resolveVerifiedTenant(): PdfTenant {
  const config = requestConfigStorage.getStore();
  const requestProjectId = requestProjectIdStorage.getStore();
  const projectId = String(config?.project_id ?? "").trim();
  const organizationId = String(config?.organization_id ?? "").trim();
  if (!projectId || !organizationId) {
    if (isPoolMode()) logger.warn("[pdf] refused: no verified project context in pool mode");
    throw pdfErrors.disabled();
  }
  if (requestProjectId && requestProjectId !== projectId) {
    logger.error("[pdf] refused: request project does not match the verified project config");
    throw pdfErrors.disabled();
  }
  if (!isPoolMode() && getSettings().PROJECT_ID !== projectId) throw pdfErrors.disabled();
  return { projectId, organizationId };
}

export function defaultPdfRenderDeps(): PdfRenderDeps {
  return {
    config: () => loadPdfRendererConfig(),
    resolveTenant: resolveVerifiedTenant,
    storage: (ctx) => {
      // Lazy: avoids loading storage (and its DB client) when the node is refused early.
      const { StorageClient } = require("../../../core/storage") as typeof import("../../../core/storage");
      return new StorageClient(undefined, ctx.context.currentUser);
    },
    admission: new RedisAdmissionStore(),
    locks: new RedisDocumentLockStore(),
    registry: (ctx) => new PostgresDocumentRegistry(ctx.sql),
    renderer: (config) => new PdfRendererClient({ url: config.url, token: config.token, expectedVersion: config.rendererVersion }),
    external: (fn, options) => yieldWorkWhile(fn, options),
    onDocumentPublished: recordPublishedInLedger,
  };
}

/** Default HM-972 hook: control-plane usage ledger, idempotent per document. */
export async function recordPublishedInLedger(event: PdfPublishedEvent, options: { timeoutMs: number }): Promise<void> {
  const db = getPdfLedgerDb();
  if (!db) {
    logger.warn("[pdf] CONFIG_DATABASE_URL missing; cannot record PDF usage");
    return;
  }
  await recordManagedPdfRender(db, {
    organizationId: event.organizationId,
    projectId: event.projectId,
    docKey: event.docKey,
    subscriptionPlan: requestConfigStorage.getStore()?.subscription_plan || "free",
    bucket: event.bucket,
    path: event.path,
    pages: event.pages,
    sizeBytes: event.sizeBytes,
    executionId: event.executionId,
    workflowId: event.workflowId,
    endpointName: event.endpointName,
    nodeId: event.nodeId,
  }, options);
}

export interface PdfRenderOutput {
  ok: true;
  bucket: string;
  path: string;
  filename: string;
  size_bytes: number;
  pages: number;
  sha256: string;
  reused: boolean;
  signed_url?: string;
}

function filenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

const conflict = () => new PdfRenderError(
  "PDF_DOCUMENT_CONFLICT",
  "A different PDF was already generated for this document key. Use another 'document_key' (or none) for different content.",
);

export async function runPdfRender(ctx: NodeExecutionContext, deps: PdfRenderDeps): Promise<PdfRenderOutput> {
  // 1. Tenant + rollout gate. Nothing else runs for a disabled org.
  const tenant = deps.resolveTenant();
  const config = deps.config();
  if (!config.enabled || !isOrgAllowed(config, tenant.organizationId)) throw pdfErrors.disabled();
  if (!isRendererConfigured(config)) {
    logger.error("[pdf] PDF_RENDER_ENABLED but PDF_RENDERER_URL/PDF_RENDERER_TOKEN are not usable");
    throw pdfErrors.unavailable("misconfigured");
  }

  // 2. Validation (pure).
  const input = parsePdfRenderInput(ctx.input ?? {});
  const stepId = String(ctx.step?.id ?? "").trim();
  const executionId = String(ctx.context?.currentUser?.execution_id ?? "").trim();
  if (!stepId || (!input.documentKey && !executionId)) {
    logger.error("[pdf] refused: missing step id or execution id for the document key");
    throw pdfErrors.unavailable("identity");
  }
  const docKey = computeDocKey({
    projectId: tenant.projectId,
    documentKey: input.documentKey,
    executionId,
    stepId,
  });

  const op = new PdfOperation(ctx.abortSignal, deps.deadlineMs ?? PDF_DEADLINE_MS);
  const storage = deps.storage(ctx);
  const registry = deps.registry(ctx);
  const startedAt = Date.now();
  // Every lease ever granted to this run, including ones granted after we gave up.
  const leases: LeaseHandle[] = [];
  let finished = false;
  let attemptPath: string | null = null;
  // Who owns our attempt object once registration was tried:
  //   "none"    → never offered to the registry: garbage, delete it;
  //   "ours"    → we are the registered winner: never delete;
  //   "theirs"  → a different object won: ours is garbage, delete it;
  //   "unknown" → the insert outcome is uncertain: keep it (cleanup job decides).
  let ownership: "none" | "ours" | "theirs" | "unknown" = "none";

  /**
   * External wait bounded by the deadline even if it ignores signals (I3). The
   * work-slot resume after the wait is bounded by the same deadline and signal.
   */
  const wait = <T>(fn: () => Promise<T>): Promise<T> =>
    deps.external(() => op.race(fn()), { signal: op.signal, deadlineAt: op.deadlineAt });
  /**
   * Acquire a lease (admission slot / document lock). If Redis grants it after
   * `op.race` already gave up — or after this run finished — it is released by
   * its own token right away instead of lingering until its TTL (N3). The
   * handler is attached before the race's, so no ordering leaves it unowned.
   */
  const acquireLease = <H extends LeaseHandle>(start: () => Promise<H>): Promise<H> => wait(() => {
    const pending = start();
    pending.then((handle) => {
      leases.push(handle);
      if (finished || op.signal.aborted) void handle.release();
    }, () => {});
    return pending;
  });
  /** What is left of the budget, for server-side timeouts (SQL). */
  const remaining = () => Math.max(1, op.remainingMs());

  const finish = async (winner: PdfDocumentRecord, reused: boolean): Promise<PdfRenderOutput> => {
    const hook = deps.onDocumentPublished;
    if (hook) {
      await wait(() => hook({
        projectId: tenant.projectId,
        organizationId: tenant.organizationId,
        docKey,
        bucket: winner.bucket,
        path: winner.path,
        sha256: winner.sha256,
        sizeBytes: winner.sizeBytes,
        pages: winner.pages,
        reused,
        executionId: executionId || null,
        workflowId: ctx.context?.currentUser?.workflow_id ?? null,
        endpointName: ctx.context?.currentUser?.endpoint_name ?? null,
        nodeId: stepId,
      }, { timeoutMs: remaining() }));
    }
    const output: PdfRenderOutput = {
      ok: true,
      bucket: winner.bucket,
      path: winner.path,
      filename: filenameOf(winner.path),
      size_bytes: winner.sizeBytes,
      pages: winner.pages,
      sha256: winner.sha256,
      reused,
    };
    if (input.signedUrl) {
      const signed = await wait(() => storage.signDownload(winner.bucket, winner.path, 15, false));
      if (typeof signed?.signed_url !== "string") throw pdfErrors.unavailable("storage");
      output.signed_url = signed.signed_url;
    }
    // Never report success after the deadline or a lost lease.
    op.throwIfAborted();
    return output;
  };

  try {
    // 3. Output bucket must be private.
    await wait(() => assertPrivateOutputBucket(storage, input.outputBucket));

    // 4. Admission (org + global), lease linked to the operation.
    const reservation = await acquireLease(() => acquirePdfAdmission(deps.admission, {
      orgId: tenant.organizationId,
      op,
      settings: { ...config, renewEveryMs: deps.renewEveryMs },
      minRemainingMs: MIN_REMAINING_AFTER_ADMISSION_MS,
    }));
    op.link(reservation.signal, "lease_lost");

    // 5. Assets.
    const assets = await wait(() => downloadAssets({
      storage, assets: input.assets, op, fetchImpl: deps.fetchImpl,
    }));

    // 6. Fingerprint (includes the configured effective renderer version) + lock.
    const options = buildRendererOptions(input.options);
    const fingerprint = computeFingerprint({
      template: input.template,
      header: input.header,
      footer: input.footer,
      data: input.data,
      options: options as unknown as Record<string, unknown>,
      rendererVersion: config.rendererVersion,
      assets: assets.map((asset) => ({ name: asset.name, sha256: asset.sha256 })),
    });
    const lock = await acquireLease(() => acquireDocumentLock(deps.locks, {
      key: documentLockKey(tenant.projectId, docKey),
      token: randomUUID(),
      op,
      waitMs: config.admissionWaitMs,
      ttlMs: config.leaseTtlMs,
      renewEveryMs: deps.renewEveryMs,
      minRemainingMs: POST_RENDER_RESERVE_MS,
    }));
    op.link(lock.signal, "lease_lost");

    // 7. Existing winner?
    const existing = await wait(() => registry.get(tenant.projectId, docKey, { timeoutMs: remaining() }));
    op.throwIfAborted();
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw conflict();
      return await finish(existing, true);
    }

    // 8. Render.
    const rendered = await wait(() => deps.renderer(config).render({
      template: input.template,
      header: input.header,
      footer: input.footer,
      data: input.data,
      options,
      assets: assets.map((asset) => ({ name: asset.name, bytes: asset.bytes })),
    }, { op, reserveAfterMs: POST_RENDER_RESERVE_MS }));
    op.throwIfAborted();

    // 9. Immutable per-attempt object.
    const attemptId = randomUUID();
    const path = attemptObjectPath(docKey, attemptId, input.filename);
    attemptPath = path;
    await wait(() => uploadAttempt({
      storage,
      bucket: input.outputBucket,
      prefix: path.slice(0, path.lastIndexOf("/")),
      filename: input.filename,
      pdf: rendered.pdf,
      op,
      fetchImpl: deps.fetchImpl,
    }));
    // A creator that lost its lease (or its time) stops here and never publishes.
    op.throwIfAborted();

    // 10. Fix the winner. From here on a failure leaves the outcome uncertain.
    ownership = "unknown";
    let registration: { inserted: boolean; winner: PdfDocumentRecord };
    try {
      registration = await wait(() => registry.insertIfAbsent({
        projectId: tenant.projectId,
        docKey,
        fingerprint,
        bucket: input.outputBucket,
        path,
        sha256: rendered.sha256,
        sizeBytes: rendered.pdf.byteLength,
        pages: rendered.pages,
        rendererVersion: rendered.rendererVersion,
      }, { timeoutMs: remaining() }));
    } catch (error) {
      // Out of time (or lease): do not reconcile synchronously. Ownership stays
      // "unknown", the object is kept and the cleanup job decides later (N4).
      if (op.signal.aborted) throw error;
      // Budget left: re-read within it. Committed but the answer was lost ⇒ we ARE the winner.
      const settled = await settleOwnership(() => wait(() => registry.get(tenant.projectId, docKey, { timeoutMs: remaining() })), input.outputBucket, path);
      ownership = settled.ownership;
      if (settled.ownership === "ours" && settled.winner && !op.signal.aborted) return await finish(settled.winner, false);
      throw error;
    }
    const { inserted, winner } = registration;
    ownership = winner.path === path && winner.bucket === input.outputBucket ? "ours" : "theirs";
    if (!inserted && winner.fingerprint !== fingerprint) throw conflict();

    logger.info(`[pdf] ${inserted ? "rendered" : "reused after race"} project=${tenant.projectId} pages=${rendered.pages} bytes=${rendered.pdf.byteLength} ms=${Date.now() - startedAt}`);
    return await finish(winner, !inserted);
  } catch (error) {
    const translated = op.translate(error);
    if (!(error instanceof PdfRenderError) && !op.signal.aborted) {
      logger.warn(`[pdf] failed: ${(error as any)?.message ?? error}`);
    }
    const code = (translated as PdfRenderError)?.code ?? "CANCELLED";
    logger.info(`[pdf] attempt failed code=${code} project=${tenant.projectId} ms=${Date.now() - startedAt}`);
    throw translated;
  } finally {
    // Delete our attempt object only when it is certainly not the winner (B1).
    if (attemptPath && (ownership === "none" || ownership === "theirs")) {
      const orphan = attemptPath;
      void storage.deleteObject(input.outputBucket, orphan).catch(() => {
        // Left for cleanupOrphanedPdfObjects.
      });
    }
    finished = true;
    // Releases are bounded Redis calls; do not let them delay the result past a
    // short grace — they keep running in the background (TTL frees them anyway).
    const releases = leases.slice().reverse().map((lease) => lease.release());
    await Promise.race([Promise.all(releases), new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT_MS))]);
    op.dispose();
  }
}

/**
 * After an insert whose outcome is unknown and while budget remains, re-read the
 * registry (bounded by that budget). Only a winner with ANOTHER object proves
 * ours is garbage. An absent row is not proof (the insert may still be
 * committing), so it stays "unknown".
 */
async function settleOwnership(
  read: () => Promise<PdfDocumentRecord | null>,
  bucket: string,
  path: string,
): Promise<{ ownership: "ours" | "theirs" | "unknown"; winner?: PdfDocumentRecord }> {
  try {
    const winner = await read();
    if (!winner) return { ownership: "unknown" };
    return { ownership: winner.path === path && winner.bucket === bucket ? "ours" : "theirs", winner };
  } catch (error: any) {
    logger.warn(`[pdf] could not confirm document ownership after a failed insert: ${error?.message ?? error}`);
    return { ownership: "unknown" };
  }
}
