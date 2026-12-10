import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { resendApi } from "../_shared/resend-connector";
import { getSettings } from "../../../core/config";
import { requestConfigStorage } from "../../../core/db";
import { currentProjectId } from "../../../core/current-project";
import { SEND_REDIS_OP_TIMEOUT_MS, emailQuotaManager } from "../../../core/emailQuota";
import { userLogEmail } from "../../../core/userLog";
import { recordManagedEmailSend } from "./billing";
import { MAX_ATTACHMENTS, prepareAttachments } from "./attachments";
import { MAX_IDEMPOTENCY_KEY_LENGTH, computeSendKey, isDefinitiveRejection } from "./send-identity";
import type { ConnectorResponse } from "../../connector-runtime";
import { isSmtpMailTransport, sendSmtpMail, smtpFromHeader } from "../../../core/mail-transport";

/** Whole budget for the provider call, retries included. */
const SEND_DEADLINE_MS = 60_000;
/** The per-identity send lock outlives the provider call it protects. */
const SEND_LOCK_TTL_MS = SEND_DEADLINE_MS + 15_000;
/** How long a concurrent attempt with the same identity waits for the lock (mutable for tests). */
export const dypaiMailTiming = {
  sendLockWaitMs: 5_000,
  /** Budget for each Redis command on the send path (lock, reservation, marks). */
  redisOpTimeoutMs: SEND_REDIS_OP_TIMEOUT_MS,
};

const NOT_CONFIRMED_MESSAGE =
  "DYPAI Mail could not confirm this send right now, so nothing was sent. Please retry in a moment.";

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Strip CR/LF and angle brackets from user-supplied header pieces (display
 * name, reply-to). The `from` address itself is NEVER user-controlled — it is
 * always the platform sender — so users cannot spoof arbitrary domains, and a
 * crafted display name cannot inject extra email headers.
 */
function sanitizeHeaderValue(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n<>]/g, " ").trim();
}

