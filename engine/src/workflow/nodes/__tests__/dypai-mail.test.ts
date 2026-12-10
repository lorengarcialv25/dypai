import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test";
import { DypaiMailNode } from "../dypai-mail";
import { mockContext } from "./helpers";
import * as configModule from "../../../core/config";
import { emailQuotaManager } from "../../../core/emailQuota";
import { requestConfigStorage } from "../../../core/db";

const FROM_ADDRESS = "noreply@mail.dypai.ai";

let fetchSpy: ReturnType<typeof spyOn>;
let settingsSpy: ReturnType<typeof spyOn>;
let quotaSpy: ReturnType<typeof spyOn>;
let configSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

function setSettings(overrides: Record<string, any> = {}) {
  const real = configModule.getSettings();
  settingsSpy = spyOn(configModule, "getSettings").mockReturnValue({
    ...real,
    RESEND_API_KEY: "re_managed_key",
    DYPAI_MAIL_FROM_ADDRESS: FROM_ADDRESS,
    ...overrides,
  } as any);
}

beforeEach(() => {
  setSettings();
  // Default: quota allowed (unlimited). Individual tests override.
  quotaSpy = spyOn(emailQuotaManager, "reserveForSend").mockResolvedValue({
    allowed: true,
    current: -1,
    limit: 0,
    reused: false,
    tracked: false,
  });
});

afterEach(() => {
  fetchSpy?.mockRestore?.();
  settingsSpy?.mockRestore?.();
  quotaSpy?.mockRestore?.();
  configSpy?.mockRestore?.();
});

