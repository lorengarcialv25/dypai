import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getSettings } from "../../../core/config";
import { resolveSafeTcpTarget } from "../../../core/net-guard";

// ─── Credentials ──────────────────────────────────────────────────

export const SmtpCredentials = defineCredentials({
  name: "smtp",
  display_name: "SMTP Email",
  description: "SMTP server credentials for sending emails.",
  icon: "lucide:mail",
  schema_json: {
    properties: [
      {
        name: "host",
        displayName: "SMTP Host",
        type: "string",
        required: true,
        placeholder: "smtp.gmail.com",
      },
      {
        name: "port",
        displayName: "Port",
        type: "string",
        required: true,
        placeholder: "587",
      },
      {
        name: "username",
        displayName: "Username",
        type: "string",
        required: true,
        placeholder: "user@example.com",
      },
      {
        name: "password",
        displayName: "Password",
        type: "string",
        required: true,
      },
      {
        name: "secure",
        displayName: "Use TLS/SSL",
        type: "string",
        required: false,
        description: "Set to 'true' for port 465 (SSL), leave empty for STARTTLS on 587.",
        placeholder: "true",
      },
    ],
  },
});

// ─── Node Definition ──────────────────────────────────────────────

export const EmailSmtpNode = defineNode({
  type: "email_smtp",
  displayName: "Email (SMTP)",
  description: "Send transactional emails via SMTP. Supports HTML, plain text, and custom headers.",
  icon: "lucide:mail",
  color: "#ef4444",
  version: "0.0.1",
  category: "Communication",

  credentials: { type: "smtp", required: true },

  parameters: [
    {
      name: "credential_id",
      displayName: "SMTP Credentials",
      type: "credentialsSelect",
      credentialType: "smtp",
      required: true,
      description: "Select SMTP server credentials.",
      visibility: "user",
    },
    {
      name: "from",
      displayName: "From",
      type: "string",
      required: true,
      placeholder: "noreply@example.com",
      description: "Sender email address. Can include name: 'Name <email@example.com>'.",
      visibility: "both",
    },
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
      placeholder: "Your order confirmation",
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
      name: "body",
      displayName: "Body",
      type: "string",
      required: true,
      description: "Email body content.",
      typeOptions: { widget: "code_editor", language: "html", rows: 15 },
      visibility: "both",
    },
    {
      name: "cc",
      displayName: "CC",
      type: "string",
      placeholder: "cc@example.com",
      visibility: "both",
    },
    {
      name: "bcc",
      displayName: "BCC",
      type: "string",
      placeholder: "bcc@example.com",
      visibility: "both",
    },
    {
      name: "reply_to",
      displayName: "Reply-To",
      type: "string",
      placeholder: "reply@example.com",
      visibility: "both",
    },
    {
      name: "custom_headers",
      displayName: "Custom Headers",
      type: "json",
      description: "Additional email headers as key-value JSON.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { from, to, subject, body_type, body, cc, bcc, reply_to, custom_headers } = ctx.input;
    const creds = ctx.credentials;

    if (!from || !to || !subject || !body) {
      throw new Error("From, To, Subject, and Body are required.");
    }

    const host = creds.host;
    const port = parseInt(creds.port || "587", 10);
    const username = creds.username;
    const password = creds.password;
    const secure = creds.secure === "true" || port === 465;

    if (!host || !username || !password) {
      throw new Error("SMTP credentials (host, username, password) are required.");
    }

    // The host comes from a tenant credential: internal targets are refused,
    // whether the engine dials it directly or hands it to the relay.
    await resolveSafeTcpTarget(host, "email_smtp");

    // Build MIME email
    const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const headers: string[] = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `MIME-Version: 1.0`,
    ];

    if (cc) headers.push(`Cc: ${cc}`);
    if (bcc) headers.push(`Bcc: ${bcc}`);
    if (reply_to) headers.push(`Reply-To: ${reply_to}`);
    headers.push(`Date: ${new Date().toUTCString()}`);
    headers.push(`Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${host}>`);

    if (custom_headers && typeof custom_headers === "object") {
      for (const [key, value] of Object.entries(custom_headers)) {
        headers.push(`${key}: ${value}`);
      }
    }

    const contentType = body_type === "html"
      ? "text/html; charset=UTF-8"
      : "text/plain; charset=UTF-8";
    headers.push(`Content-Type: ${contentType}`);
    headers.push(`Content-Transfer-Encoding: base64`);

    const encodedBody = btoa(unescape(encodeURIComponent(body)));
    const emailContent = headers.join("\r\n") + "\r\n\r\n" + encodedBody;

    // Send email: try SMTP relay first (for K8s where ports are blocked), fallback to direct TCP
    const recipients = [to, cc, bcc].filter(Boolean).join(",").split(",").map((e) => e.trim()).filter(Boolean);

    try {
      const settings = getSettings();
      const relayUrl = settings.SMTP_RELAY_URL;
      const relayKey = settings.SMTP_RELAY_KEY;

      if (relayUrl && relayKey) {
        // Route through SMTP relay (HTTPS, bypasses port blocking)
        const res = await fetch(`${relayUrl}/send`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-relay-key": relayKey },
          body: JSON.stringify({
            smtp: { host, port, user: username, pass: password },
            email: {
              from,
              to: recipients.join(", "),
              subject,
              ...(body_type === "html" ? { html: body } : { text: body }),
              cc: cc || undefined,
              bcc: bcc || undefined,
              replyTo: reply_to || undefined,
              headers: custom_headers || undefined,
            },
          }),
        });
        if (!res.ok) {
          const data = (await res.json()) as any;
          throw new Error(`SMTP Relay error (${res.status}): ${data.detail || data.error || JSON.stringify(data)}`);
        }
      } else {
        // Direct TCP connection (works in local dev where SMTP ports are open)
        await sendSmtp({ host, port, secure, username, password, from, recipients, emailContent });
      }

      return {
        success: true,
        message_id: headers.find((h) => h.startsWith("Message-ID:"))?.split(": ")[1],
        from,
        to,
        subject,
        recipients_count: recipients.length,
      };
    } catch (error: any) {
      throw new Error(`SMTP error: ${error.message}`);
    }
  },
});

