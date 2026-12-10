import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import { requestConfigStorage } from "../core/db";
import { verifyStandardWebhook } from "../core/standard-webhooks";
import { isSmtpMailTransport, sendSmtpMail, smtpFromHeader } from "../core/mail-transport";

const hooks = new Hono();
const settings = getSettings();

/**
 * Guarda de `/_hooks`, cerrada por defecto.
 *
 * Estas rutas existen para GoTrue, que las llama por loopback dentro del mismo pod.
 * Pero el listener del engine es también el público (`*.dypai.dev` → pool engine, y
 * el gateway por proyecto hace proxy al mismo puerto), así que «viene de localhost»
 * no demuestra nada: solo lo demuestra una firma.
 *
 * A diferencia de `internal-cf-rpc.ts:58`, que comprueba su secreto SOLO si está
 * configurado porque debajo hay un token por proyecto que autentica de verdad, aquí
 * no hay nada debajo — así que un secreto sin configurar tiene que significar
 * cerrado, no abierto.
 *
 * Se responde 404 y no 401: un 401 confirma que la ruta existe e invita a sondearla,
 * y no hay ningún llamante legítimo al que confundir.
 *
 * El secreto se resuelve por petición (no se captura al importar el módulo) para que
 * los tests puedan construir la guarda sin `mock.module` — que en bun es global y
 * contamina otros ficheros de test.
 */
export function createHooksGuard(resolveSecret: () => string): MiddlewareHandler {
  return async (c, next) => {
    const secret = resolveSecret();
    if (!secret) return c.json({ error: "Not Found" }, 404);

    const ok = await verifyStandardWebhook({
      secret,
      rawBody: await c.req.text(),
      webhookId: c.req.header("webhook-id") ?? "",
      timestamp: c.req.header("webhook-timestamp") ?? "",
      signature: c.req.header("webhook-signature") ?? "",
      nowSeconds: Math.floor(Date.now() / 1000),
    });

    if (!ok) {
      // debug, no warn: la ruta es pública y no autenticada, así que cualquiera
      // puede provocar esta línea a voluntad. A warn sería amplificación de logs.
      logger.debug("[Hook] petición rechazada: firma ausente o inválida", { path: c.req.path });
      return c.json({ error: "Not Found" }, 404);
    }

    await next();
  };
}

hooks.use("*", createHooksGuard(() => getSettings().GOTRUE_HOOK_SECRET));

// Mapeo de email_action_type → nombre de template
const TEMPLATE_MAP: Record<string, string> = {
  signup: "confirmation",
  invite: "confirmation",
  recovery: "recovery",
  magiclink: "magic_link",
  email_change: "email_change",
  email: "confirmation",
  reauthentication: "confirmation",
};

// Mapeo de email_action_type → subject (con fallback a env vars)
function getSubject(actionType: string): string {
  const subjects: Record<string, string> = {
    signup: settings.GOTRUE_MAILER_SUBJECTS_CONFIRMATION,
    invite: settings.GOTRUE_MAILER_SUBJECTS_CONFIRMATION,
    recovery: settings.GOTRUE_MAILER_SUBJECTS_RECOVERY,
    magiclink: settings.GOTRUE_MAILER_SUBJECTS_MAGIC_LINK,
    email_change: settings.GOTRUE_MAILER_SUBJECTS_EMAIL_CHANGE,
  };
  return subjects[actionType] || "Notification";
}

// Construir ConfirmationURL desde los datos del hook
function buildConfirmationURL(emailData: any): string {
  const siteUrl = emailData.site_url || settings.SITE_URL || "";
  // Pool mode: use project config, dedicated: use env var
  const projectConfig = requestConfigStorage?.getStore?.();
  const engineBase = projectConfig?.engine_base_url || settings.ENGINE_BASE_URL || siteUrl.replace(/\/auth\/v1\/?$/, "");
  const baseUrl = `${engineBase}/auth/v1/verify`;
  // redirect_to prioridad: 1) SDK param, 2) AUTH_REDIRECT_URL config, 3) SITE_URL
  const redirectTo = emailData.redirect_to || settings.AUTH_REDIRECT_URL || siteUrl;
  const params = new URLSearchParams({
    token: emailData.token_hash,
    type: emailData.email_action_type,
    redirect_to: redirectTo,
  });
  return `${baseUrl}?${params.toString()}`;
}

// Renderizar template HTML reemplazando variables Go {{ .Var }}
function renderTemplate(html: string, vars: Record<string, string>): string {
  let rendered = html;
  for (const [key, value] of Object.entries(vars)) {
    rendered = rendered.replace(
      new RegExp(`\\{\\{\\s*\\.${key}\\s*\\}\\}`, "g"),
      value
    );
  }
  return rendered;
}

