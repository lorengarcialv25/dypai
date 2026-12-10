import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { JiraNode, toAdf } from "../jira";
import { PipedriveNode } from "../pipedrive";
import { MondayNode } from "../monday";
import { SalesforceNode, resolveInstanceUrl } from "../salesforce";
import { OdooNode, buildOdooDomain } from "../odoo";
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
function mockFetchStatus(body: any, status: number) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

// ─── Jira ────────────────────────────────────────────────────────

describe("Jira Node", () => {
  const creds = { credentials: { host: "https://emp.atlassian.net", email: "a@b.com", apiToken: "ATATT" } };

  describe("toAdf", () => {
    it("wraps plain text into an ADF document", () => {
      expect(toAdf("hola")).toEqual({
        type: "doc", version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "hola" }] }],
      });
    });
    it("turns each line into its own paragraph", () => {
      expect(toAdf("a\nb").content).toHaveLength(2);
    });
    it("emits an empty paragraph for a blank line", () => {
      expect(toAdf("a\n\nb").content[1]).toEqual({ type: "paragraph", content: [] });
    });
    it("passes an existing ADF object through", () => {
      const doc = { type: "doc", version: 1, content: [] };
      expect(toAdf(doc)).toBe(doc);
    });
    it("returns undefined for empty input", () => {
      expect(toAdf("")).toBeUndefined();
    });
  });

  it("uses HTTP Basic with email and token", async () => {
    const spy = mockFetchSeq({ id: "1", key: "PROJ-1" });
    await JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_create", project_key: "PROJ", issue_type: "Task", summary: "S" },
      creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://emp.atlassian.net/rest/api/3/issue");
    expect(opts.headers.Authorization).toBe(`Basic ${btoa("a@b.com:ATATT")}`);
  });

  it("builds the issue payload with ADF and split labels", async () => {
    const spy = mockFetchSeq({ key: "PROJ-1" });
    await JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_create", project_key: "PROJ", issue_type: "Bug",
        summary: "Fallo", description: "Detalle", labels: "urgente, backend", priority: "High" },
      creds));

    const fields = JSON.parse(spy.mock.calls[0][1].body).fields;
    expect(fields.project).toEqual({ key: "PROJ" });
    expect(fields.issuetype).toEqual({ name: "Bug" });
    expect(fields.description.type).toBe("doc");
    expect(fields.labels).toEqual(["urgente", "backend"]);
    expect(fields.priority).toEqual({ name: "High" });
  });

  it("searches through the token-paginated endpoint", async () => {
    const spy = mockFetchSeq({ issues: [{ key: "A-1" }], nextPageToken: "tok" });
    const result = await JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_search", jql: "project = PROJ", limit: 10 }, creds));

    expect(result.issues).toHaveLength(1);
    expect(result.next_page_token).toBe("tok");
    expect(spy.mock.calls[0][0]).toContain("/search/jql");
  });

  it("echoes the key on update, since Jira answers 204", async () => {
    mockFetchSeq(null);
    const result = await JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_update", issue_key: "PROJ-1", summary: "Nuevo" }, creds));
    expect(result).toEqual({ ok: true, key: "PROJ-1" });
  });

  it("flattens Jira's errorMessages array into the message", async () => {
    mockFetchStatus({ errorMessages: ["Issue does not exist"], errors: {} }, 404);
    await expect(JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_get", issue_key: "X-1" }, creds)))
      .rejects.toThrow("Issue does not exist");
  });

  it("flattens Jira's per-field errors object", async () => {
    mockFetchStatus({ errorMessages: [], errors: { summary: "Field required" } }, 400);
    await expect(JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_create", project_key: "P", issue_type: "Task", summary: "" }, creds)))
      .rejects.toThrow("summary: Field required");
  });

  it("requires a field to change on update", () => {
    expect(JiraNode.validate!({ operation: "issue_update", issue_key: "P-1" })[0].error).toBe("parameter_missing");
    expect(JiraNode.validate!({ operation: "issue_update", issue_key: "P-1", summary: "X" })).toEqual([]);
  });

  it("fails fast on an incomplete credential", async () => {
    await expect(JiraNode.run(mockContext(
      { resource: "issue", operation: "issue_get", issue_key: "A-1" },
      { credentials: { host: "https://x.atlassian.net" } })))
      .rejects.toThrow("credential is incomplete");
  });
});

// ─── Pipedrive ───────────────────────────────────────────────────

