import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GmailNode, GmailCredentials } from "../gmail";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
  return fetchSpy;
}

afterEach(() => {
  fetchSpy?.mockRestore?.();
});

const CREDS = { auth_type: "oauth2", access_token: "ya29.test-token" };

function b64url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Gmail Node", () => {
  it("declares BYO oauth credentials", () => {
    expect(GmailCredentials.name).toBe("gmail");
    expect(GmailCredentials.auth_method).toBe("oauth2");
    expect(GmailCredentials.oauth2_config?.client_mode).toBe("user");
    expect(GmailNode.type).toBe("gmail");
  });

  describe("search_messages", () => {
    it("lists and hydrates message metadata", async () => {
      fetchSpy = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              messages: [{ id: "m1", threadId: "t1" }],
              nextPageToken: "p2",
              resultSizeEstimate: 1,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: "m1",
              threadId: "t1",
              snippet: "Hello",
              labelIds: ["INBOX"],
              payload: {
                headers: [
                  { name: "Subject", value: "Hi" },
                  { name: "From", value: "a@test.com" },
                  { name: "To", value: "b@test.com" },
                  { name: "Date", value: "Wed, 15 Jul 2026" },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );

      const ctx = mockContext(
        { operation: "search_messages", query: "is:unread", label_ids: "INBOX", max_results: 10 },
        { credentials: CREDS }
      );
      const result = await GmailNode.run(ctx);

      expect(String(fetchSpy.mock.calls[0][0])).toContain("/users/me/messages?");
      expect(String(fetchSpy.mock.calls[0][0])).toContain("q=is%3Aunread");
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].subject).toBe("Hi");
      expect(result.next_page_token).toBe("p2");
    });
  });

  describe("get_message", () => {
    it("parses multipart text/html and attachment metadata", async () => {
      mockFetch({
        id: "m1",
        threadId: "t1",
        snippet: "body",
        labelIds: ["INBOX"],
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            { name: "Subject", value: "Report" },
            { name: "From", value: "boss@test.com" },
            { name: "To", value: "me@test.com" },
          ],
          parts: [
            {
              mimeType: "text/plain",
              body: { data: b64url("plain body") },
            },
            {
              mimeType: "text/html",
              body: { data: b64url("<b>html</b>") },
            },
            {
              filename: "a.pdf",
              mimeType: "application/pdf",
              body: { attachmentId: "att1", size: 10 },
            },
          ],
        },
      });

      const ctx = mockContext(
        { operation: "get_message", message_id: "m1" },
        { credentials: CREDS }
      );
      const result = await GmailNode.run(ctx);
      expect(result.subject).toBe("Report");
      expect(result.text).toBe("plain body");
      expect(result.html).toBe("<b>html</b>");
      expect(result.attachments).toEqual([
        {
          attachment_id: "att1",
          filename: "a.pdf",
          mime_type: "application/pdf",
          size: 10,
        },
      ]);
    });
  });

  describe("send_email", () => {
    it("sends RFC822 raw payload", async () => {
      const spy = mockFetch({ id: "sent1", threadId: "t9", labelIds: ["SENT"] });
      const ctx = mockContext(
        {
          operation: "send_email",
          to: "a@test.com",
          subject: "Hello",
          text: "Hi there",
        },
        { credentials: CREDS }
      );

      const result = await GmailNode.run(ctx);
      const [url, init] = spy.mock.calls[0];
      expect(String(url)).toContain("/users/me/messages/send");
      expect((init as RequestInit).method).toBe("POST");
      const body = JSON.parse(String((init as RequestInit).body));
      expect(body.raw).toBeTruthy();
      // Decode and spot-check headers
      const padded = body.raw.replace(/-/g, "+").replace(/_/g, "/");
      const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
      expect(raw).toContain("To: a@test.com");
      expect(raw).toContain("Subject: Hello");
      expect(raw).toContain("Hi there");
      expect(result.id).toBe("sent1");
    });

    it("requires to", async () => {
      const ctx = mockContext(
        { operation: "send_email", subject: "x" },
        { credentials: CREDS }
      );
      await expect(GmailNode.run(ctx)).rejects.toThrow(/to is required/i);
    });
  });
});