describe("DYPAI Mail Node", () => {
  describe("metadata", () => {
    it("is a managed node with no credential requirement", () => {
      expect(DypaiMailNode.type).toBe("dypai_mail");
      expect(DypaiMailNode.category).toBe("Communication");
      expect((DypaiMailNode as any).credentials).toBeUndefined();
      // No user-controlled `from` parameter exists.
      expect(DypaiMailNode.parameters?.some((p) => p.name === "from")).toBe(false);
    });
  });

  describe("send", () => {
    it("forces the platform sender and ignores any user-supplied 'from'", async () => {
      const spy = mockFetch({ id: "email_1" });
      const ctx = mockContext({
        from: "attacker@evil.com", // must be ignored
        from_name: "My App",
        to: "user@test.com",
        subject: "Hi",
        body_type: "html",
        html: "<p>Hello</p>",
      });

      const result = await DypaiMailNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toBe("https://api.resend.com/emails");
      expect(opts.headers.Authorization).toBe("Bearer re_managed_key");

      const body = JSON.parse(opts.body);
      expect(body.from).toBe(`My App <${FROM_ADDRESS}>`);
      expect(body.from).not.toContain("evil.com");
      expect(body.to).toEqual(["user@test.com"]);
      expect(body.html).toBe("<p>Hello</p>");
      expect(result.id).toBe("email_1");
    });

    it("defaults the sender name to DYPAI when none is given", async () => {
      const spy = mockFetch({ id: "email_2" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.from).toBe(`DYPAI <${FROM_ADDRESS}>`);
    });

    it("sanitizes the sender name to prevent header injection", async () => {
      const spy = mockFetch({ id: "email_3" });
      const ctx = mockContext({
        from_name: "Evil\n<x>",
        to: "u@t.com",
        subject: "S",
        body_type: "html",
        html: "<p>x</p>",
      });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      // The name portion must not contain CR/LF or angle brackets.
      const namePart = body.from.slice(0, body.from.lastIndexOf("<")).trim();
      expect(namePart).not.toMatch(/[\r\n<>]/);
      expect(body.from.endsWith(`<${FROM_ADDRESS}>`)).toBe(true);
    });

    it("splits to/cc/bcc/reply_to and sends a text body", async () => {
      const spy = mockFetch({ id: "email_4" });
      const ctx = mockContext({
        to: "a@t.com, b@t.com",
        cc: "c@t.com",
        bcc: "d@t.com",
        reply_to: "support@brand.com",
        subject: "S",
        body_type: "text",
        text: "plain",
      });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.to).toEqual(["a@t.com", "b@t.com"]);
      expect(body.cc).toEqual(["c@t.com"]);
      expect(body.bcc).toEqual(["d@t.com"]);
      expect(body.reply_to).toEqual(["support@brand.com"]);
      expect(body.text).toBe("plain");
      expect(body.html).toBeUndefined();
    });

    it("passes attachments through to the email body", async () => {
      const spy = mockFetch({ id: "email_att" });
      const ctx = mockContext({
        to: "u@t.com",
        subject: "Invoice",
        body_type: "html",
        html: "<p>see attached</p>",
        attachments: [{ filename: "invoice.pdf", content: "JVBERi0=" }],
      });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.attachments).toEqual([{ filename: "invoice.pdf", content: "JVBERi0=" }]);
    });

    it("omits attachments when none are provided", async () => {
      const spy = mockFetch({ id: "email_noatt" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.attachments).toBeUndefined();
    });

    it("returns a stable output shape (ok, id, messageId)", async () => {
      mockFetch({ id: "email_42" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      const result = await DypaiMailNode.run(ctx);
      expect(result.ok).toBe(true);
      expect(result.id).toBe("email_42");
      expect(result.messageId).toBe("email_42");
    });

    it("throws when To or Subject is missing", async () => {
      mockFetch({ id: "x" });
      const ctx = mockContext({ to: "", subject: "", body_type: "html", html: "<p>x</p>" });
      expect(DypaiMailNode.run(ctx)).rejects.toThrow(/required/i);
    });

    it("throws a friendly error when managed email is not configured", async () => {
      settingsSpy.mockRestore();
      setSettings({ RESEND_API_KEY: "" });
      mockFetch({ id: "x" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      expect(DypaiMailNode.run(ctx)).rejects.toThrow(/not available/i);
    });
  });

  describe("sender identity (per-app)", () => {
    it("auto-derives {slug}@domain and the app name from project config", async () => {
      configSpy = spyOn(requestConfigStorage, "getStore").mockReturnValue({
        frontend_slug: "tienda-juan",
        project_name: "Tienda Juan",
      } as any);
      const spy = mockFetch({ id: "email_app" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.from).toBe("Tienda Juan <tienda-juan@mail.dypai.ai>");
    });

    it("lets an explicit from_name override the display name but keeps the slug address", async () => {
      configSpy = spyOn(requestConfigStorage, "getStore").mockReturnValue({
        frontend_slug: "tienda-juan",
        project_name: "Tienda Juan",
      } as any);
      const spy = mockFetch({ id: "email_app2" });
      const ctx = mockContext({
        from_name: "Promos Tienda",
        to: "u@t.com",
        subject: "S",
        body_type: "html",
        html: "<p>x</p>",
      });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.from).toBe("Promos Tienda <tienda-juan@mail.dypai.ai>");
    });

    it("falls back to the default sender when no slug is configured", async () => {
      // No config store (e.g. dedicated mode) → default address + DYPAI.
      const spy = mockFetch({ id: "email_fb" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      await DypaiMailNode.run(ctx);
      const body = JSON.parse(spy.mock.calls[0][1].body);
      expect(body.from).toBe(`DYPAI <${FROM_ADDRESS}>`);
    });
  });

  describe("quota", () => {
    it("blocks the send and does not call fetch when the limit is reached", async () => {
      quotaSpy.mockResolvedValue({ allowed: false, current: 100, limit: 100, reused: false, tracked: false });
      const spy = mockFetch({ id: "should_not_send" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });

      expect(DypaiMailNode.run(ctx)).rejects.toThrow(/limit reached/i);
      // Give the rejected promise a tick, then assert no network call happened.
      await Promise.resolve();
      expect(spy).not.toHaveBeenCalled();
    });

    it("reserves quota before sending when allowed", async () => {
      quotaSpy.mockResolvedValue({ allowed: true, current: 5, limit: 100, reused: false, tracked: true });
      const spy = mockFetch({ id: "email_ok" });
      const ctx = mockContext({ to: "u@t.com", subject: "S", body_type: "html", html: "<p>x</p>" });
      await DypaiMailNode.run(ctx);
      expect(quotaSpy).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("validate", () => {
    it("requires an HTML body for html type", () => {
      const issues = DypaiMailNode.validate?.({ body_type: "html", html: "" }) ?? [];
      expect(issues.length).toBeGreaterThan(0);
    });

    it("requires a text body for text type", () => {
      const issues = DypaiMailNode.validate?.({ body_type: "text", text: "" }) ?? [];
      expect(issues.length).toBeGreaterThan(0);
    });

    it("accepts a placeholder body", () => {
      const issues = DypaiMailNode.validate?.({ body_type: "html", html: "${input.html}" }) ?? [];
      expect(issues.length).toBe(0);
    });
  });
});
