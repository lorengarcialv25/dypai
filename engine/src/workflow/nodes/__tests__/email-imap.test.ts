import { describe, it, expect, mock, afterEach } from "bun:test";
import { EmailImapNode, ImapCredentials } from "../email-imap";
import { mockContext } from "./helpers";

// ─── Mock imapflow ───

const mockClient = {
  connect: mock(() => Promise.resolve()),
  logout: mock(() => Promise.resolve()),
  list: mock(() => Promise.resolve([])),
  getMailboxLock: mock(() => Promise.resolve({ release: mock(() => {}) })),
  search: mock(() => Promise.resolve([])),
  fetchOne: mock(() => Promise.resolve(null)),
  messageFlagsAdd: mock(() => Promise.resolve()),
  messageFlagsRemove: mock(() => Promise.resolve()),
  messageMove: mock(() => Promise.resolve()),
  messageDelete: mock(() => Promise.resolve()),
};

mock.module("imapflow", () => ({
  ImapFlow: class {
    constructor() { return mockClient; }
  },
}));

const CREDS = {
  host: "imap.gmail.com",
  port: "993",
  username: "test@gmail.com",
  password: "app-password-123",
  tls: "true",
};

afterEach(() => {
  mockClient.connect.mockClear();
  mockClient.logout.mockClear();
  mockClient.list.mockClear();
  mockClient.getMailboxLock.mockClear();
  mockClient.search.mockClear();
  mockClient.fetchOne.mockClear();
  mockClient.messageFlagsAdd.mockClear();
  mockClient.messageFlagsRemove.mockClear();
  mockClient.messageMove.mockClear();
  mockClient.messageDelete.mockClear();
});

describe("Email IMAP Node", () => {
  describe("list_mailboxes", () => {
    it("lists available mailboxes", async () => {
      mockClient.list.mockResolvedValueOnce([
        { path: "INBOX", name: "INBOX", delimiter: "/", flags: new Set(["\\HasNoChildren"]), specialUse: "\\Inbox" },
        { path: "Sent", name: "Sent", delimiter: "/", flags: new Set([]), specialUse: "\\Sent" },
        { path: "Drafts", name: "Drafts", delimiter: "/", flags: new Set([]), specialUse: "\\Drafts" },
      ]);

      const ctx = mockContext(
        { operation: "list_mailboxes" },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.mailboxes).toHaveLength(3);
      expect(result.mailboxes[0].path).toBe("INBOX");
      expect(result.mailboxes[0].special_use).toBe("\\Inbox");
      expect(result.mailboxes[1].path).toBe("Sent");
      expect(result.total).toBe(3);
    });
  });

  describe("get_emails", () => {
    it("fetches emails metadata (no body)", async () => {
      mockClient.search.mockResolvedValueOnce([101, 102]);
      mockClient.fetchOne
        .mockResolvedValueOnce({
          uid: 101,
          seq: 1,
          flags: new Set(["\\Seen"]),
          envelope: {
            date: new Date("2026-03-10T10:00:00Z"),
            subject: "Hello from test",
            from: [{ name: "Alice", address: "alice@test.com" }],
            to: [{ name: "Bob", address: "bob@test.com" }],
          },
        })
        .mockResolvedValueOnce({
          uid: 102,
          seq: 2,
          flags: new Set([]),
          envelope: {
            date: new Date("2026-03-11T15:00:00Z"),
            subject: "Follow up",
            from: [{ name: "Alice", address: "alice@test.com" }],
            to: [{ name: "Bob", address: "bob@test.com" }],
          },
        });

      const ctx = mockContext(
        { operation: "get_emails", mailbox: "INBOX", limit: 10, include_body: false },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.emails).toHaveLength(2);
      // Reversed (newest first)
      expect(result.emails[0].uid).toBe(102);
      expect(result.emails[0].subject).toBe("Follow up");
      expect(result.emails[0].seen).toBe(false);
      expect(result.emails[1].uid).toBe(101);
      expect(result.emails[1].seen).toBe(true);
      expect(result.emails[1].from.email).toBe("alice@test.com");
    });

    it("returns empty when no emails", async () => {
      mockClient.search.mockResolvedValueOnce([]);

      const ctx = mockContext(
        { operation: "get_emails", mailbox: "INBOX", limit: 10 },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.emails).toHaveLength(0);
      expect(result.total).toBe(0);
    });
  });

  describe("mark_read", () => {
    it("marks emails as read", async () => {
      const ctx = mockContext(
        { operation: "mark_read", mailbox: "INBOX", uids: "101, 102, 103" },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.success).toBe(true);
      expect(result.marked).toBe(3);
      expect(result.action).toBe("read");
      expect(mockClient.messageFlagsAdd).toHaveBeenCalledTimes(3);
    });
  });

  describe("mark_unread", () => {
    it("marks emails as unread", async () => {
      const ctx = mockContext(
        { operation: "mark_unread", mailbox: "INBOX", uids: "101" },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.success).toBe(true);
      expect(result.marked).toBe(1);
      expect(result.action).toBe("unread");
      expect(mockClient.messageFlagsRemove).toHaveBeenCalledTimes(1);
    });
  });

  describe("move", () => {
    it("moves emails to another folder", async () => {
      const ctx = mockContext(
        { operation: "move", mailbox: "INBOX", uids: "101,102", destination: "Archive" },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.success).toBe(true);
      expect(result.moved).toBe(2);
      expect(result.destination).toBe("Archive");
      expect(mockClient.messageMove).toHaveBeenCalledTimes(2);
    });
  });

  describe("delete", () => {
    it("deletes emails", async () => {
      const ctx = mockContext(
        { operation: "delete", mailbox: "INBOX", uids: "101" },
        { credentials: CREDS }
      );

      const result = await EmailImapNode.run(ctx);
      expect(result.success).toBe(true);
      expect(result.deleted).toBe(1);
      expect(mockClient.messageDelete).toHaveBeenCalledTimes(1);
    });
  });

  describe("error handling", () => {
    it("throws on missing credentials", async () => {
      const ctx = mockContext(
        { operation: "get_emails" },
        { credentials: {} }
      );
      expect(EmailImapNode.run(ctx)).rejects.toThrow("IMAP credentials");
    });

    it("throws on missing destination for move", async () => {
      const ctx = mockContext(
        { operation: "move", mailbox: "INBOX", uids: "101", destination: "" },
        { credentials: CREDS }
      );
      expect(EmailImapNode.run(ctx)).rejects.toThrow("Destination");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(EmailImapNode.type).toBe("email_imap");
      expect(EmailImapNode.category).toBe("Communication");
    });

    it("has valid credential definition", () => {
      expect(ImapCredentials.name).toBe("imap");
      expect(ImapCredentials.schema_json.properties).toHaveLength(5);
      expect(ImapCredentials.schema_json.properties[0].name).toBe("host");
    });
  });
});
