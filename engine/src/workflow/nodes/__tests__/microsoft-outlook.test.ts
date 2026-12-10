import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { MicrosoftOutlookNode } from "../microsoft-outlook";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    body === null
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

const creds = { credentials: { access_token: "eyJ0.MSTOKEN" } };

describe("Microsoft Outlook Node", () => {
  it("sends mail against /me with a bearer token", async () => {
    const spy = mockFetch(null, 202);
    const ctx = mockContext(
      {
        resource: "message", operation: "message_send",
        to: "ana@test.com, luis@test.com", subject: "Hola", content: "<p>Texto</p>",
      },
      creds
    );
    const result = await MicrosoftOutlookNode.run(ctx);

    expect(result.ok).toBe(true);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(opts.headers.Authorization).toBe("Bearer eyJ0.MSTOKEN");

    const body = JSON.parse(opts.body);
    expect(body.message.subject).toBe("Hola");
    expect(body.message.body).toEqual({ contentType: "HTML", content: "<p>Texto</p>" });
    expect(body.message.toRecipients).toEqual([
      { emailAddress: { address: "ana@test.com" } },
      { emailAddress: { address: "luis@test.com" } },
    ]);
    expect(body.saveToSentItems).toBe(true);
  });

  it("sends plain text when html is off", async () => {
    const spy = mockFetch(null, 202);
    const ctx = mockContext(
      { resource: "message", operation: "message_send", to: "a@b.com", subject: "S", content: "plano", html: false },
      creds
    );
    await MicrosoftOutlookNode.run(ctx);

    expect(JSON.parse(spy.mock.calls[0][1].body).message.body.contentType).toBe("Text");
  });

  it("targets a shared mailbox from the credential", async () => {
    const spy = mockFetch(null, 202);
    const ctx = mockContext(
      { resource: "message", operation: "message_send", to: "a@b.com", subject: "S", content: "c" },
      { credentials: { access_token: "T", userPrincipalName: "soporte@empresa.com" } }
    );
    await MicrosoftOutlookNode.run(ctx);

    expect(spy.mock.calls[0][0]).toBe("https://graph.microsoft.com/v1.0/users/soporte%40empresa.com/sendMail");
  });

  it("lets a step override the mailbox", async () => {
    const spy = mockFetch({ value: [] });
    const ctx = mockContext(
      { resource: "message", operation: "message_get_many", mailbox: "otro@empresa.com" },
      creds
    );
    await MicrosoftOutlookNode.run(ctx);

    expect(spy.mock.calls[0][0]).toContain("/users/otro%40empresa.com/messages");
  });

  it("lists messages newest first and unwraps `value`", async () => {
    const spy = mockFetch({ value: [{ id: "m1" }, { id: "m2" }] });
    const ctx = mockContext(
      { resource: "message", operation: "message_get_many", filter: "isRead eq false", limit: 10 },
      creds
    );
    const result = await MicrosoftOutlookNode.run(ctx);

    expect(result.messages).toHaveLength(2);
    expect(result.total).toBe(2);
    const url = spy.mock.calls[0][0];
    expect(url).toContain("%24top=10");
    expect(url).toContain("%24filter=isRead+eq+false");
    expect(url).toContain("%24orderby=receivedDateTime+desc");
  });

  it("drops $orderby and $filter when searching, which Graph rejects together", async () => {
    const spy = mockFetch({ value: [] });
    const ctx = mockContext(
      { resource: "message", operation: "message_get_many", search: "factura" },
      creds
    );
    await MicrosoftOutlookNode.run(ctx);

    const url = spy.mock.calls[0][0];
    expect(url).toContain("%24search=%22factura%22");
    expect(url).not.toContain("orderby");
    expect(url).not.toContain("%24filter");
  });

  it("scopes the listing to a folder when given one", async () => {
    const spy = mockFetch({ value: [] });
    const ctx = mockContext(
      { resource: "message", operation: "message_get_many", folder_id: "inbox" },
      creds
    );
    await MicrosoftOutlookNode.run(ctx);

    expect(spy.mock.calls[0][0]).toContain("/me/mailFolders/inbox/messages");
  });

  it("uses replyAll only when asked", async () => {
    const spy = mockFetch(null, 202);
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "message", operation: "message_reply", message_id: "m1", comment: "ok" }, creds));
    expect(spy.mock.calls[0][0]).toContain("/messages/m1/reply");

    fetchSpy.mockRestore();
    const spy2 = mockFetch(null, 202);
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "message", operation: "message_reply", message_id: "m1", reply_all: true }, creds));
    expect(spy2.mock.calls[0][0]).toContain("/messages/m1/replyAll");
  });

  it("forwards with recipients and a comment", async () => {
    const spy = mockFetch(null, 202);
    const ctx = mockContext(
      { resource: "message", operation: "message_forward", message_id: "m1", to: "jefe@test.com", comment: "FYI" },
      creds
    );
    await MicrosoftOutlookNode.run(ctx);

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.comment).toBe("FYI");
    expect(body.toRecipients).toEqual([{ emailAddress: { address: "jefe@test.com" } }]);
  });

  it("moves a message to a destination folder", async () => {
    const spy = mockFetch({ id: "m1-new" });
    const ctx = mockContext(
      { resource: "message", operation: "message_move", message_id: "m1", folder_id: "archive" },
      creds
    );
    const result = await MicrosoftOutlookNode.run(ctx);

    expect(result.id).toBe("m1-new");
    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ destinationId: "archive" });
  });

  it("marks read and unread", async () => {
    const spy = mockFetch({ id: "m1", isRead: true });
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "message", operation: "message_mark", message_id: "m1", is_read: "read" }, creds));
    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ isRead: true });

    fetchSpy.mockRestore();
    const spy2 = mockFetch({ id: "m1" });
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "message", operation: "message_mark", message_id: "m1", is_read: "unread" }, creds));
    expect(JSON.parse(spy2.mock.calls[0][1].body)).toEqual({ isRead: false });
  });

  it("creates a draft by POSTing to /messages", async () => {
    const spy = mockFetch({ id: "d1", isDraft: true });
    const ctx = mockContext(
      { resource: "draft", operation: "draft_create", to: "a@b.com", subject: "Borrador", content: "texto" },
      creds
    );
    const result = await MicrosoftOutlookNode.run(ctx);

    expect(result.id).toBe("d1");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://graph.microsoft.com/v1.0/me/messages");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body).subject).toBe("Borrador");
  });

  it("sends an existing draft", async () => {
    const spy = mockFetch(null, 202);
    const result = await MicrosoftOutlookNode.run(mockContext(
      { resource: "draft", operation: "draft_send", draft_id: "d1" }, creds));

    expect(result).toEqual({ ok: true, id: "d1" });
    expect(spy.mock.calls[0][0]).toContain("/messages/d1/send");
  });

  it("creates a folder at root and as a subfolder", async () => {
    const spy = mockFetch({ id: "f1", displayName: "Facturas" });
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "folder", operation: "folder_create", folder_name: "Facturas" }, creds));
    expect(spy.mock.calls[0][0]).toBe("https://graph.microsoft.com/v1.0/me/mailFolders");

    fetchSpy.mockRestore();
    const spy2 = mockFetch({ id: "f2" });
    await MicrosoftOutlookNode.run(mockContext(
      { resource: "folder", operation: "folder_create", folder_name: "2026", parent_folder_id: "f1" }, creds));
    expect(spy2.mock.calls[0][0]).toContain("/mailFolders/f1/childFolders");
  });

  it("lists folders", async () => {
    mockFetch({ value: [{ id: "inbox" }, { id: "sent" }] });
    const result = await MicrosoftOutlookNode.run(mockContext(
      { resource: "folder", operation: "folder_get_many" }, creds));
    expect(result.folders).toHaveLength(2);
  });

  it("surfaces Graph's error code, not just the status", async () => {
    mockFetch({ error: { code: "ErrorItemNotFound", message: "The item was not found." } }, 404);
    const ctx = mockContext({ resource: "message", operation: "message_get", message_id: "nope" }, creds);
    await expect(MicrosoftOutlookNode.run(ctx)).rejects.toThrow("ErrorItemNotFound");
  });

  it("fails clearly when no token is present", async () => {
    const ctx = mockContext({ resource: "folder", operation: "folder_get_many" }, { credentials: {} });
    await expect(MicrosoftOutlookNode.run(ctx)).rejects.toThrow("Microsoft access token is required");
  });

  it("normalizes Graph errors into actionable messages", () => {
    const norm = (message: string) =>
      MicrosoftOutlookNode.normalizeError!({
        error: new Error(message), step: { node_type: "microsoft_outlook" }, input: {}, context: {} as any,
      });
    expect(norm("... [InvalidAuthenticationToken] ...")).toContain("Reconnect your Microsoft account");
    expect(norm("... [ErrorItemNotFound] ...")).toContain("IDs change when an item is moved");
    expect(norm("... [ErrorInvalidRecipients] ...")).toContain("recipient addresses is not valid");
  });

  describe("validate()", () => {
    it("rejects search combined with filter", () => {
      const issues = MicrosoftOutlookNode.validate!({
        operation: "message_get_many", search: "x", filter: "isRead eq false",
      });
      expect(issues[0].detail).toContain("rejects $search and $filter together");
    });

    it("allows search or filter alone", () => {
      expect(MicrosoftOutlookNode.validate!({ operation: "message_get_many", search: "x" })).toEqual([]);
      expect(MicrosoftOutlookNode.validate!({ operation: "message_get_many", filter: "a eq 1" })).toEqual([]);
    });

    it("requires a field to change on draft_update", () => {
      expect(MicrosoftOutlookNode.validate!({ operation: "draft_update", draft_id: "d1" })[0].error)
        .toBe("parameter_missing");
      expect(MicrosoftOutlookNode.validate!({ operation: "draft_update", draft_id: "d1", subject: "X" }))
        .toEqual([]);
    });
  });
});
