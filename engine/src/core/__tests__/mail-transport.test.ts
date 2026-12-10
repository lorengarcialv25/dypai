import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from "bun:test";
import {
  isSmtpMailTransport,
  mailFromAddress,
  mailTransportKind,
  resetSmtpTransportForTests,
  sendSmtpMail,
  smtpFromHeader,
  smtpSettings,
} from "../mail-transport";
import { appOriginFromSlug } from "../app-public-url";
import { DypaiMailNode } from "../../workflow/nodes/dypai-mail";
import * as billing from "../../workflow/nodes/dypai-mail/billing";
import * as configModule from "../config";
import { emailQuotaManager } from "../emailQuota";
import { mockContext } from "../../workflow/nodes/__tests__/helpers";

/** Minimal SMTP server: no TLS, no AUTH; records every message it accepts. */
function fakeSmtp() {
  const messages: { from: string; rcpt: string[]; data: string }[] = [];
  const server = Bun.listen<{ buf: string; data: boolean; from: string; rcpt: string[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(s) {
        s.data = { buf: "", data: false, from: "", rcpt: [] };
        s.write("220 fake ESMTP\r\n");
      },
      data(s, chunk) {
        s.data.buf += Buffer.from(chunk).toString();
        for (;;) {
          if (s.data.data) {
            const end = s.data.buf.indexOf("\r\n.\r\n");
            if (end < 0) return;
            messages.push({ from: s.data.from, rcpt: s.data.rcpt, data: s.data.buf.slice(0, end) });
            s.data.buf = s.data.buf.slice(end + 5);
            s.data.data = false;
            s.data.rcpt = [];
            s.write("250 queued\r\n");
            continue;
          }
          const nl = s.data.buf.indexOf("\r\n");
          if (nl < 0) return;
          const line = s.data.buf.slice(0, nl);
          s.data.buf = s.data.buf.slice(nl + 2);
          const cmd = line.slice(0, 4).toUpperCase();
          if (cmd === "EHLO" || cmd === "HELO") s.write("250-fake\r\n250 8BITMIME\r\n");
          else if (cmd === "MAIL") { s.data.from = line; s.write("250 ok\r\n"); }
          else if (cmd === "RCPT") { s.data.rcpt.push(line); s.write("250 ok\r\n"); }
          else if (cmd === "DATA") { s.data.data = true; s.write("354 go\r\n"); }
          else if (cmd === "QUIT") { s.write("221 bye\r\n"); s.end(); return; }
          else s.write("250 ok\r\n");
        }
      },
    },
  });
  return { messages, port: server.port, stop: () => server.stop(true) };
}

const ENV_KEYS = ["MAIL_TRANSPORT", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_SECURE", "MAIL_FROM", "APP_PUBLIC_URL_TEMPLATE"];
const saved: Record<string, string | undefined> = {};
let smtp: ReturnType<typeof fakeSmtp>;

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  smtp = fakeSmtp();
});
afterAll(() => smtp.stop());
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetSmtpTransportForTests();
  smtp.messages.length = 0;
});

function useSmtp() {
  process.env.MAIL_TRANSPORT = "smtp";
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = "false";
  process.env.MAIL_FROM = "Box <noreply@box.example>";
  delete process.env.SMTP_USER;
}

