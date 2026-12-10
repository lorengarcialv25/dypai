import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { SendGridNode } from "../sendgrid";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(status === 202 ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("SendGrid Node", () => {
  it("sends email with correct payload", async () => {
    const spy = mockFetch({}, 202);
    const ctx = mockContext(
      { resource: "email", operation: "send_email", to: "user@test.com", from_email: "noreply@app.com", from_name: "App", subject: "Welcome", content_type: "text/html", body: "<h1>Hi</h1>" },
      { credentials: { apiKey: "SG.test-key" } }
    );
    const result = await SendGridNode.run(ctx);
    expect(result.sent).toBe(true);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(opts.headers.Authorization).toBe("Bearer SG.test-key");
    const body = JSON.parse(opts.body);
    expect(body.personalizations[0].to[0].email).toBe("user@test.com");
    expect(body.from.email).toBe("noreply@app.com");
    expect(body.subject).toBe("Welcome");
  });

  it("sends email with dynamic template", async () => {
    const spy = mockFetch({}, 202);
    const ctx = mockContext(
      { resource: "email", operation: "send_email", to: "user@test.com", from_email: "app@test.com", subject: "ignored", body: "ignored", template_id: "d-abc123", template_data: { name: "John" } },
      { credentials: { apiKey: "SG.key" } }
    );
    await SendGridNode.run(ctx);
    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.template_id).toBe("d-abc123");
    expect(body.personalizations[0].dynamic_template_data.name).toBe("John");
    expect(body.subject).toBeUndefined();
  });

  it("upserts contact", async () => {
    const spy = mockFetch({ job_id: "j123" });
    const ctx = mockContext(
      { resource: "contact", operation: "upsert_contact", email: "john@test.com", first_name: "John", last_name: "Doe" },
      { credentials: { apiKey: "SG.key" } }
    );
    await SendGridNode.run(ctx);
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.sendgrid.com/v3/marketing/contacts");
    expect(opts.method).toBe("PUT");
    const body = JSON.parse(opts.body);
    expect(body.contacts[0].email).toBe("john@test.com");
  });

  it("lists contacts", async () => {
    const spy = mockFetch({ result: [{ id: "c1", email: "a@b.com" }] });
    const ctx = mockContext(
      { resource: "contact", operation: "get_contacts" },
      { credentials: { apiKey: "SG.key" } }
    );
    await SendGridNode.run(ctx);
    expect(spy.mock.calls[0][0]).toBe("https://api.sendgrid.com/v3/marketing/contacts");
  });

  it("creates list", async () => {
    const spy = mockFetch({ id: "list_1", name: "VIPs" });
    const ctx = mockContext(
      { resource: "list", operation: "create_list", list_name: "VIPs" },
      { credentials: { apiKey: "SG.key" } }
    );
    const result = await SendGridNode.run(ctx);
    expect(result.name).toBe("VIPs");
    expect(JSON.parse(spy.mock.calls[0][1].body).name).toBe("VIPs");
  });
});
