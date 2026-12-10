import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { TrelloCredentials, TrelloNode } from "../trello/index";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
  return fetchSpy;
}

afterEach(() => {
  fetchSpy?.mockRestore?.();
});

const CREDS = {
  apiKey: "trello-api-key",
  apiToken: "trello-api-token",
};

describe("Trello Node", () => {
  describe("board_list", () => {
    it("uses the configured limit instead of the hardcoded default", async () => {
      const spy = mockFetch([{ id: "b1", name: "Board 1" }]);
      const ctx = mockContext(
        { operation: "board_list", limit: 12 },
        { credentials: CREDS },
      );

      const result = await TrelloNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(String(url)).toContain("members/me/boards");
      expect(String(url)).toContain("limit=12");
      expect(String(url)).toContain("key=trello-api-key");
      expect(String(url)).toContain("token=trello-api-token");
      expect(opts.method).toBe("GET");
      expect(result.total).toBe(1);
    });
  });

  describe("board_get_lists", () => {
    it("extracts the board ID from a Trello board URL", async () => {
      const spy = mockFetch([{ id: "l1", name: "Todo" }]);
      const ctx = mockContext(
        {
          operation: "board_get_lists",
          board_id: "https://trello.com/b/abc12345/my-board",
        },
        { credentials: CREDS },
      );

      const result = await TrelloNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(String(url)).toContain("/boards/abc12345/lists");
      expect(result.lists).toHaveLength(1);
    });
  });

  describe("card_create", () => {
    it("sends form-encoded payload and normalizes label IDs", async () => {
      const spy = mockFetch({ id: "card_1", name: "My task" });
      const ctx = mockContext(
        {
          operation: "card_create",
          list_id: "list_123",
          card_name: "My task",
          card_desc: "Created from test",
          card_label_ids: "label_1, label_2",
        },
        { credentials: CREDS },
      );

      await TrelloNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.method).toBe("POST");
      expect(opts.headers).toEqual({
        "Content-Type": "application/x-www-form-urlencoded",
      });

      const body = String(opts.body);
      expect(body).toContain("idList=list_123");
      expect(body).toContain("name=My+task");
      expect(body).toContain("idLabels=label_1%2Clabel_2");
    });
  });

  describe("validate", () => {
    it("requires at least one mutable field for board_update", () => {
      const issues = TrelloNode.validate?.({
        operation: "board_update",
        board_id: "board_123",
      });

      expect(issues).toHaveLength(1);
      expect(issues?.[0].error).toBe("invalid_parameter");
    });

    it("requires card_name for card_create", () => {
      const issues = TrelloNode.validate?.({
        operation: "card_create",
        list_id: "list_123",
      });

      expect(issues).toHaveLength(1);
      expect(issues?.[0].error).toBe("parameter_missing");
    });
  });

  describe("error handling", () => {
    it("throws on missing credentials", async () => {
      const ctx = mockContext(
        { operation: "board_list" },
        { credentials: {} },
      );

      expect(TrelloNode.run(ctx)).rejects.toThrow("API key and token");
    });

    it("throws descriptive API errors", async () => {
      mockFetch({ message: "invalid token" }, 401);
      const ctx = mockContext(
        { operation: "board_list" },
        { credentials: CREDS },
      );

      expect(TrelloNode.run(ctx)).rejects.toThrow("401");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(TrelloNode.type).toBe("trello");
      expect(TrelloNode.credentials).toEqual({ type: "trello", required: true });
      expect(TrelloNode.category).toBe("Project Management");
    });

    it("has valid credential definition", () => {
      expect(TrelloCredentials.name).toBe("trello");
      expect(TrelloCredentials.schema_json.properties).toHaveLength(2);
    });
  });
});