describe("mail transport switch (production default unchanged)", () => {
  it("is the platform transport when MAIL_TRANSPORT is unset or anything but smtp", () => {
    delete process.env.MAIL_TRANSPORT;
    expect(mailTransportKind()).toBe("platform");
    process.env.MAIL_TRANSPORT = "resend";
    expect(isSmtpMailTransport()).toBe(false);
    process.env.MAIL_TRANSPORT = " SMTP ";
    expect(isSmtpMailTransport()).toBe(true);
  });

  it("parses SMTP settings: implicit TLS only on 465 unless SMTP_SECURE says otherwise", () => {
    expect(smtpSettings({ SMTP_HOST: "h", SMTP_PORT: "465" }).secure).toBe(true);
    expect(smtpSettings({ SMTP_HOST: "h" })).toMatchObject({ port: 587, secure: false });
    expect(smtpSettings({ SMTP_HOST: "h", SMTP_PORT: "2525", SMTP_SECURE: "true" }).secure).toBe(true);
  });

  it("builds the sender on MAIL_FROM's address and strips header injection from the name", () => {
    const env = { MAIL_FROM: "Ops <ops@box.example>" };
    expect(mailFromAddress(env)).toBe("ops@box.example");
    expect(smtpFromHeader("My\r\nBcc: x@evil <a>", env)).toBe(`"My Bcc: x@evil a" <ops@box.example>`);
    expect(smtpFromHeader("", { MAIL_FROM: "a@b.c" })).toBe("a@b.c");
    expect(() => smtpFromHeader("x", {})).toThrow(/MAIL_FROM/);
  });
});

describe("app public origin from slug", () => {
  it("keeps https://{slug}.dypai.app by default", () => {
    expect(appOriginFromSlug("shop", {})).toBe("https://shop.dypai.app");
  });
  it("uses APP_PUBLIC_URL_TEMPLATE when set (self-host)", () => {
    expect(appOriginFromSlug("shop", { APP_PUBLIC_URL_TEMPLATE: "https://{slug}.example.com/" })).toBe("https://shop.example.com");
    expect(appOriginFromSlug("shop", { APP_PUBLIC_URL_TEMPLATE: "http://{slug}.localhost:8080" })).toBe("http://shop.localhost:8080");
  });
});

describe("sendSmtpMail", () => {
  it("delivers to the configured SMTP server", async () => {
    useSmtp();
    const res = await sendSmtpMail({
      from: smtpFromHeader("Shop"),
      to: ["user@test.example"],
      subject: "Reset your password",
      html: "<p>link</p>",
      attachments: [{ filename: "a.txt", content: Buffer.from("hola").toString("base64"), content_type: "text/plain" }],
    });
    expect(res.id).toContain("@");
    expect(smtp.messages).toHaveLength(1);
    const m = smtp.messages[0];
    expect(m.from).toContain("<noreply@box.example>");
    expect(m.rcpt).toEqual(["RCPT TO:<user@test.example>"]);
    expect(m.data).toContain("Subject: Reset your password");
    expect(m.data).toContain('filename=a.txt');
  });

  it("refuses to send without SMTP_HOST", async () => {
    useSmtp();
    delete process.env.SMTP_HOST;
    await expect(sendSmtpMail({ from: "a@b.c", to: ["x@y.z"], subject: "s", text: "t" })).rejects.toThrow(/SMTP_HOST/);
  });
});

describe("dypai_mail node with MAIL_TRANSPORT=smtp", () => {
  it("sends through SMTP, never calls Resend, never meters to the control plane", async () => {
    useSmtp();
    const real = configModule.getSettings();
    const settingsSpy = spyOn(configModule, "getSettings").mockReturnValue({ ...real, RESEND_API_KEY: "" } as any);
    const quotaSpy = spyOn(emailQuotaManager, "reserveForSend").mockResolvedValue({
      allowed: true, current: -1, limit: 0, reused: false, tracked: false,
    });
    const fetchSpy = spyOn(globalThis, "fetch");
    const meterSpy = spyOn(billing, "recordManagedEmailSend");
    try {
      const out = await DypaiMailNode.run(mockContext({
        from_name: "Mi Tienda", to: "a@t.example, b@t.example", cc: "c@t.example",
        subject: "Pedido", body_type: "text", text: "gracias",
      }));
      expect(out.ok).toBe(true);
      expect(out.id).toContain("@");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(meterSpy).not.toHaveBeenCalled();
      expect(smtp.messages).toHaveLength(1);
      expect(smtp.messages[0].rcpt).toHaveLength(3);
      expect(smtp.messages[0].data).toContain(`From: Mi Tienda <noreply@box.example>`);
    } finally {
      settingsSpy.mockRestore();
      quotaSpy.mockRestore();
      fetchSpy.mockRestore();
      meterSpy.mockRestore();
    }
  });
});
