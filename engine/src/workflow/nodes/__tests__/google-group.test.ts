import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GoogleChatNode, spaceName } from "../google-chat";
import { GoogleBigQueryNode, bigQueryRowsToObjects } from "../google-bigquery";
import { YouTubeNode, extractVideoId } from "../youtube";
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

const creds = { credentials: { auth_type: "oauth2", access_token: "ya29.TOKEN" } };

describe("Google Chat Node", () => {
  describe("spaceName", () => {
    it("passes a qualified resource name through", () => {
      expect(spaceName("spaces/AAA")).toBe("spaces/AAA");
    });
    it("prefixes a bare ID", () => {
      expect(spaceName("AAA")).toBe("spaces/AAA");
    });
    it("rejects an empty value", () => {
      expect(() => spaceName("")).toThrow("A space is required");
    });
  });

  it("sends a message to a space", async () => {
    const spy = mockFetchSeq({ name: "spaces/AAA/messages/1", text: "hola" });
    const result = await GoogleChatNode.run(mockContext(
      { operation: "message_send", space: "AAA", text: "hola" }, creds));

    expect(result.name).toBe("spaces/AAA/messages/1");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://chat.googleapis.com/v1/spaces/AAA/messages");
    expect(opts.headers.Authorization).toBe("Bearer ya29.TOKEN");
    expect(JSON.parse(opts.body)).toEqual({ text: "hola" });
  });

  it("threads a reply with the fallback option", async () => {
    const spy = mockFetchSeq({ name: "spaces/AAA/messages/2" });
    await GoogleChatNode.run(mockContext(
      { operation: "message_reply", space: "spaces/AAA", text: "ok", thread_key: "spaces/AAA/threads/T1" },
      creds));

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    expect(JSON.parse(opts.body).thread).toEqual({ name: "spaces/AAA/threads/T1" });
  });

  it("sends an updateMask when editing a message", async () => {
    const spy = mockFetchSeq({ name: "spaces/AAA/messages/1" });
    await GoogleChatNode.run(mockContext(
      { operation: "message_update", message_name: "spaces/AAA/messages/1", text: "editado" }, creds));

    expect(spy.mock.calls[0][0]).toContain("updateMask=text");
    expect(spy.mock.calls[0][1].method).toBe("PATCH");
  });

  it("lists spaces", async () => {
    mockFetchSeq({ spaces: [{ name: "spaces/A" }, { name: "spaces/B" }], nextPageToken: "t" });
    const result = await GoogleChatNode.run(mockContext({ operation: "space_get_many" }, creds));

    expect(result.spaces).toHaveLength(2);
    expect(result.next_page_token).toBe("t");
  });
});

