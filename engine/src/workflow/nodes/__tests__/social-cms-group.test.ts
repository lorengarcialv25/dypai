import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { LinkedInNode, toAuthorUrn } from "../linkedin";
import { WordPressNode, normalizeUrl } from "../wordpress";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetchSeq(...bodies: any[]) {
  let n = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    const b = bodies[Math.min(n++, bodies.length - 1)];
    return b === null
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch);
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("LinkedIn Node", () => {
  const creds = { credentials: { access_token: "AQV.TOKEN" } };

  describe("toAuthorUrn", () => {
    it("builds a person URN from a bare ID", () => {
      expect(toAuthorUrn("abc123", "person")).toBe("urn:li:person:abc123");
    });
    it("builds an organization URN", () => {
      expect(toAuthorUrn("9876", "organization")).toBe("urn:li:organization:9876");
    });
    it("passes an existing URN through", () => {
      expect(toAuthorUrn("urn:li:person:x", "person")).toBe("urn:li:person:x");
    });
    it("rejects an empty value", () => {
      expect(() => toAuthorUrn("", "person")).toThrow("A person ID is required");
    });
  });

  it("resolves the member ID before posting as a person", async () => {
    const spy = mockFetchSeq({ sub: "abc123", name: "Ana" }, { id: "urn:li:share:1" });
    const result = await LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "person", text: "Hola mundo" }, creds));

    expect(result.author).toBe("urn:li:person:abc123");
    expect(spy.mock.calls[0][0]).toContain("/v2/userinfo");

    const [url, opts] = spy.mock.calls[1];
    expect(url).toBe("https://api.linkedin.com/rest/posts");
    const body = JSON.parse(opts.body);
    expect(body.author).toBe("urn:li:person:abc123");
    expect(body.commentary).toBe("Hola mundo");
    expect(body.lifecycleState).toBe("PUBLISHED");
  });

  it("sends the protocol and version headers the REST API demands", async () => {
    const spy = mockFetchSeq({ sub: "x" }, { id: "urn:li:share:1" });
    await LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "person", text: "t" }, creds));

    const headers = spy.mock.calls[1][1].headers;
    expect(headers["X-Restli-Protocol-Version"]).toBe("2.0.0");
    expect(headers["LinkedIn-Version"]).toBeDefined();
    expect(headers.Authorization).toBe("Bearer AQV.TOKEN");
  });

  it("skips the profile lookup when posting as an organization", async () => {
    const spy = mockFetchSeq({ id: "urn:li:share:2" });
    const result = await LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "organization", organization_id: "9876", text: "t" }, creds));

    expect(result.author).toBe("urn:li:organization:9876");
    expect(spy.mock.calls).toHaveLength(1);
  });

  it("falls back to the organization on the credential", async () => {
    mockFetchSeq({ id: "urn:li:share:3" });
    const result = await LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "organization", text: "t" },
      { credentials: { access_token: "T", organization_id: "555" } }));
    expect(result.author).toBe("urn:li:organization:555");
  });

  it("errors when posting as an organization with no ID anywhere", async () => {
    mockFetchSeq({});
    await expect(LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "organization", text: "t" }, creds)))
      .rejects.toThrow("organization ID is required");
  });

  it("attaches a link as an article card", async () => {
    const spy = mockFetchSeq({ sub: "x" }, { id: "urn:li:share:4" });
    await LinkedInNode.run(mockContext(
      { operation: "post_create", post_as: "person", text: "t",
        link: "https://dypai.es", link_title: "Dypai" }, creds));

    const body = JSON.parse(spy.mock.calls[1][1].body);
    expect(body.content.article).toEqual({ source: "https://dypai.es", title: "Dypai" });
  });

  it("rejects a post over LinkedIn's character cap", () => {
    const issues = LinkedInNode.validate!({ operation: "post_create", text: "x".repeat(3001) });
    expect(issues[0].detail).toContain("3000 characters");
    expect(LinkedInNode.validate!({ operation: "post_create", text: "corto" })).toEqual([]);
  });

  it("requires a full URN to delete", () => {
    expect(LinkedInNode.validate!({ operation: "post_delete", post_urn: "12345" })[0].detail)
      .toContain("full URN");
    expect(LinkedInNode.validate!({ operation: "post_delete", post_urn: "urn:li:share:1" })).toEqual([]);
  });

  it("mentions token expiry on 401", () => {
    const msg = LinkedInNode.normalizeError!({
      error: new Error("LinkedIn API error (401): x"), step: { node_type: "linkedin" },
      input: {}, context: {} as any,
    });
    expect(msg).toContain("60 days");
  });
});

