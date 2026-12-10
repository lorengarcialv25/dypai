/**
 * Direct SMTP transport for machines that run DYPAI themselves (self-host).
 *
 * The platform sends auth emails and `dypai_mail` through Resend or through
 * the SMTP relay at relay.dypai.es. A self-hosted box has neither: it talks to
 * its owner's SMTP server (Gmail, Brevo, Mailgun, Postfix…) directly.
 *
 * OFF unless MAIL_TRANSPORT=smtp. With the variable unset, nothing in this
 * module runs and every caller keeps its platform path byte for byte.
 *
 *   MAIL_TRANSPORT=smtp
 *   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS
 *   SMTP_SECURE=true|false   default: true only on port 465 (implicit TLS);
 *                            otherwise STARTTLS when the server offers it
 *   MAIL_FROM                "Name <address>" or "address": the sender address
 *                            every email uses (the server must accept it)
 *
 * The operator's SMTP server is trusted configuration (an env var on their
 * own machine), not tenant input, so no SSRF guard applies here.
 *
 * Self-contained on purpose (only nodemailer + process.env): the self-host
 * admin tool imports it to send `./dypai mail test`.
 */
// nodemailer ships no type declarations; this is the surface used here.
interface Transporter {
  sendMail(message: Record<string, unknown>): Promise<{ messageId?: string }>;
  close(): void;
}

export type MailTransportKind = "platform" | "smtp";

export function mailTransportKind(): MailTransportKind {
  return (process.env.MAIL_TRANSPORT || "").trim().toLowerCase() === "smtp" ? "smtp" : "platform";
}

export function isSmtpMailTransport(): boolean {
  return mailTransportKind() === "smtp";
}

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

export function smtpSettings(env: NodeJS.ProcessEnv = process.env): SmtpSettings {
  const host = (env.SMTP_HOST || "").trim();
  const port = Number.parseInt((env.SMTP_PORT || "").trim() || "587", 10) || 587;
  const secureRaw = (env.SMTP_SECURE || "").trim().toLowerCase();
  const secure = secureRaw ? secureRaw === "true" || secureRaw === "1" : port === 465;
  return {
    host,
    port,
    secure,
    user: (env.SMTP_USER || "").trim(),
    pass: env.SMTP_PASS || "",
    from: (env.MAIL_FROM || "").trim(),
  };
}

/** Bare address of MAIL_FROM ("Shop <hi@shop.com>" → "hi@shop.com"). */
export function mailFromAddress(env: NodeJS.ProcessEnv = process.env): string {
  const from = (env.MAIL_FROM || "").trim();
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1] : from).trim();
}

/** Strip CR/LF and angle brackets so a display name cannot inject headers. */
function cleanName(value: string): string {
  return value.replace(/[\r\n<>"]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Sender header for SMTP mode: the display name the caller wants (app name)
 * on the operator's MAIL_FROM address, which is the only address the SMTP
 * server is known to accept.
 */
export function smtpFromHeader(displayName: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const address = mailFromAddress(env);
  if (!address) throw new Error("MAIL_FROM is not configured (run ./dypai mail setup)");
  const name = cleanName(displayName || "");
  return name ? `"${name}" <${address}>` : address;
}

export interface OutgoingMail {
  from: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  /** Resend-shaped attachments: base64 `content`. */
  attachments?: Array<{ filename: string; content: string; content_type?: string }>;
}

let cached: { key: string; transporter: Transporter } | null = null;

async function transporter(s: SmtpSettings): Promise<Transporter> {
  const key = JSON.stringify([s.host, s.port, s.secure, s.user, s.pass]);
  if (cached?.key === key) return cached.transporter;
  // @ts-expect-error nodemailer has no bundled types (and @types is not a dependency)
  const nodemailer = (await import("nodemailer")).default;
  const t = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    ...(s.user ? { auth: { user: s.user, pass: s.pass } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  if (cached) cached.transporter.close();
  cached = { key, transporter: t };
  return t;
}

/** Tests only. */
export function resetSmtpTransportForTests(): void {
  cached?.transporter.close();
  cached = null;
}

export async function sendSmtpMail(mail: OutgoingMail, env: NodeJS.ProcessEnv = process.env): Promise<{ id: string }> {
  const s = smtpSettings(env);
  if (!s.host) throw new Error("SMTP_HOST is not configured (run ./dypai mail setup)");
  const t = await transporter(s);
  const info = await t.sendMail({
    from: mail.from,
    to: mail.to,
    cc: mail.cc?.length ? mail.cc : undefined,
    bcc: mail.bcc?.length ? mail.bcc : undefined,
    replyTo: mail.replyTo?.length ? mail.replyTo : undefined,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    attachments: mail.attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content, "base64"),
      ...(a.content_type ? { contentType: a.content_type } : {}),
    })),
  });
  return { id: String(info.messageId || "") };
}
