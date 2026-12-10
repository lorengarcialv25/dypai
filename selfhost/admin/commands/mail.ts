/**
 * `./dypai mail test <to>`: one email through the SAME code the engine uses
 * (engine/src/core/mail-transport.ts, present in the image at /app/src), with
 * the SMTP settings from .env.
 */
// Engine source inside the image (this file only runs in the admin container).
import { isSmtpMailTransport, sendSmtpMail, smtpFromHeader, smtpSettings } from "/app/src/core/mail-transport.ts";

export async function mailTest(to?: string) {
  if (!to || !/^[^\s@]+@[^\s@]+$/.test(to)) throw new Error("usage: ./dypai mail test <address>");
  if (!isSmtpMailTransport()) throw new Error("email is not set up yet: run ./dypai mail setup");
  const s = smtpSettings();
  console.log(`- SMTP ${s.host}:${s.port} (${s.secure ? "TLS" : "STARTTLS if offered"})${s.user ? `, user ${s.user}` : ""}`);
  const res = await sendSmtpMail({
    from: smtpFromHeader("DYPAI"),
    to: [to],
    subject: "DYPAI: test email",
    text: "If you can read this, your DYPAI server can send email (sign-up confirmations, password resets, DYPAI Mail steps).",
    html: "<p>If you can read this, your DYPAI server can send email (sign-up confirmations, password resets, DYPAI Mail steps).</p>",
  });
  console.log(`ok: accepted by the server (${res.id}). Check ${to}'s inbox (and spam folder).`);
}