describe("Pipedrive Node", () => {
  const creds = { credentials: { apiToken: "TOK" } };

  it("authenticates with the api_token query parameter", async () => {
    const spy = mockFetchSeq({ success: true, data: [] });
    await PipedriveNode.run(mockContext({ resource: "deal", operation: "get_many" }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("https://api.pipedrive.com/v1/deals");
    expect(url).toContain("api_token=TOK");
    expect(opts.headers.Authorization).toBeUndefined();
  });

  it("uses the company subdomain when supplied", async () => {
    const spy = mockFetchSeq({ success: true, data: [] });
    await PipedriveNode.run(mockContext(
      { resource: "deal", operation: "get_many" },
      { credentials: { apiToken: "T", companyDomain: "miempresa" } }));
    expect(spy.mock.calls[0][0]).toContain("https://miempresa.pipedrive.com/api/v1/deals");
  });

  it("names the main field per resource", async () => {
    const spy = mockFetchSeq({ success: true, data: { id: 1 } });
    await PipedriveNode.run(mockContext(
      { resource: "deal", operation: "create", title: "Venta" }, creds));
    expect(JSON.parse(spy.mock.calls[0][1].body).title).toBe("Venta");

    fetchSpy.mockRestore();
    const spy2 = mockFetchSeq({ success: true, data: { id: 2 } });
    await PipedriveNode.run(mockContext(
      { resource: "person", operation: "create", title: "Ana" }, creds));
    expect(JSON.parse(spy2.mock.calls[0][1].body).name).toBe("Ana");
  });

  it("unwraps the data envelope", async () => {
    mockFetchSeq({ success: true, data: { id: 5, title: "Venta" } });
    const result = await PipedriveNode.run(mockContext(
      { resource: "deal", operation: "get", record_id: "5" }, creds));
    expect(result).toEqual({ id: 5, title: "Venta" });
  });

  it("flattens the extra nesting on search results", async () => {
    mockFetchSeq({ success: true, data: { items: [{ item: { id: 1, title: "A" } }] } });
    const result = await PipedriveNode.run(mockContext(
      { resource: "deal", operation: "search", query: "acme" }, creds));
    expect(result.items).toEqual([{ id: 1, title: "A" }]);
  });

  it("treats success:false inside a 200 as an error", async () => {
    mockFetchSeq({ success: false, error: "Deal not found", error_info: "check id" });
    await expect(PipedriveNode.run(mockContext(
      { resource: "deal", operation: "get", record_id: "999" }, creds)))
      .rejects.toThrow("Deal not found");
  });

  it("rejects search on notes, which has no endpoint", () => {
    expect(PipedriveNode.validate!({ operation: "search", resource: "note" })[0].error)
      .toBe("invalid_operation");
  });

  it("requires something to change on update", () => {
    expect(PipedriveNode.validate!({ operation: "update", resource: "deal" })[0].error)
      .toBe("parameter_missing");
  });
});

// ─── Monday.com ──────────────────────────────────────────────────

describe("Monday.com Node", () => {
  const creds = { credentials: { apiToken: "eyJ0" } };

  it("posts GraphQL with the raw token in Authorization", async () => {
    const spy = mockFetchSeq({ data: { boards: [] } });
    await MondayNode.run(mockContext({ operation: "board_get_many" }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://api.monday.com/v2/");
    expect(opts.headers.Authorization).toBe("eyJ0");
    expect(opts.method).toBe("POST");
  });

  it("sends values as GraphQL variables, never inlined in the query", async () => {
    const spy = mockFetchSeq({ data: { create_item: { id: "1" } } });
    await MondayNode.run(mockContext(
      { operation: "item_create", board_id: "123", item_name: 'Con "comillas"' }, creds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.variables.name).toBe('Con "comillas"');
    expect(body.query).not.toContain("comillas");
  });

  it("serialises column values into the JSON string the API expects", async () => {
    const spy = mockFetchSeq({ data: { change_multiple_column_values: { id: "1" } } });
    await MondayNode.run(mockContext(
      { operation: "item_update", board_id: "1", item_id: "2", column_values: { status: { label: "Done" } } },
      creds));

    const vars = JSON.parse(spy.mock.calls[0][1].body).variables;
    expect(vars.cols).toBe('{"status":{"label":"Done"}}');
  });

  it("treats GraphQL errors inside a 200 as failures", async () => {
    mockFetchSeq({ errors: [{ message: "Board not found" }] });
    await expect(MondayNode.run(mockContext({ operation: "board_get_many" }, creds)))
      .rejects.toThrow("Board not found");
  });

  it("unwraps the data envelope and the items page", async () => {
    mockFetchSeq({ data: { boards: [{ items_page: { cursor: "c1", items: [{ id: "1" }] } }] } });
    const result = await MondayNode.run(mockContext(
      { operation: "item_get_many", board_id: "1" }, creds));

    expect(result.items).toEqual([{ id: "1" }]);
    expect(result.cursor).toBe("c1");
  });

  it("explains the complexity budget error", () => {
    const msg = MondayNode.normalizeError!({
      error: new Error("ComplexityException: budget exhausted"),
      step: { node_type: "monday" }, input: {}, context: {} as any,
    });
    expect(msg).toContain("Lower the limit");
  });
});

// ─── Salesforce ──────────────────────────────────────────────────

describe("Salesforce Node", () => {
  const creds = {
    credentials: { access_token: "00D.TOKEN", instance_url: "https://emp.my.salesforce.com" },
  };

  describe("resolveInstanceUrl", () => {
    it("prefers the explicit field", () => {
      expect(resolveInstanceUrl({ instance_url: "https://a.com/" })).toBe("https://a.com");
    });
    it("falls back to the OAuth token payload", () => {
      expect(resolveInstanceUrl({ oauthTokenData: { instance_url: "https://b.com" } })).toBe("https://b.com");
    });
    it("errors when neither is present", () => {
      expect(() => resolveInstanceUrl({})).toThrow("instance URL is missing");
    });
  });

  it("calls the org instance, not the login host", async () => {
    const spy = mockFetchSeq({ records: [], totalSize: 0 });
    await SalesforceNode.run(mockContext({ operation: "query", query: "SELECT Id FROM Account" }, creds));

    expect(spy.mock.calls[0][0]).toContain("https://emp.my.salesforce.com/services/data/v61.0/query");
  });

  it("follows nextRecordsUrl until the limit is reached", async () => {
    const spy = mockFetchSeq(
      { records: [{ Id: "1" }], nextRecordsUrl: "/services/data/v61.0/query/01g-2000", totalSize: 2 },
      { records: [{ Id: "2" }], totalSize: 2 },
    );
    const result = await SalesforceNode.run(mockContext(
      { operation: "query", query: "SELECT Id FROM Account", limit: 10 }, creds));

    expect(result.records).toHaveLength(2);
    expect(spy.mock.calls[1][0]).toBe("https://emp.my.salesforce.com/services/data/v61.0/query/01g-2000");
  });

  it("stops paging once the limit is hit", async () => {
    const spy = mockFetchSeq({ records: [{ Id: "1" }], nextRecordsUrl: "/next", totalSize: 99 });
    const result = await SalesforceNode.run(mockContext(
      { operation: "query", query: "SELECT Id FROM Account", limit: 1 }, creds));

    expect(result.records).toHaveLength(1);
    expect(spy.mock.calls).toHaveLength(1);
  });

  it("reads Salesforce's array-shaped error envelope", async () => {
    mockFetchStatus([{ message: "No such column 'Nope'", errorCode: "INVALID_FIELD" }], 400);
    await expect(SalesforceNode.run(mockContext(
      { operation: "query", query: "SELECT Nope FROM Account" }, creds)))
      .rejects.toThrow("INVALID_FIELD: No such column");
  });

  it("echoes the id on update, since Salesforce answers 204", async () => {
    mockFetchSeq(null);
    const result = await SalesforceNode.run(mockContext(
      { operation: "record_update", sobject: "Account", record_id: "001x", data: { Name: "X" } }, creds));
    expect(result).toEqual({ ok: true, id: "001x", sobject: "Account" });
  });

  it("keeps SOQL and SOSL in their own operations", () => {
    expect(SalesforceNode.validate!({ operation: "query", query: "FIND {a}" })[0].detail)
      .toContain("must start with SELECT");
    expect(SalesforceNode.validate!({ operation: "search", query: "SELECT Id FROM Account" })[0].detail)
      .toContain("must start with FIND");
    expect(SalesforceNode.validate!({ operation: "query", query: "SELECT Id FROM Account" })).toEqual([]);
  });

  it("normalizes an expired session", () => {
    const msg = SalesforceNode.normalizeError!({
      error: new Error("INVALID_SESSION_ID"), step: { node_type: "salesforce" },
      input: {}, context: {} as any,
    });
    expect(msg).toContain("Reconnect the account");
  });
});

// ─── Odoo ────────────────────────────────────────────────────────

describe("Odoo Node", () => {
  const creds = {
    credentials: { url: "https://emp.odoo.com", db: "emp", username: "a@b.com", password: "KEY" },
  };

  describe("buildOdooDomain", () => {
    it("returns an empty domain for no filters", () => {
      expect(buildOdooDomain([])).toEqual([]);
    });
    it("builds triples", () => {
      expect(buildOdooDomain([{ column: "name", operator: "eq", value: "Ana" }]))
        .toEqual([["name", "=", "Ana"]]);
    });
    it("maps like to Odoo's ilike", () => {
      expect(buildOdooDomain([{ column: "n", operator: "like", value: "a" }]))
        .toEqual([["n", "ilike", "a"]]);
    });
    it("uses false for null checks, as Odoo expects", () => {
      expect(buildOdooDomain([{ column: "email", operator: "is_null" }])).toEqual([["email", "=", false]]);
      expect(buildOdooDomain([{ column: "email", operator: "not_null" }])).toEqual([["email", "!=", false]]);
    });
    it("splits a comma string for IN", () => {
      expect(buildOdooDomain([{ column: "id", operator: "in", value: "1,2" }]))
        .toEqual([["id", "in", ["1", "2"]]]);
    });
    it("rejects a missing column and an unknown operator", () => {
      expect(() => buildOdooDomain([{ operator: "eq", value: 1 }])).toThrow("missing 'column'");
      expect(() => buildOdooDomain([{ column: "a", operator: "wat" }])).toThrow("Unsupported filter operator");
    });
  });

  it("logs in first, then calls execute_kw with the numeric uid", async () => {
    const spy = mockFetchSeq({ result: 7 }, { result: [{ id: 1, name: "Ana" }] });
    const result = await OdooNode.run(mockContext(
      { operation: "search_read", model: "res.partner", fields: "id,name" }, creds));

    expect(result.records).toEqual([{ id: 1, name: "Ana" }]);
    expect(spy.mock.calls).toHaveLength(2);

    const login = JSON.parse(spy.mock.calls[0][1].body);
    expect(login.params.service).toBe("common");
    expect(login.params.method).toBe("login");

    const call = JSON.parse(spy.mock.calls[1][1].body);
    expect(call.params.service).toBe("object");
    expect(call.params.args[1]).toBe(7);
    expect(call.params.args[3]).toBe("res.partner");
    expect(call.params.args[4]).toBe("search_read");
  });

  it("fails clearly when Odoo rejects the login", async () => {
    mockFetchSeq({ result: false });
    await expect(OdooNode.run(mockContext(
      { operation: "search_read", model: "res.partner" }, creds)))
      .rejects.toThrow("rejected the login");
  });

  it("surfaces JSON-RPC errors returned inside a 200", async () => {
    mockFetchSeq({ result: 7 }, { error: { data: { name: "odoo.exceptions.AccessError", message: "Sin permiso" } } });
    await expect(OdooNode.run(mockContext(
      { operation: "search_read", model: "res.partner" }, creds)))
      .rejects.toThrow("Sin permiso");
  });

  it("unwraps the single record on read", async () => {
    mockFetchSeq({ result: 7 }, { result: [{ id: 3, name: "Luis" }] });
    const result = await OdooNode.run(mockContext(
      { operation: "read", model: "res.partner", record_id: "3" }, creds));
    expect(result).toEqual({ id: 3, name: "Luis" });
  });

  it("errors when the record does not exist", async () => {
    mockFetchSeq({ result: 7 }, { result: [] });
    await expect(OdooNode.run(mockContext(
      { operation: "read", model: "res.partner", record_id: "999" }, creds)))
      .rejects.toThrow("No res.partner record with ID 999");
  });

  it("flags a model name that is not dotted", () => {
    expect(OdooNode.validate!({ operation: "search_read", model: "partner" })[0].detail)
      .toContain("dotted");
    expect(OdooNode.validate!({ operation: "search_read", model: "res.partner" })).toEqual([]);
  });

  it("fails fast on an incomplete credential", async () => {
    await expect(OdooNode.run(mockContext(
      { operation: "search_read", model: "res.partner" }, { credentials: { url: "https://x" } })))
      .rejects.toThrow("credential is incomplete");
  });
});
