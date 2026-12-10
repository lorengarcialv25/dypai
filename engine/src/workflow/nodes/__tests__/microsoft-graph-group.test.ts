import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { MicrosoftOneDriveNode } from "../microsoft-onedrive";
import { MicrosoftTeamsNode } from "../microsoft-teams";
import { MicrosoftSharePointNode } from "../microsoft-sharepoint";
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
const GRAPH = "https://graph.microsoft.com/v1.0";

describe("Microsoft OneDrive Node", () => {
  it("uploads by path so the file is created or replaced in one call", async () => {
    const spy = mockFetch({ id: "f1", name: "informe.txt" });
    const ctx = mockContext(
      { resource: "file", operation: "file_upload", parent_id: "fold1", filename: "informe.txt", content: "hola" },
      creds
    );
    const result = await MicrosoftOneDriveNode.run(ctx);

    expect(result.id).toBe("f1");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe(`${GRAPH}/me/drive/items/fold1:/informe.txt:/content`);
    expect(opts.method).toBe("PUT");
    expect(opts.body).toBe("hola");
  });

  it("uploads to the drive root when no parent is given", async () => {
    const spy = mockFetch({ id: "f1" });
    await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_upload", filename: "a.txt", content: "x" }, creds));
    expect(spy.mock.calls[0][0]).toBe(`${GRAPH}/me/drive/root:/a.txt:/content`);
  });

  it("returns Graph's direct download URL instead of the file bytes", async () => {
    const spy = mockFetch({
      id: "f1", name: "a.pdf", size: 1024,
      "@microsoft.graph.downloadUrl": "https://dl.example/abc",
    });
    const result = await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_download_url", item_id: "f1" }, creds));

    expect(result.download_url).toBe("https://dl.example/abc");
    expect(result.size).toBe(1024);
    expect(spy.mock.calls[0][0]).toContain("%40microsoft.graph.downloadUrl");
  });

  it("escapes quotes in the search term", async () => {
    const spy = mockFetch({ value: [{ id: "f1" }] });
    const result = await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_search", query: "informe'2026", limit: 5 }, creds));

    expect(result.items).toHaveLength(1);
    expect(spy.mock.calls[0][0]).toContain("informe''2026");
  });

  it("reports a copy as started, since Graph answers asynchronously", async () => {
    mockFetch(null, 202);
    const result = await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_copy", item_id: "f1", parent_id: "fold2" }, creds));
    expect(result).toEqual({ ok: true, id: "f1", status: "copy_started" });
  });

  it("renames and moves through a single PATCH", async () => {
    const spy = mockFetch({ id: "f1", name: "nuevo.txt" });
    await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_move", item_id: "f1", new_name: "nuevo.txt", destination_id: "fold2" },
      creds));

    const [url, opts] = spy.mock.calls[0];
    expect(opts.method).toBe("PATCH");
    expect(url).toBe(`${GRAPH}/me/drive/items/f1`);
    expect(JSON.parse(opts.body)).toEqual({ parentReference: { id: "fold2" }, name: "nuevo.txt" });
  });

  it("refuses a move that neither renames nor relocates", async () => {
    mockFetch({});
    await expect(MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_move", item_id: "f1" }, creds)))
      .rejects.toThrow("new_name");
  });

  it("creates a share link and flattens the response", async () => {
    mockFetch({ link: { webUrl: "https://share/abc", type: "view", scope: "organization" } });
    const result = await MicrosoftOneDriveNode.run(mockContext(
      { resource: "file", operation: "file_share", item_id: "f1" }, creds));

    expect(result.url).toBe("https://share/abc");
    expect(result.scope).toBe("organization");
  });

  it("creates folders with a conflict behaviour so a name clash does not 409", async () => {
    const spy = mockFetch({ id: "fold1", name: "Docs" });
    await MicrosoftOneDriveNode.run(mockContext(
      { resource: "folder", operation: "folder_create", folder_name: "Docs" }, creds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.folder).toEqual({});
    expect(body["@microsoft.graph.conflictBehavior"]).toBe("rename");
  });

  it("targets another user's drive from the credential", async () => {
    const spy = mockFetch({ value: [] });
    await MicrosoftOneDriveNode.run(mockContext(
      { resource: "folder", operation: "folder_children" },
      { credentials: { access_token: "T", userPrincipalName: "otro@empresa.com" } }));

    expect(spy.mock.calls[0][0]).toContain("/users/otro%40empresa.com/drive/root/children");
  });

  it("normalizes a name clash", () => {
    const msg = MicrosoftOneDriveNode.normalizeError!({
      error: new Error("... [nameAlreadyExists] ..."), step: { node_type: "microsoft_onedrive" },
      input: {}, context: {} as any,
    });
    expect(msg).toContain("already exists");
  });
});

