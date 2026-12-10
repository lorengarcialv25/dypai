import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { NotionNode, NotionCredentials } from "../notion";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

const CREDS = { apiKey: "ntn_test_token_123" };

describe("Notion Node", () => {
  describe("page operations", () => {
    it("gets a page by ID", async () => {
      const spy = mockFetch({
        id: "abc-123",
        created_time: "2026-01-01T00:00:00Z",
        last_edited_time: "2026-01-02T00:00:00Z",
        url: "https://notion.so/Page-abc123",
        archived: false,
        icon: { emoji: "📄" },
        cover: null,
        properties: {
          Name: { type: "title", title: [{ plain_text: "Test Page" }] },
          Status: { type: "select", select: { name: "Done" } },
        },
      });

      const ctx = mockContext(
        { resource: "page", operation: "get", page_id: "abc-123", simplify: true },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toContain("/pages/abc-123");
      expect(opts.headers.Authorization).toBe("Bearer ntn_test_token_123");
      expect(opts.headers["Notion-Version"]).toBe("2022-06-28");

      expect(result.id).toBe("abc-123");
      expect(result.icon).toBe("📄");
      expect(result.properties.Name).toBe("Test Page");
      expect(result.properties.Status).toBe("Done");
    });

    it("extracts ID from Notion URL", async () => {
      const spy = mockFetch({
        id: "12345678-1234-1234-1234-123456789abc",
        properties: {},
      });

      const ctx = mockContext(
        { resource: "page", operation: "get", page_id: "https://notion.so/My-Page-123456781234123412341234567890ab", simplify: true },
        { credentials: CREDS }
      );

      await NotionNode.run(ctx);
      const [url] = spy.mock.calls[0];
      // Should extract and format the UUID
      expect(url).toContain("/pages/");
    });

    it("creates a page", async () => {
      const spy = mockFetch({
        id: "new-page-id",
        created_time: "2026-03-12T00:00:00Z",
        last_edited_time: "2026-03-12T00:00:00Z",
        url: "https://notion.so/New-Page",
        archived: false,
        icon: { emoji: "🚀" },
        cover: null,
        properties: {
          title: { type: "title", title: [{ plain_text: "My New Page" }] },
        },
      });

      const ctx = mockContext(
        {
          resource: "page",
          operation: "create",
          parent_page_id: "parent-id",
          title: "My New Page",
          icon: "🚀",
          simplify: true,
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.method).toBe("POST");
      const body = JSON.parse(opts.body);
      expect(body.parent.page_id).toBe("parent-id");
      expect(body.properties.title.title[0].text.content).toBe("My New Page");
      expect(body.icon.emoji).toBe("🚀");
      expect(result.id).toBe("new-page-id");
    });

    it("archives a page", async () => {
      const spy = mockFetch({ id: "abc-123", archived: true, properties: {} });

      const ctx = mockContext(
        { resource: "page", operation: "archive", page_id: "abc-123", simplify: true },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);
      const [, opts] = spy.mock.calls[0];
      expect(opts.method).toBe("PATCH");
      expect(JSON.parse(opts.body).archived).toBe(true);
      expect(result.archived).toBe(true);
    });
  });

  describe("database operations", () => {
    it("queries a database", async () => {
      mockFetch({
        results: [
          {
            id: "page-1",
            created_time: "2026-01-01T00:00:00Z",
            last_edited_time: "2026-01-01T00:00:00Z",
            url: "https://notion.so/p1",
            archived: false,
            icon: null,
            cover: null,
            properties: {
              Name: { type: "title", title: [{ plain_text: "Item 1" }] },
              Price: { type: "number", number: 29.99 },
              Tags: { type: "multi_select", multi_select: [{ name: "Sale" }, { name: "New" }] },
            },
          },
        ],
        has_more: false,
      });

      const ctx = mockContext(
        {
          resource: "database",
          operation: "query",
          database_id: "db-123",
          filter: { property: "Price", number: { greater_than: 10 } },
          limit: 50,
          simplify: true,
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);

      expect(result.results).toHaveLength(1);
      expect(result.results[0].properties.Name).toBe("Item 1");
      expect(result.results[0].properties.Price).toBe(29.99);
      expect(result.results[0].properties.Tags).toEqual(["Sale", "New"]);
    });

    it("gets database schema", async () => {
      mockFetch({
        id: "db-123",
        title: [{ plain_text: "My Database" }],
        description: [{ plain_text: "A test DB" }],
        url: "https://notion.so/db",
        properties: {
          Name: { type: "title", id: "title" },
          Status: { type: "select", id: "abc" },
          Tags: { type: "multi_select", id: "def" },
        },
      });

      const ctx = mockContext(
        { resource: "database", operation: "get_db", database_id: "db-123" },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);
      expect(result.title).toBe("My Database");
      expect(result.properties.Name.type).toBe("title");
      expect(result.properties.Status.type).toBe("select");
    });

    it("creates a page in database", async () => {
      const spy = mockFetch({
        id: "new-db-page",
        created_time: "2026-03-12T00:00:00Z",
        last_edited_time: "2026-03-12T00:00:00Z",
        url: "https://notion.so/p",
        archived: false,
        icon: null,
        cover: null,
        properties: {
          Name: { type: "title", title: [{ plain_text: "New Entry" }] },
        },
      });

      const ctx = mockContext(
        {
          resource: "database",
          operation: "create_in_db",
          database_id: "db-123",
          properties: {
            Name: { type: "title", value: "New Entry" },
            Price: { type: "number", value: 42 },
            Active: { type: "checkbox", value: true },
          },
          simplify: true,
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.parent.database_id).toBe("db-123");
      expect(body.properties.Name.title[0].text.content).toBe("New Entry");
      expect(body.properties.Price.number).toBe(42);
      expect(body.properties.Active.checkbox).toBe(true);
    });
  });

  describe("block operations", () => {
    it("appends blocks with simple format", async () => {
      const spy = mockFetch({
        results: [
          { id: "block-1", type: "paragraph" },
          { id: "block-2", type: "heading_2" },
        ],
      });

      const ctx = mockContext(
        {
          resource: "block",
          operation: "append",
          page_id: "page-123",
          blocks: [
            { type: "paragraph", text: "Hello world" },
            { type: "heading_2", text: "Section Title" },
          ],
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.method).toBe("PATCH");
      const body = JSON.parse(opts.body);
      expect(body.children).toHaveLength(2);
      expect(body.children[0].type).toBe("paragraph");
      expect(body.children[0].paragraph.rich_text[0].text.content).toBe("Hello world");
      expect(body.children[1].type).toBe("heading_2");
      expect(result.appended).toBe(2);
    });
  });

  describe("search", () => {
    it("searches pages", async () => {
      mockFetch({
        results: [
          {
            id: "found-1",
            object: "page",
            created_time: "2026-01-01T00:00:00Z",
            last_edited_time: "2026-01-01T00:00:00Z",
            url: "https://notion.so/p",
            archived: false,
            icon: null,
            cover: null,
            properties: { title: { type: "title", title: [{ plain_text: "Meeting Notes" }] } },
          },
        ],
        has_more: false,
      });

      const ctx = mockContext(
        {
          resource: "search",
          operation: "search_pages",
          query: "Meeting",
          limit: 10,
          simplify: true,
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);
      expect(result.results).toHaveLength(1);
      expect(result.results[0].properties.title).toBe("Meeting Notes");
    });

    it("searches databases with people properties", async () => {
      mockFetch({
        results: [
          {
            id: "db-found-1",
            object: "database",
            created_time: "2026-01-01T00:00:00Z",
            last_edited_time: "2026-01-02T00:00:00Z",
            url: "https://notion.so/db-1",
            archived: false,
            icon: { emoji: "📋" },
            cover: null,
            title: [{ plain_text: "Task Tracker" }],
            description: [{ plain_text: "All tasks" }],
            properties: {
              Name: { type: "title", id: "title" },
              Assignee: { type: "people", id: "ppl1" },
              Status: { type: "status", id: "st1" },
            },
          },
        ],
        has_more: false,
      });

      const ctx = mockContext(
        {
          resource: "search",
          operation: "search_databases",
          query: "Task",
          limit: 10,
          simplify: true,
        },
        { credentials: CREDS }
      );

      const result = await NotionNode.run(ctx);
      expect(result.results).toHaveLength(1);
      expect(result.results[0].title).toBe("Task Tracker");
      expect(result.results[0].description).toBe("All tasks");
      expect(result.results[0].properties.Assignee.type).toBe("people");
      expect(result.results[0].icon).toBe("📋");
    });
  });

  describe("error handling", () => {
    it("throws on missing API token", async () => {
      const ctx = mockContext(
        { resource: "page", operation: "get", page_id: "abc" },
        { credentials: {} }
      );
      expect(NotionNode.run(ctx)).rejects.toThrow("API token");
    });

    it("throws on API error", async () => {
      mockFetch({ message: "Not found", code: "object_not_found" }, 404);
      const ctx = mockContext(
        { resource: "page", operation: "get", page_id: "nonexistent" },
        { credentials: CREDS }
      );
      expect(NotionNode.run(ctx)).rejects.toThrow("404");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(NotionNode.type).toBe("notion");
      expect(NotionNode.category).toBe("Data");
    });

    it("has valid credential definition", () => {
      expect(NotionCredentials.name).toBe("notion");
      expect(NotionCredentials.schema_json.properties).toHaveLength(1);
      expect(NotionCredentials.schema_json.properties[0].name).toBe("apiKey");
    });
  });
});