describe("Google BigQuery Node", () => {
  describe("bigQueryRowsToObjects", () => {
    const schema = {
      fields: [
        { name: "name", type: "STRING" },
        { name: "hits", type: "INTEGER" },
        { name: "active", type: "BOOLEAN" },
      ],
    };

    it("zips positional cells against the schema and restores types", () => {
      const rows = [{ f: [{ v: "Ana" }, { v: "42" }, { v: "true" }] }];
      expect(bigQueryRowsToObjects(schema, rows))
        .toEqual([{ name: "Ana", hits: 42, active: true }]);
    });

    it("keeps nulls as null", () => {
      const rows = [{ f: [{ v: null }, { v: null }, { v: null }] }];
      expect(bigQueryRowsToObjects(schema, rows))
        .toEqual([{ name: null, hits: null, active: null }]);
    });

    it("handles repeated fields", () => {
      const s = { fields: [{ name: "tags", type: "STRING", mode: "REPEATED" }] };
      const rows = [{ f: [{ v: [{ v: "a" }, { v: "b" }] }] }];
      expect(bigQueryRowsToObjects(s, rows)).toEqual([{ tags: ["a", "b"] }]);
    });

    it("handles nested records", () => {
      const s = { fields: [{ name: "user", type: "RECORD", fields: [{ name: "id", type: "INTEGER" }] }] };
      const rows = [{ f: [{ v: { f: [{ v: "7" }] } }] }];
      expect(bigQueryRowsToObjects(s, rows)).toEqual([{ user: { id: 7 } }]);
    });

    it("returns nothing when there are no rows", () => {
      expect(bigQueryRowsToObjects(schema, undefined)).toEqual([]);
    });
  });

  const bqCreds = { credentials: { auth_type: "oauth2", access_token: "ya29.T", project_id: "proj" } };

  it("runs a query and converts the rows", async () => {
    const spy = mockFetchSeq({
      jobComplete: true,
      schema: { fields: [{ name: "n", type: "INTEGER" }] },
      rows: [{ f: [{ v: "1" }] }, { f: [{ v: "2" }] }],
      totalRows: "2",
      totalBytesProcessed: "1024",
      jobReference: { jobId: "job1" },
    });
    const result = await GoogleBigQueryNode.run(mockContext(
      { operation: "query", query: "SELECT n FROM t" }, bqCreds));

    expect(result.rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect(result.total_rows).toBe(2);
    expect(result.bytes_processed).toBe(1024);
    expect(spy.mock.calls[0][0]).toBe("https://bigquery.googleapis.com/bigquery/v2/projects/proj/queries");
    expect(JSON.parse(spy.mock.calls[0][1].body).useLegacySql).toBe(false);
  });

  it("converts named parameters into BigQuery's typed shape", async () => {
    const spy = mockFetchSeq({ jobComplete: true, schema: { fields: [] }, rows: [] });
    await GoogleBigQueryNode.run(mockContext(
      { operation: "query", query: "SELECT * FROM t WHERE c=@country AND n>@min",
        query_parameters: { country: "ES", min: 10 } },
      bqCreds));

    const body = JSON.parse(spy.mock.calls[0][1].body);
    expect(body.parameterMode).toBe("NAMED");
    expect(body.queryParameters).toEqual([
      { name: "country", parameterType: { type: "STRING" }, parameterValue: { value: "ES" } },
      { name: "min", parameterType: { type: "INT64" }, parameterValue: { value: "10" } },
    ]);
  });

  it("fetches results by job ID when the query is still running", async () => {
    const spy = mockFetchSeq(
      { jobComplete: false, jobReference: { jobId: "job9" } },
      { jobComplete: true, schema: { fields: [{ name: "a", type: "STRING" }] }, rows: [{ f: [{ v: "x" }] }] },
    );
    const result = await GoogleBigQueryNode.run(mockContext(
      { operation: "query", query: "SELECT a FROM big" }, bqCreds));

    expect(result.rows).toEqual([{ a: "x" }]);
    expect(spy.mock.calls[1][0]).toContain("/queries/job9");
  });

  it("fails clearly if the job never completes", async () => {
    mockFetchSeq({ jobComplete: false, jobReference: { jobId: "job9" } });
    await expect(GoogleBigQueryNode.run(mockContext(
      { operation: "query", query: "SELECT 1" }, bqCreds)))
      .rejects.toThrow("still running");
  });

  it("surfaces per-row insert errors hidden inside a 200", async () => {
    mockFetchSeq({ insertErrors: [{ index: 1, errors: [{ message: "no such field: foo" }] }] });
    await expect(GoogleBigQueryNode.run(mockContext(
      { operation: "insert_rows", dataset_id: "d", table_id: "t", rows: [{ a: 1 }, { foo: 2 }] }, bqCreds)))
      .rejects.toThrow("no such field: foo");
  });

  it("wraps each row in `json` for insertAll", async () => {
    const spy = mockFetchSeq({});
    const result = await GoogleBigQueryNode.run(mockContext(
      { operation: "insert_rows", dataset_id: "d", table_id: "t", rows: [{ a: 1 }] }, bqCreds));

    expect(result).toEqual({ ok: true, rows_inserted: 1 });
    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ rows: [{ json: { a: 1 } }] });
  });

  it("requires a project from the step or the credential", async () => {
    await expect(GoogleBigQueryNode.run(mockContext(
      { operation: "query", query: "SELECT 1" },
      { credentials: { auth_type: "oauth2", access_token: "T" } })))
      .rejects.toThrow("project ID is required");
  });

  it("steers authors away from interpolating values into SQL", () => {
    const issues = GoogleBigQueryNode.validate!({ operation: "query", query: "SELECT * WHERE a='${x}'" });
    expect(issues[0].detail).toContain("@name query parameters");
  });
});

