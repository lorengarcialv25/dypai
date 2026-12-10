import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { resolveSafeTcpTarget } from "../../../core/net-guard";

// ─── Credentials ─────────────────────────────────────────────────

export const ImapCredentials = defineCredentials({
  name: "imap",
  display_name: "Email (IMAP)",
  description: "IMAP server credentials for reading emails.",
  icon: "lucide:inbox",
  schema_json: {
    properties: [
      {
        name: "host",
        displayName: "IMAP Host",
        type: "string",
        required: true,
        placeholder: "imap.gmail.com",
      },
      {
        name: "port",
        displayName: "Port",
        type: "string",
        required: true,
        placeholder: "993",
      },
      {
        name: "username",
        displayName: "Email / Username",
        type: "string",
        required: true,
        placeholder: "user@gmail.com",
      },
      {
        name: "password",
        displayName: "Password / App Password",
        type: "string",
        required: true,
        description: "For Gmail, use an App Password from myaccount.google.com/apppasswords",
      },
      {
        name: "tls",
        displayName: "Use TLS/SSL",
        type: "string",
        required: false,
        description: "Set to 'false' to disable TLS. Default is true (port 993).",
        placeholder: "true",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

interface ImapConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  tls: boolean;
}

/**
 * Minimal IMAP client using ImapFlow.
 * ImapFlow is a modern, promise-based IMAP client that handles
 * TLS, authentication, IDLE, and MIME parsing.
 */
async function withImapConnection<T>(
  config: ImapConfig,
  fn: (client: any) => Promise<T>
): Promise<T> {
  // Dynamic import — imapflow is only loaded when this node runs
  const { ImapFlow } = await import("imapflow");

  // The host comes from a tenant credential: internal targets are refused, and
  // the connection goes to the address that was checked (TLS still verifies the name).
  const target = await resolveSafeTcpTarget(config.host, "email_imap");

  const client = new ImapFlow({
    host: target?.address ?? config.host,
    ...(target ? { servername: target.hostname } : {}),
    port: config.port,
    secure: config.tls,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    logger: false,
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => {});
  }
}

function parseAddress(addr: any): { name: string; email: string } | null {
  if (!addr) return null;
  if (typeof addr === "string") return { name: "", email: addr };
  if (Array.isArray(addr) && addr.length > 0) {
    return { name: addr[0].name || "", email: addr[0].address || "" };
  }
  if (addr.address) return { name: addr.name || "", email: addr.address };
  return null;
}

function parseAddressList(addrs: any): Array<{ name: string; email: string }> {
  if (!addrs) return [];
  if (Array.isArray(addrs)) {
    return addrs.map((a) => ({
      name: a.name || "",
      email: a.address || String(a),
    }));
  }
  if (addrs.value && Array.isArray(addrs.value)) {
    return addrs.value.map((a: any) => ({
      name: a.name || "",
      email: a.address || String(a),
    }));
  }
  return [];
}

function simplifyMessage(msg: any, parsed: any): Record<string, any> {
  return {
    uid: msg.uid,
    seq: msg.seq,
    date: parsed.date?.toISOString() || null,
    subject: parsed.subject || "(no subject)",
    from: parseAddress(parsed.from),
    to: parseAddressList(parsed.to),
    cc: parseAddressList(parsed.cc),
    bcc: parseAddressList(parsed.bcc),
    text: parsed.text || null,
    html: parsed.html || null,
    flags: Array.from(msg.flags || []),
    seen: msg.flags?.has("\\Seen") || false,
    attachments: (parsed.attachments || []).map((att: any) => ({
      filename: att.filename || "unnamed",
      content_type: att.contentType || att.mimeType || "application/octet-stream",
      size: att.size || 0,
    })),
  };
}

// ─── Node Definition ─────────────────────────────────────────────

export const EmailImapNode = defineNode({
  type: "email_imap",
  displayName: "Email (IMAP)",
  description: "Read, search, and manage emails via IMAP. Works with Gmail, Outlook, and any IMAP server.",
  icon: "lucide:inbox",
  color: "#3b82f6",
  version: "0.0.1",
  category: "Communication",

  credentials: { type: "imap", required: true },

  parameters: [
    {
      name: "credential_id",
      displayName: "IMAP Credentials",
      type: "credentialsSelect",
      credentialType: "imap",
      required: true,
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "get_emails",
      options: [
        { name: "Get Emails", value: "get_emails", description: "Fetch emails from a mailbox." },
        { name: "Search Emails", value: "search", description: "Search emails with IMAP criteria." },
        { name: "Get Mailboxes", value: "list_mailboxes", description: "List available mailboxes/folders." },
        { name: "Mark as Read", value: "mark_read", description: "Mark emails as read." },
        { name: "Mark as Unread", value: "mark_unread", description: "Mark emails as unread." },
        { name: "Move Email", value: "move", description: "Move emails to another folder." },
        { name: "Delete Email", value: "delete", description: "Delete emails (move to Trash)." },
      ],
      visibility: "both",
    },

    // ── Mailbox ──
    {
      name: "mailbox",
      displayName: "Mailbox / Folder",
      type: "string",
      default: "INBOX",
      placeholder: "INBOX",
      description: "Mailbox to read from. Use 'list_mailboxes' to see available folders.",
      displayOptions: { show: { operation: ["get_emails", "search", "mark_read", "mark_unread", "move", "delete"] } },
      visibility: "both",
    },

    // ── Fetch options ──
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 10,
      description: "Maximum number of emails to fetch.",
      displayOptions: { show: { operation: ["get_emails", "search"] } },
      visibility: "both",
    },
    {
      name: "unseen_only",
      displayName: "Unread Only",
      type: "boolean",
      default: false,
      description: "Only fetch unread (unseen) emails.",
      displayOptions: { show: { operation: ["get_emails"] } },
      visibility: "both",
    },
    {
      name: "mark_as_read",
      displayName: "Mark as Read After Fetching",
      type: "boolean",
      default: false,
      description: "Automatically mark fetched emails as read.",
      displayOptions: { show: { operation: ["get_emails", "search"] } },
      visibility: "both",
    },
    {
      name: "include_body",
      displayName: "Include Body",
      type: "boolean",
      default: true,
      description: "Include the email body (text and HTML). Set to false for faster metadata-only fetch.",
      displayOptions: { show: { operation: ["get_emails", "search"] } },
      visibility: "both",
    },
    {
      name: "since_date",
      displayName: "Since Date",
      type: "string",
      placeholder: "2026-01-01",
      description: "Only fetch emails received after this date (YYYY-MM-DD).",
      displayOptions: { show: { operation: ["get_emails"] } },
      visibility: "both",
    },

    // ── Search ──
    {
      name: "search_criteria",
      displayName: "Search Criteria",
      type: "json",
      typeOptions: { widget: "json_editor" },
      required: true,
      description: 'IMAP search object. Examples: {"from": "user@example.com"}, {"subject": "invoice"}, {"or": [{"from": "a@b.com"}, {"from": "c@d.com"}]}',
      displayOptions: { show: { operation: ["search"] } },
      visibility: "both",
    },

    // ── UID targeting ──
    {
      name: "uids",
      displayName: "Email UIDs",
      type: "string",
      required: true,
      placeholder: "123,456,789",
      description: "Comma-separated UIDs of emails to act on.",
      displayOptions: { show: { operation: ["mark_read", "mark_unread", "move", "delete"] } },
      visibility: "both",
    },

    // ── Move destination ──
    {
      name: "destination",
      displayName: "Destination Folder",
      type: "string",
      required: true,
      placeholder: "Archive",
      description: "Target mailbox/folder to move emails to.",
      displayOptions: { show: { operation: ["move"] } },
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, ...params } = ctx.input;
    const creds = ctx.credentials;

    if (!creds?.host || !creds?.username || !creds?.password) {
      throw new Error("IMAP credentials (host, username, password) are required.");
    }

    const config: ImapConfig = {
      host: creds.host,
      port: parseInt(creds.port || "993", 10),
      user: creds.username,
      pass: creds.password,
      tls: creds.tls !== "false",
    };

    switch (operation) {
      // ── List Mailboxes ──
      case "list_mailboxes": {
        return await withImapConnection(config, async (client) => {
          const mailboxes = await client.list();
          return {
            mailboxes: mailboxes.map((mb: any) => ({
              path: mb.path,
              name: mb.name,
              delimiter: mb.delimiter,
              flags: mb.flags ? Array.from(mb.flags) : [],
              special_use: mb.specialUse || null,
            })),
            total: mailboxes.length,
          };
        });
      }

      // ── Get Emails ──
      case "get_emails": {
        const mailbox = params.mailbox || "INBOX";
        const limit = params.limit || 10;
        const includeBody = params.include_body !== false;

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            // Build search query
            const searchQuery: any = {};
            if (params.unseen_only) searchQuery.seen = false;
            if (params.since_date) searchQuery.since = new Date(params.since_date);

            // Search for matching UIDs
            const uids = await client.search(
              Object.keys(searchQuery).length > 0 ? searchQuery : { all: true },
              { uid: true }
            );

            if (!uids || uids.length === 0) {
              return { emails: [], total: 0 };
            }

            // Take the latest N emails
            const targetUids = uids.slice(-limit);
            const emails: any[] = [];

            for (const uid of targetUids) {
              const fetchOptions: any = {
                uid: true,
                envelope: true,
                flags: true,
                bodyStructure: true,
              };
              if (includeBody) {
                fetchOptions.source = true;
              }

              const msg = await client.fetchOne(uid, fetchOptions, { uid: true });
              if (!msg) continue;

              if (includeBody && msg.source) {
                // Parse the full email source
                const { simpleParser } = await import("mailparser");
                const parsed = await simpleParser(msg.source);
                emails.push(simplifyMessage(msg, parsed));
              } else {
                // Metadata only from envelope
                emails.push({
                  uid: msg.uid,
                  seq: msg.seq,
                  date: msg.envelope?.date?.toISOString() || null,
                  subject: msg.envelope?.subject || "(no subject)",
                  from: msg.envelope?.from?.[0]
                    ? { name: msg.envelope.from[0].name || "", email: msg.envelope.from[0].address || "" }
                    : null,
                  to: (msg.envelope?.to || []).map((a: any) => ({ name: a.name || "", email: a.address || "" })),
                  flags: Array.from(msg.flags || []),
                  seen: msg.flags?.has("\\Seen") || false,
                });
              }

              // Mark as read if requested
              if (params.mark_as_read) {
                await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
              }
            }

            // Return in reverse chronological order
            emails.reverse();

            return { emails, total: emails.length };
          } finally {
            lock.release();
          }
        });
      }

      // ── Search Emails ──
      case "search": {
        const mailbox = params.mailbox || "INBOX";
        const limit = params.limit || 10;
        const includeBody = params.include_body !== false;

        let criteria = params.search_criteria;
        if (typeof criteria === "string") criteria = JSON.parse(criteria);

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            const uids = await client.search(criteria, { uid: true });

            if (!uids || uids.length === 0) {
              return { emails: [], total: 0 };
            }

            const targetUids = uids.slice(-limit);
            const emails: any[] = [];

            for (const uid of targetUids) {
              const fetchOptions: any = {
                uid: true,
                envelope: true,
                flags: true,
              };
              if (includeBody) {
                fetchOptions.source = true;
              }

              const msg = await client.fetchOne(uid, fetchOptions, { uid: true });
              if (!msg) continue;

              if (includeBody && msg.source) {
                const { simpleParser } = await import("mailparser");
                const parsed = await simpleParser(msg.source);
                emails.push(simplifyMessage(msg, parsed));
              } else {
                emails.push({
                  uid: msg.uid,
                  seq: msg.seq,
                  date: msg.envelope?.date?.toISOString() || null,
                  subject: msg.envelope?.subject || "(no subject)",
                  from: msg.envelope?.from?.[0]
                    ? { name: msg.envelope.from[0].name || "", email: msg.envelope.from[0].address || "" }
                    : null,
                  to: (msg.envelope?.to || []).map((a: any) => ({ name: a.name || "", email: a.address || "" })),
                  flags: Array.from(msg.flags || []),
                  seen: msg.flags?.has("\\Seen") || false,
                });
              }

              if (params.mark_as_read) {
                await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
              }
            }

            emails.reverse();
            return { emails, total: emails.length };
          } finally {
            lock.release();
          }
        });
      }

      // ── Mark as Read ──
      case "mark_read": {
        const mailbox = params.mailbox || "INBOX";
        const uidList = params.uids.split(",").map((u: string) => parseInt(u.trim(), 10)).filter(Boolean);

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            for (const uid of uidList) {
              await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
            }
            return { success: true, marked: uidList.length, action: "read" };
          } finally {
            lock.release();
          }
        });
      }

      // ── Mark as Unread ──
      case "mark_unread": {
        const mailbox = params.mailbox || "INBOX";
        const uidList = params.uids.split(",").map((u: string) => parseInt(u.trim(), 10)).filter(Boolean);

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            for (const uid of uidList) {
              await client.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
            }
            return { success: true, marked: uidList.length, action: "unread" };
          } finally {
            lock.release();
          }
        });
      }

      // ── Move Email ──
      case "move": {
        const mailbox = params.mailbox || "INBOX";
        const destination = params.destination;
        if (!destination) throw new Error("Destination folder is required.");
        const uidList = params.uids.split(",").map((u: string) => parseInt(u.trim(), 10)).filter(Boolean);

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            for (const uid of uidList) {
              await client.messageMove(uid, destination, { uid: true });
            }
            return { success: true, moved: uidList.length, destination };
          } finally {
            lock.release();
          }
        });
      }

      // ── Delete Email ──
      case "delete": {
        const mailbox = params.mailbox || "INBOX";
        const uidList = params.uids.split(",").map((u: string) => parseInt(u.trim(), 10)).filter(Boolean);

        return await withImapConnection(config, async (client) => {
          const lock = await client.getMailboxLock(mailbox);
          try {
            for (const uid of uidList) {
              await client.messageDelete(uid, { uid: true });
            }
            return { success: true, deleted: uidList.length };
          } finally {
            lock.release();
          }
        });
      }

      default:
        throw new Error(`Unknown IMAP operation: ${operation}`);
    }
  },
});