// ─── SMTP Client (minimal, native Bun TCP) ───────────────────────

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  from: string;
  recipients: string[];
  emailContent: string;
}

async function sendSmtp(config: SmtpConfig): Promise<void> {
  return new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("SMTP connection timeout")), 30000);

    try {
      const commands: string[] = [];
      let commandIndex = 0;
      let dataMode = false;

      // Extract bare email from "Name <email>" format
      const extractEmail = (addr: string) => {
        const match = addr.match(/<([^>]+)>/);
        return match ? match[1] : addr.trim();
      };

      // Build command sequence
      commands.push(`EHLO ${config.host}`);
      if (!config.secure && config.port !== 465) {
        commands.push("STARTTLS");
      }
      commands.push(`AUTH LOGIN`);
      commands.push(btoa(config.username));
      commands.push(btoa(config.password));
      commands.push(`MAIL FROM:<${extractEmail(config.from)}>`);
      for (const rcpt of config.recipients) {
        commands.push(`RCPT TO:<${extractEmail(rcpt)}>`);
      }
      commands.push("DATA");

      const socket = await Bun.connect({
        hostname: config.host,
        port: config.port,
        tls: config.secure ? true : undefined,
        socket: {
          data(socket, data) {
            const response = Buffer.from(data).toString();
            const code = parseInt(response.substring(0, 3), 10);

            if (code >= 400 && !dataMode) {
              clearTimeout(timeout);
              reject(new Error(`SMTP error ${code}: ${response.trim()}`));
              socket.end();
              return;
            }

            if (dataMode) {
              // After sending data content, server responds with 250
              dataMode = false;
              clearTimeout(timeout);
              socket.write("QUIT\r\n");
              resolve();
              return;
            }

            // Send next command
            if (commandIndex < commands.length) {
              const cmd = commands[commandIndex++];
              if (cmd === "DATA") {
                socket.write("DATA\r\n");
                // After server responds to DATA with 354, send content
                dataMode = false;
                // The next response will be 354, then we send the email
                const originalData = socket.data;
                // Simple state: wait for 354 to send content
                setTimeout(() => {
                  socket.write(config.emailContent + "\r\n.\r\n");
                  dataMode = true;
                }, 100);
              } else {
                socket.write(cmd + "\r\n");
              }
            }
          },
          open(socket) {
            // Server sends greeting first, then we start
          },
          close() {
            clearTimeout(timeout);
          },
          error(socket, error) {
            clearTimeout(timeout);
            reject(error);
          },
        },
      });
    } catch (error) {
      clearTimeout(timeout);
      reject(error);
    }
  });
}