describe("YouTube Node", () => {
  describe("extractVideoId", () => {
    it("reads a watch URL", () => {
      expect(extractVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1")).toBe("dQw4w9WgXcQ");
    });
    it("reads a short link", () => {
      expect(extractVideoId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    });
    it("reads a shorts link", () => {
      expect(extractVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    });
    it("throws on a URL it cannot read, rather than sending it as an ID", () => {
      expect(() => extractVideoId("https://example.com/nada")).toThrow("Could not read a video ID");
    });
    it("reads an embed URL", () => {
      expect(extractVideoId("https://www.youtube.com/embed/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    });
    it("passes a bare ID through", () => {
      expect(extractVideoId("dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    });
    it("rejects an empty value", () => {
      expect(() => extractVideoId("")).toThrow("video ID or URL is required");
    });
  });

  it("caps maxResults at the API limit of 50", async () => {
    const spy = mockFetchSeq({ items: [] });
    await YouTubeNode.run(mockContext(
      { resource: "video", operation: "video_search", query: "bun", limit: 500 }, creds));

    expect(spy.mock.calls[0][0]).toContain("maxResults=50");
  });

  it("unwraps the single item on video_get", async () => {
    mockFetchSeq({ items: [{ id: "v1", snippet: { title: "T" } }] });
    const result = await YouTubeNode.run(mockContext(
      { resource: "video", operation: "video_get", video_id: "https://youtu.be/v1x2y3" }, creds));

    expect(result.id).toBe("v1");
  });

  it("errors instead of returning undefined when nothing matches", async () => {
    mockFetchSeq({ items: [] });
    await expect(YouTubeNode.run(mockContext(
      { resource: "video", operation: "video_get", video_id: "v1" }, creds)))
      .rejects.toThrow("Video not found");
  });

  it("merges the current snippet on update so unsent fields are not wiped", async () => {
    const spy = mockFetchSeq(
      { items: [{ snippet: { title: "Viejo", description: "Desc", categoryId: "22", tags: ["a"] } }] },
      { id: "v1" },
    );
    await YouTubeNode.run(mockContext(
      { resource: "video", operation: "video_update", video_id: "v1", title: "Nuevo" }, creds));

    const body = JSON.parse(spy.mock.calls[1][1].body);
    expect(body.snippet.title).toBe("Nuevo");
    // Untouched fields survive because the current snippet was read first.
    expect(body.snippet.description).toBe("Desc");
    expect(body.snippet.tags).toEqual(["a"]);
  });

  it("rates a video through the dedicated endpoint", async () => {
    const spy = mockFetchSeq(null);
    const result = await YouTubeNode.run(mockContext(
      { resource: "video", operation: "video_rate", video_id: "v1", rating: "like" }, creds));

    expect(result).toEqual({ ok: true, id: "v1", rating: "like" });
    expect(spy.mock.calls[0][0]).toContain("/videos/rate?id=v1&rating=like");
  });

  it("adds a video to a playlist with the right resource kind", async () => {
    const spy = mockFetchSeq({ id: "pi1" });
    await YouTubeNode.run(mockContext(
      { resource: "playlist", operation: "playlist_add_video", playlist_id: "PL1", video_id: "https://youtu.be/dQw4w9WgXcQ" },
      creds));

    const snippet = JSON.parse(spy.mock.calls[0][1].body).snippet;
    expect(snippet.playlistId).toBe("PL1");
    expect(snippet.resourceId).toEqual({ kind: "youtube#video", videoId: "dQw4w9WgXcQ" });
  });

  it("explains the quota error, which is the usual YouTube 403", () => {
    const msg = YouTubeNode.normalizeError!({
      error: new Error("YouTube API error (403): quota exceeded"),
      step: { node_type: "youtube" }, input: {}, context: {} as any,
    });
    expect(msg).toContain("10,000 daily budget");
  });
});