// Enviar via Resend HTTP API (default)
async function sendViaResend(
  to: string,
  from: string,
  subject: string,
  html: string
): Promise<void> {
  const apiKey = settings.RESEND_API_KEY;
  if (!apiKey) throw new Error("RESEND_API_KEY not configured");

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to: [to], subject, html }),
  });

  if (!res.ok) {
    const data = (await res.json()) as any;
    throw new Error(
      `Resend API error (${res.status}): ${data.message || JSON.stringify(data)}`
    );
  }

  const data = (await res.json()) as any;
  logger.info("[Hook] Email sent via Resend", { to, subject, id: data.id });
}

// Enviar via SMTP Relay (custom SMTP)
async function sendViaRelay(
  smtp: { host: string; port: number; user: string; pass: string },
  to: string,
  from: string,
  subject: string,
  html: string
): Promise<void> {
  const relayUrl = settings.SMTP_RELAY_URL;
  const relayKey = settings.SMTP_RELAY_KEY;
  if (!relayUrl || !relayKey)
    throw new Error("SMTP_RELAY_URL or SMTP_RELAY_KEY not configured");

  const res = await fetch(`${relayUrl}/send`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-relay-key": relayKey,
    },
    body: JSON.stringify({
      smtp: {
        host: smtp.host,
        port: smtp.port,
        user: smtp.user,
        pass: smtp.pass,
      },
      email: { from, to, subject, html },
    }),
  });

  if (!res.ok) {
    const data = (await res.json()) as any;
    throw new Error(
      `SMTP Relay error (${res.status}): ${data.detail || data.error || JSON.stringify(data)}`
    );
  }

  logger.info("[Hook] Email sent via SMTP relay", {
    to,
    subject,
    smtpHost: smtp.host,
  });
}

/**
 * GoTrue send_email hook
 * Recibe el payload de GoTrue cuando hay que enviar un email de auth.
 * Decide la ruta: Resend HTTP API (default) o SMTP Relay (custom).
 */
hooks.post("/send-email", async (c) => {
  try {
    const body = await c.req.json();
    const { user, email_data } = body;

    if (!user?.email || !email_data?.email_action_type) {
      logger.warn("[Hook] Invalid payload", { body });
      return c.json({}, 200); // GoTrue espera 200 siempre
    }

    const actionType = email_data.email_action_type;
    const templateName = TEMPLATE_MAP[actionType];

    if (!templateName) {
      logger.info("[Hook] No template for action type, skipping", {
        actionType,
      });
      return c.json({}, 200);
    }

    // 1. Fetch template HTML desde nginx (mismo pod)
    let templateHtml: string;
    try {
      const templateRes = await fetch(
        `http://localhost:8000/_auth/templates/${templateName}.html`
      );
      if (!templateRes.ok) {
        throw new Error(`Template fetch failed: ${templateRes.status}`);
      }
      templateHtml = await templateRes.text();
    } catch (err: any) {
      logger.warn("[Hook] Template fetch failed, using fallback", {
        templateName,
        error: err.message,
      });
      templateHtml = `<p><a href="{{ .ConfirmationURL }}">Click here</a></p>`;
    }

    // 2. Renderizar template
    const confirmationURL = buildConfirmationURL(email_data);
    const renderedHtml = renderTemplate(templateHtml, {
      ConfirmationURL: confirmationURL,
      Token: email_data.token || "",
      TokenHash: email_data.token_hash || "",
      SiteURL: email_data.site_url || settings.SITE_URL || "",
      Email: user.email,
    });

    // 3. Determinar from y subject
    const senderName = settings.GOTRUE_SMTP_SENDER_NAME;
    const adminEmail = settings.GOTRUE_SMTP_ADMIN_EMAIL;
    const from = `${senderName} <${adminEmail}>`;
    const subject = getSubject(actionType);

    // 4. Decidir ruta de envío
    const smtpHost = settings.GOTRUE_SMTP_HOST;

    if (isSmtpMailTransport()) {
      // Self-host: the machine's own SMTP server (MAIL_TRANSPORT=smtp).
      await sendSmtpMail({ from: smtpFromHeader(senderName), to: [user.email], subject, html: renderedHtml });
    } else if (!smtpHost || smtpHost === "smtp.resend.com") {
      // Default: Resend HTTP API
      await sendViaResend(user.email, from, subject, renderedHtml);
    } else {
      // Custom SMTP: via relay
      await sendViaRelay(
        {
          host: smtpHost,
          port: parseInt(settings.GOTRUE_SMTP_PORT) || 587,
          user: settings.GOTRUE_SMTP_USER,
          pass: settings.GOTRUE_SMTP_PASS,
        },
        user.email,
        from,
        subject,
        renderedHtml
      );
    }

    return c.json({}, 200);
  } catch (err: any) {
    logger.error("[Hook] send-email failed", { error: err.message });
    // GoTrue espera 200 para no reintentar, pero logueamos el error
    // Si devolvemos error, GoTrue devuelve 500 al usuario
    return c.json({ error: err.message }, 500);
  }
});

export default hooks;