describe("WordPress Node", () => {
  const creds = {
    credentials: { url: "https://miblog.com", username: "admin", password: "abcd efgh ijkl mnop" },
  };

  describe("normalizeUrl", () => {
    it("strips a trailing slash", () => {
      expect(normalizeUrl("https://miblog.com/")).toBe("https://miblog.com");
    });
    it("strips an accidentally pasted API path", () => {
      expect(normalizeUrl("https://miblog.com/wp-json/wp/v2")).toBe("https://miblog.com");
      expect(normalizeUrl("https://miblog.com/wp-json")).toBe("https://miblog.com");
    });
    it("rejects an empty URL", () => {
      expect(() => normalizeUrl("")).toThrow("missing the site URL");
    });
  });

  it("strips spaces from the application password before encoding", async () => {
    const spy = mockFetchSeq([]);
    await WordPressNode.run(mockContext({ resource: "post", operation: "get_many" }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("https://miblog.com/wp-json/wp/v2/posts");
    expect(opts.headers.Authorization).toBe(`Basic ${btoa("admin:abcdefghijklmnop")}`);
  });

  it("defaults new posts to draft so nothing publishes by accident", async () => {
    const spy = mockFetchSeq({ id: 1, status: "draft" });
    await WordPressNode.run(mockContext(
      { resource: "post", operation: "create", title: "Borrador", content: "<p>x</p>", status: "draft" },
      creds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.status).toBe("draft");
    expect(body.title).toBe("Borrador");
  });

  it("uses `name` for taxonomies instead of `title`", async () => {
    const spy = mockFetchSeq({ id: 5 });
    await WordPressNode.run(mockContext(
      { resource: "category", operation: "create", title: "Noticias" }, creds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.name).toBe("Noticias");
    expect(body.title).toBeUndefined();
  });

  it("converts category and tag lists to numeric arrays", async () => {
    const spy = mockFetchSeq({ id: 1 });
    await WordPressNode.run(mockContext(
      { resource: "post", operation: "create", title: "T", categories: "3, 7", tags: "11" }, creds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.categories).toEqual([3, 7]);
    expect(body.tags).toEqual([11]);
  });

  it("caps the page size at the WordPress limit", async () => {
    const spy = mockFetchSeq([]);
    await WordPressNode.run(mockContext(
      { resource: "post", operation: "get_many", limit: 999 }, creds));
    expect(spy.mock.calls[0][0]).toContain("per_page=100");
  });

  it("trashes a post by default and forces only when asked", async () => {
    const spy = mockFetchSeq({ id: 1 });
    await WordPressNode.run(mockContext(
      { resource: "post", operation: "delete", record_id: "1" }, creds));
    expect(spy.mock.calls[0][0]).not.toContain("force=true");

    fetchSpy.mockRestore();
    const spy2 = mockFetchSeq({ id: 1 });
    const result = await WordPressNode.run(mockContext(
      { resource: "post", operation: "delete", record_id: "1", force_delete: true }, creds));
    expect(spy2.mock.calls[0][0]).toContain("force=true");
    expect(result.permanently_deleted).toBe(true);
  });

  it("always forces on taxonomies, which have no trash", async () => {
    const spy = mockFetchSeq({ deleted: true });
    const result = await WordPressNode.run(mockContext(
      { resource: "category", operation: "delete", record_id: "3" }, creds));

    expect(spy.mock.calls[0][0]).toContain("force=true");
    expect(result.permanently_deleted).toBe(true);
  });

  it("fails fast on an incomplete credential", async () => {
    await expect(WordPressNode.run(mockContext(
      { resource: "post", operation: "get_many" }, { credentials: { url: "https://x.com" } })))
      .rejects.toThrow("credential is incomplete");
  });

  describe("validate()", () => {
    it("requires a field to change on update", () => {
      expect(WordPressNode.validate!({ operation: "update", resource: "post" })[0].error)
        .toBe("parameter_missing");
    });

    it("catches category names used where IDs are needed", () => {
      expect(WordPressNode.validate!({ operation: "create", resource: "post", categories: "Noticias" })[0].detail)
        .toContain("numeric IDs, not names");
      expect(WordPressNode.validate!({ operation: "create", resource: "post", title: "T", categories: "3,7" }))
        .toEqual([]);
    });

    it("warns that taxonomy deletion has no trash", () => {
      expect(WordPressNode.validate!({ operation: "delete", resource: "tag", force_delete: false })[0].detail)
        .toContain("no trash");
    });
  });

  it("points at application passwords on 401", () => {
    const msg = WordPressNode.normalizeError!({
      error: new Error("WordPress API error (401) [incorrect_password]: x"),
      step: { node_type: "wordpress" }, input: {}, context: {} as any,
    });
    expect(msg).toContain("application password");
  });
});