function splitEmails(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

/**
 * Turn an app slug into a safe email local-part. The frontend_slug is already
 * DNS-safe (lowercase + hyphens) so this is mostly defensive: keep only valid
 * local-part chars and trim leading/trailing dots or dashes.
 */
function sanitizeLocalPart(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
}

// ─── Node Definition ─────────────────────────────────────────────

export const DypaiMailNode = defineNode({
  type: "dypai_mail",
  displayName: "DYPAI Mail",
  // Intentionally provider-agnostic: users never see (or configure) the
  // underlying email infrastructure. No credential required.
  description: "Send transactional email straight from DYPAI — no setup or API keys needed. Subject to your plan's monthly email limit.",
  icon: "lucide:mail",
  version: "1.0.0",
  category: "Communication",

  parameters: [
    {
      name: "to",
      displayName: "To",
      type: "string",
      required: true,
      placeholder: "user@example.com",
      description: "Recipient email(s). Comma-separated for multiple.",
      visibility: "both",
    },
    {
      name: "subject",
      displayName: "Subject",
      type: "string",
      required: true,
      placeholder: "Welcome!",
      visibility: "both",
    },
    {
      name: "body_type",
      displayName: "Body Type",
      type: "options",
      default: "html",
      options: [
        { name: "HTML", value: "html" },
        { name: "Plain Text", value: "text" },
      ],
      visibility: "both",
    },
    {
      name: "html",
      displayName: "HTML Body",
      type: "string",
      typeOptions: { widget: "code_editor", language: "html", rows: 10 },
      displayOptions: { show: { body_type: ["html"] } },
      visibility: "both",
    },
    {
      name: "text",
      displayName: "Text Body",
      type: "string",
      typeOptions: { rows: 5 },
      displayOptions: { show: { body_type: ["text"] } },
      visibility: "both",
    },
    {
      name: "from_name",
      displayName: "Sender Name",
      type: "string",
      placeholder: "My App",
      description: "Display name shown as the sender. The email address is managed by DYPAI.",
      visibility: "both",
    },
    {
      name: "reply_to",
      displayName: "Reply-To",
      type: "string",
      placeholder: "support@yourbrand.com",
      description: "Where replies should go. Comma-separated for multiple.",
      visibility: "both",
    },
    {
      name: "cc",
      displayName: "CC",
      type: "string",
      placeholder: "cc@example.com",
      description: "CC recipients. Comma-separated.",
      visibility: "both",
    },
    {
      name: "bcc",
      displayName: "BCC",
      type: "string",
      placeholder: "bcc@example.com",
      description: "BCC recipients. Comma-separated.",
      visibility: "both",
    },
    {
      name: "attachments",
      displayName: "Attachments",
      type: "json",
      typeOptions: { widget: "json_editor" },
      description:
        `Array (max ${MAX_ATTACHMENTS}) of attachments. Each item is either { filename, content, content_type? } with content as base64, ` +
        "or a file from this project's storage: { storage: { bucket, path }, filename? } — you can pass the output of a PDF step directly as `storage`. " +
        "Remote URLs ({ path: 'https://…' }) are not accepted. Attachments (base64) plus body are limited to 35 MB.",
      placeholder: '[{ "storage": { "bucket": "invoices", "path": "pdf/…/invoice.pdf" } }]',
      visibility: "both",
    },
    {
      // Internal, undocumented in v1: not part of the dypai.email authoring
      // contract (the engine's workflow-core 0.2.5 would reject it on the IR
      // path). Without it the send identity is the execution id.
      name: "idempotency_key",
      displayName: "Idempotency Key",
      type: "string",
      description: `Internal. Stable send identity (max ${MAX_IDEMPOTENCY_KEY_LENGTH} characters); defaults to the execution.`,
      visibility: "internal",
    },
  ],

  // No `credentials` field — this is a managed node.

  output_schema: {
    type: "object",
    properties: {
      ok: { type: "boolean" },
      id: { type: "string" },
      messageId: { type: "string" },
    },
  },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { body_type, html, text } = params;
    const hasPlaceholder = (v: any) => typeof v === "string" && v.includes("${");

    if (body_type === "text") {
      if (!text && !hasPlaceholder(text)) {
        issues.push({ error: "parameter_missing", detail: "'Text Body' is required when body_type=text." });
      }
    } else {
      if (!html && !hasPlaceholder(html)) {
        issues.push({ error: "parameter_missing", detail: "'HTML Body' is required when body_type=html." });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const {
      to, subject, body_type, html, text, from_name, reply_to, cc, bcc, attachments, idempotency_key,
    } = ctx.input;

    if (!subject) throw new Error("Subject is required.");
    // Parse + validate recipients BEFORE reserving quota, so a malformed/empty
    // "To" never burns a quota slot.
    const recipients = splitEmails(to);
    if (recipients.length === 0) throw new Error("At least one recipient (To) is required.");

    const explicitIdentity = idempotency_key === undefined || idempotency_key === null
      ? ""
      : String(idempotency_key).trim();
    if (explicitIdentity.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new Error(`Idempotency key is too long (max ${MAX_IDEMPOTENCY_KEY_LENGTH} characters).`);
    }

    // Self-host (MAIL_TRANSPORT=smtp): the machine's own SMTP server instead
    // of the platform's Resend account; no control-plane metering.
    const smtpMode = isSmtpMailTransport();
    const apiKey = getSettings().RESEND_API_KEY;
    if (!apiKey && !smtpMode) throw new Error("DYPAI Mail is not available right now. Please try again later.");

    const config = requestConfigStorage.getStore();
    const projectId = currentProjectId();

    // Platform sender — the address is NEVER user-controlled. The local-part is
    // the app's assigned slug, so each app sends from {slug}@mail.dypai.ai on the
    // shared verified domain (per-app identity without per-app DNS). The display
    // name defaults to the app's name. Both fall back gracefully when missing
    // (dedicated mode / uncached config): default sender + "DYPAI".
    const defaultFrom = getSettings().DYPAI_MAIL_FROM_ADDRESS; // e.g. noreply@mail.dypai.ai
    const domain = defaultFrom.includes("@") ? defaultFrom.split("@")[1] : defaultFrom;
    const slug = sanitizeLocalPart(config?.frontend_slug);
    const fromAddress = slug ? `${slug}@${domain}` : defaultFrom;
    const senderName =
      sanitizeHeaderValue(from_name) || sanitizeHeaderValue(config?.project_name) || "DYPAI";
    const from = smtpMode ? smtpFromHeader(senderName) : `${senderName} <${fromAddress}>`;

    // Build the Resend payload. `from` is forced; only display name + reply-to
    // are user-influenced (and sanitized above).
    const body: Record<string, any> = { from, to: recipients, subject };
    if (body_type === "text") body.text = text || "";
    else body.html = html || "";

    const replyTo = splitEmails(reply_to);
    if (replyTo.length > 0) body.reply_to = replyTo;
    const ccList = splitEmails(cc);
    if (ccList.length > 0) body.cc = ccList;
    const bccList = splitEmails(bcc);
    if (bccList.length > 0) body.bcc = bccList;

    // Validate and load every attachment BEFORE touching the quota: a missing
    // file, a remote URL or an oversized email must never burn a send.
    const bodyBytes = Buffer.byteLength(String(body.html ?? body.text ?? ""), "utf8");
    const preparedAttachments = await prepareAttachments(attachments, {
      bodyBytes,
      abortSignal: ctx.abortSignal,
      currentUser: ctx.context.currentUser,
    });
    if (preparedAttachments) body.attachments = preparedAttachments;

    // Idempotent identity of this send: same project + same stable identity +
    // same step ⇒ same key. Two different email steps sending the same PDF
    // never collide (different step id).
    const stableIdentity =
      explicitIdentity || ctx.context.currentUser?.execution_id || crypto.randomUUID();
    const stepId = ctx.step?.id || "dypai_mail";
    const sendKey = computeSendKey(projectId, String(stableIdentity), stepId);

    // One attempt at a time per identity: reservation, provider call and its
    // compensation happen under a per-key lock, so a rejected attempt can
    // never undo the reservation of a concurrent one that sent. An attempt
    // that cannot get the lock in time fails retryably WITHOUT calling the
    // provider or touching the quota.
    const redisOps = { opTimeoutMs: dypaiMailTiming.redisOpTimeoutMs };
    const lock = await emailQuotaManager.acquireSendLock(sendKey, {
      ttlMs: SEND_LOCK_TTL_MS,
      waitMs: dypaiMailTiming.sendLockWaitMs,
      abortSignal: ctx.abortSignal,
      ...redisOps,
    });
    if (lock.status === "busy") {
      throw new Error("DYPAI Mail: this same email is already being sent by another attempt. Retry in a moment.");
    }
    if (lock.status === "timeout" || lock.status === "aborted") {
      // Lock not confirmed in time: never call the provider without it.
      throw new Error(NOT_CONFIRMED_MESSAGE);
    }

    // Whoever ends up responsible for unlocking. A reservation whose answer
    // arrives late takes it over (it must undo that reservation first).
    let lockOwnedHere = lock.status === "acquired";
    let quota: Awaited<ReturnType<typeof emailQuotaManager.reserveForSend>>;
    let result: any;
    try {
      // Quota gate (managed, per plan). Org-scoped: all the org's projects
      // share one monthly allowance. Falls back to the project id in dedicated
      // mode. The reservation is bound to the send key atomically: a retry of
      // a send that already holds a slot reuses it (allowed even if the quota
      // ran out in between).
      const limit = config?.email_monthly_limit ?? 0;
      const quotaScopeId = config?.organization_id || projectId;
      quota = await emailQuotaManager.reserveForSend(quotaScopeId, limit, sendKey, {
        ...redisOps,
        abortSignal: ctx.abortSignal,
        lockToken: lock.status === "acquired" ? lock.token : undefined,
      });
      if (quota.unconfirmed) {
        lockOwnedHere = false; // handed over to the late-answer cleanup
        throw new Error(NOT_CONFIRMED_MESSAGE);
      }
      if (!quota.allowed) {
        userLogEmail.quotaExceeded(quota.limit);
        throw new Error(
          `Monthly email limit reached (${quota.limit} on this plan). Upgrade your plan or connect your own email credential to keep sending.`,
        );
      }

      try {
        result = smtpMode
          ? await sendSmtpMail({
              from: body.from, to: body.to, subject: body.subject, html: body.html, text: body.text,
              cc: body.cc, bcc: body.bcc, replyTo: body.reply_to, attachments: body.attachments,
            })
          : await resendApi(apiKey!, "POST", "/emails", body, "DYPAI Mail error", {
              headers: { "Idempotency-Key": sendKey },
              abortSignal: ctx.abortSignal,
              deadlineMs: SEND_DEADLINE_MS,
              describeError: describeIdempotencyConflict,
            });
      } catch (error: any) {
        // Give the slot back ONLY when the provider definitively refused
        // without sending, only if this attempt made the reservation, and
        // only while it still holds the lock and the marker is not `sent`
        // (checked atomically in Redis). On an ambiguous outcome (timeout,
        // network, 5xx) the email may have gone out: keep the reservation so
        // a retry with the same key reuses it and gets the stored answer.
        if (lock.status === "acquired" && !quota.reused && quota.tracked && isDefinitiveRejection(error)) {
          await emailQuotaManager.releaseForSend(quotaScopeId, sendKey, lock.token, redisOps);
        }
        userLogEmail.sendFailed(error?.message || String(error));
        throw error;
      }

      // Accepted by the provider: the reservation becomes final. Bounded
      // best-effort — it can never keep an accepted email from being metered
      // and returned.
      if (quota.tracked) await emailQuotaManager.markSendSent(sendKey, String(result?.id ?? ""), redisOps);
    } finally {
      if (lockOwnedHere && lock.status === "acquired") {
        await emailQuotaManager.releaseSendLock(sendKey, lock.token, redisOps);
      }
    }

    // Best-effort durable metering for the dashboard widget + billing. The
    // writer deduplicates by the provider's message id in Postgres: a retry
    // answered with the stored response (same id) never adds a second row,
    // with or without Redis, while a genuinely new delivery (new id) does.
    if (!smtpMode) await recordManagedEmailSend({
      organizationId: config?.organization_id || "",
      projectId,
      subscriptionPlan: config?.subscription_plan || "free",
      recipients: recipients.length,
      ctx,
      sendKey,
      providerMessageId: typeof result?.id === "string" ? result.id : undefined,
    });

    userLogEmail.sent(recipients.length, quota.current, quota.limit);

    // Stable output shape. `id` keeps the templates working (ref.step(…, "id"));
    // `messageId`/`ok` match the canonical email.send contract; `raw` is the
    // full provider response for anyone who needs it.
    return { ok: true, id: result?.id, messageId: result?.id, raw: result };
  },
});

/**
 * Resend answers 409 when an Idempotency-Key is reused with a different
 * payload, or while the first request with that key is still in flight.
 */
function describeIdempotencyConflict(res: ConnectorResponse): string | null {
  if (res.status !== 409) return null;
  const name = res.body && typeof res.body === "object" ? String(res.body.name || "") : "";
  if (name === "concurrent_idempotent_requests") {
    return "DYPAI Mail error (409): this same email is already being sent by another attempt. Wait a moment and retry.";
  }
  return (
    "DYPAI Mail error (409): an email with this identity was already sent in the last 24 hours with different content " +
    "(recipients, subject, body or attachments). Keep the content identical when retrying."
  );
}