describe("Microsoft Teams Node", () => {
  it("posts an HTML message to a channel", async () => {
    const spy = mockFetch({ id: "m1" });
    const ctx = mockContext(
      { resource: "channel_message", operation: "channel_message_send",
        team_id: "t1", channel_id: "c1", content: "<b>Hola</b>" },
      creds
    );
    const result = await MicrosoftTeamsNode.run(ctx);

    expect(result.id).toBe("m1");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe(`${GRAPH}/teams/t1/channels/c1/messages`);
    expect(JSON.parse(opts.body).body).toEqual({ contentType: "html", content: "<b>Hola</b>" });
  });

  it("switches to plain text when asked", async () => {
    const spy = mockFetch({ id: "m1" });
    await MicrosoftTeamsNode.run(mockContext(
      { resource: "channel_message", operation: "channel_message_send",
        team_id: "t1", channel_id: "c1", content: "plano", html: false }, creds));
    expect(JSON.parse(spy.mock.calls[0][1].body).body.contentType).toBe("text");
  });

  it("replies under the root message", async () => {
    const spy = mockFetch({ id: "r1" });
    await MicrosoftTeamsNode.run(mockContext(
      { resource: "channel_message", operation: "channel_message_reply",
        team_id: "t1", channel_id: "c1", message_id: "m1", content: "ok" }, creds));

    expect(spy.mock.calls[0][0]).toBe(`${GRAPH}/teams/t1/channels/c1/messages/m1/replies`);
  });

  it("lists the teams the user belongs to", async () => {
    const spy = mockFetch({ value: [{ id: "t1" }, { id: "t2" }] });
    const result = await MicrosoftTeamsNode.run(mockContext(
      { resource: "team", operation: "team_get_many" }, creds));

    expect(result.teams).toHaveLength(2);
    expect(spy.mock.calls[0][0]).toContain("/me/joinedTeams");
  });

  it("sends a 1:1 chat message", async () => {
    const spy = mockFetch({ id: "m1" });
    await MicrosoftTeamsNode.run(mockContext(
      { resource: "chat_message", operation: "chat_message_send", chat_id: "19:abc@thread.v2", content: "hola" },
      creds));

    expect(spy.mock.calls[0][0]).toBe(`${GRAPH}/chats/19%3Aabc%40thread.v2/messages`);
  });

  it("creates a channel with an optional description", async () => {
    const spy = mockFetch({ id: "c1", displayName: "General" });
    await MicrosoftTeamsNode.run(mockContext(
      { resource: "channel", operation: "channel_create", team_id: "t1",
        channel_name: "Avisos", channel_description: "Solo anuncios" }, creds));

    expect(JSON.parse(spy.mock.calls[0][1].body))
      .toEqual({ displayName: "Avisos", description: "Solo anuncios" });
  });

  it("explains the consent requirement on 403", () => {
    const msg = MicrosoftTeamsNode.normalizeError!({
      error: new Error("Graph error (403)"), step: { node_type: "microsoft_teams" },
      input: {}, context: {} as any,
    });
    expect(msg).toContain("admin consent");
  });
});

describe("Microsoft SharePoint Node", () => {
  it("expands fields when reading an item, or columns come back empty", async () => {
    const spy = mockFetch({ id: "1", fields: { Title: "Ticket" } });
    const result = await MicrosoftSharePointNode.run(mockContext(
      { resource: "item", operation: "item_get", site_id: "s1", list_id: "l1", item_id: "1" }, creds));

    expect(result.fields.Title).toBe("Ticket");
    expect(spy.mock.calls[0][0]).toContain("%24expand=fields");
  });

  it("wraps the payload in `fields` when creating an item", async () => {
    const spy = mockFetch({ id: "1" });
    await MicrosoftSharePointNode.run(mockContext(
      { resource: "item", operation: "item_create", site_id: "s1", list_id: "l1", fields: { Title: "Nuevo" } },
      creds));

    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ fields: { Title: "Nuevo" } });
  });

  it("PATCHes /fields on update, since the item itself ignores column changes", async () => {
    const spy = mockFetch({ Title: "Cambiado" });
    await MicrosoftSharePointNode.run(mockContext(
      { resource: "item", operation: "item_update", site_id: "s1", list_id: "l1", item_id: "1",
        fields: { Title: "Cambiado" } }, creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe(`${GRAPH}/sites/s1/lists/l1/items/1/fields`);
    expect(opts.method).toBe("PATCH");
    expect(JSON.parse(opts.body)).toEqual({ Title: "Cambiado" });
  });

  it("adds the ConsistencyLevel header only when filtering", async () => {
    const spy = mockFetch({ value: [] });
    await MicrosoftSharePointNode.run(mockContext(
      { resource: "item", operation: "item_get_many", site_id: "s1", list_id: "l1",
        filter: "fields/Status eq 'Abierto'" }, creds));
    expect(spy.mock.calls[0][1].headers.ConsistencyLevel).toBe("eventual");

    fetchSpy.mockRestore();
    const spy2 = mockFetch({ value: [] });
    await MicrosoftSharePointNode.run(mockContext(
      { resource: "item", operation: "item_get_many", site_id: "s1", list_id: "l1" }, creds));
    expect(spy2.mock.calls[0][1].headers.ConsistencyLevel).toBeUndefined();
  });

  it("searches sites", async () => {
    const spy = mockFetch({ value: [{ id: "s1" }] });
    const result = await MicrosoftSharePointNode.run(mockContext(
      { resource: "site", operation: "site_search", query: "ventas" }, creds));

    expect(result.sites).toHaveLength(1);
    expect(spy.mock.calls[0][0]).toContain("search=ventas");
  });

  it("uploads into the default document library", async () => {
    const spy = mockFetch({ id: "f1" });
    await MicrosoftSharePointNode.run(mockContext(
      { resource: "file", operation: "file_upload", site_id: "s1", filename: "acta.txt", content: "texto" },
      creds));

    expect(spy.mock.calls[0][0]).toBe(`${GRAPH}/sites/s1/drive/root:/acta.txt:/content`);
  });

  it("catches malformed field JSON at build time", () => {
    expect(MicrosoftSharePointNode.validate!({ operation: "item_create", fields: "{nope" })[0].detail)
      .toContain("not valid JSON");
    expect(MicrosoftSharePointNode.validate!({ operation: "item_create", fields: '{"a":1}' })).toEqual([]);
  });
});
