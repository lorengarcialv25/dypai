import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GoogleDocsNode, extractDocumentId, documentToPlainText } from "../google-docs";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetchSeq(...bodies: any[]) {
  let n = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    const b = bodies[Math.min(n++, bodies.length - 1)];
    return new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch);
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

describe("Google Docs Node", () => {
  const creds = { credentials: { auth_type: "oauth2", access_token: "ya29.TOKEN" } };

  describe("extractDocumentId", () => {
    it("pulls the ID out of a full Docs URL", () => {
      expect(extractDocumentId("https://docs.google.com/document/d/1AbC-dEf_123/edit#heading=x"))
        .toBe("1AbC-dEf_123");
    });
    it("passes a bare ID through", () => {
      expect(extractDocumentId("1AbC-dEf_123")).toBe("1AbC-dEf_123");
    });
    it("rejects an empty value", () => {
      expect(() => extractDocumentId("")).toThrow("A document ID or URL is required");
    });
  });

  describe("documentToPlainText", () => {
    it("flattens paragraphs in order", () => {
      const doc = { body: { content: [
        { paragraph: { elements: [{ textRun: { content: "Hola " } }, { textRun: { content: "mundo\n" } }] } },
        { paragraph: { elements: [{ textRun: { content: "Segunda\n" } }] } },
      ] } };
      expect(documentToPlainText(doc)).toBe("Hola mundo\nSegunda\n");
    });

    it("walks table cells too", () => {
      const doc = { body: { content: [
        { table: { tableRows: [{ tableCells: [
          { content: [{ paragraph: { elements: [{ textRun: { content: "celda\n" } }] } }] },
        ] }] } },
      ] } };
      expect(documentToPlainText(doc)).toBe("celda\n");
    });

    it("returns empty string for a document with no body", () => {
      expect(documentToPlainText({})).toBe("");
    });
  });

  it("creates a document through Drive so it lands in a folder", async () => {
    const spy = mockFetchSeq({ id: "doc1", name: "Informe" });
    const ctx = mockContext(
      { operation: "document_create", title: "Informe", folder_id: "fold1" },
      creds
    );
    const result = await GoogleDocsNode.run(ctx);

    expect(result.documentId).toBe("doc1");
    expect(result.url).toBe("https://docs.google.com/document/d/doc1/edit");
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://www.googleapis.com/drive/v3/files");
    const body = JSON.parse(opts.body);
    expect(body.mimeType).toBe("application/vnd.google-apps.document");
    expect(body.parents).toEqual(["fold1"]);
  });

  it("omits parents when no folder is given", async () => {
    const spy = mockFetchSeq({ id: "doc1", name: "Suelto" });
    const ctx = mockContext({ operation: "document_create", title: "Suelto" }, creds);
    await GoogleDocsNode.run(ctx);

    expect(JSON.parse(spy.mock.calls[0][1].body).parents).toBeUndefined();
  });

  it("writes initial content with a second batchUpdate call", async () => {
    const spy = mockFetchSeq({ id: "doc1", name: "Con texto" }, { replies: [{}] });
    const ctx = mockContext(
      { operation: "document_create", title: "Con texto", initial_content: "Primera linea" },
      creds
    );
    await GoogleDocsNode.run(ctx);

    expect(spy.mock.calls).toHaveLength(2);
    const [url, opts] = spy.mock.calls[1];
    expect(url).toBe("https://docs.googleapis.com/v1/documents/doc1:batchUpdate");
    const req = JSON.parse(opts.body).requests[0];
    expect(req.insertText).toEqual({ text: "Primera linea", location: { index: 1 } });
  });

  it("returns flattened text by default on get", async () => {
    const spy = mockFetchSeq({
      documentId: "doc1", title: "Notas",
      body: { content: [{ paragraph: { elements: [{ textRun: { content: "contenido\n" } }] } }] },
    });
    const ctx = mockContext({ operation: "document_get", document_id: "doc1" }, creds);
    const result = await GoogleDocsNode.run(ctx);

    expect(result.content).toBe("contenido\n");
    expect(result.title).toBe("Notas");
    expect(spy.mock.calls[0][0]).toBe("https://docs.googleapis.com/v1/documents/doc1");
  });

  it("returns the raw structure when asked", async () => {
    const doc = { documentId: "doc1", title: "Notas", body: { content: [] } };
    mockFetchSeq(doc);
    const ctx = mockContext(
      { operation: "document_get", document_id: "doc1", output_format: "structured" },
      creds
    );
    expect(await GoogleDocsNode.run(ctx)).toEqual(doc);
  });

  it("accepts a full URL as the document reference", async () => {
    const spy = mockFetchSeq({ documentId: "1XYZ", title: "T", body: { content: [] } });
    const ctx = mockContext(
      { operation: "document_get", document_id: "https://docs.google.com/document/d/1XYZ/edit" },
      creds
    );
    await GoogleDocsNode.run(ctx);

    expect(spy.mock.calls[0][0]).toBe("https://docs.googleapis.com/v1/documents/1XYZ");
  });

  it("appends at the end of the body without needing an index", async () => {
    const spy = mockFetchSeq({ replies: [{}] });
    const ctx = mockContext(
      { operation: "document_append_text", document_id: "doc1", text: "\nAl final" },
      creds
    );
    const result = await GoogleDocsNode.run(ctx);

    expect(result.ok).toBe(true);
    const req = JSON.parse(spy.mock.calls[0][1].body).requests[0];
    expect(req.insertText.endOfSegmentLocation).toEqual({ segmentId: "" });
    expect(req.insertText.location).toBeUndefined();
  });

  it("inserts text at an explicit index", async () => {
    const spy = mockFetchSeq({ replies: [{}] });
    const ctx = mockContext(
      { operation: "document_insert_text", document_id: "doc1", text: "Intro", index: 1 },
      creds
    );
    await GoogleDocsNode.run(ctx);

    const req = JSON.parse(spy.mock.calls[0][1].body).requests[0];
    expect(req.insertText).toEqual({ text: "Intro", location: { index: 1 } });
  });

  it("reports how many occurrences were replaced", async () => {
    const spy = mockFetchSeq({ replies: [{ replaceAllText: { occurrencesChanged: 3 } }] });
    const ctx = mockContext(
      { operation: "document_replace_text", document_id: "doc1", search_text: "{{nombre}}", replace_text: "Ana" },
      creds
    );
    const result = await GoogleDocsNode.run(ctx);

    expect(result.occurrences_changed).toBe(3);
    const req = JSON.parse(spy.mock.calls[0][1].body).requests[0];
    expect(req.replaceAllText.replaceText).toBe("Ana");
    expect(req.replaceAllText.containsText).toEqual({ text: "{{nombre}}", matchCase: true });
  });

  it("treats an empty replacement as a deletion", async () => {
    const spy = mockFetchSeq({ replies: [{ replaceAllText: { occurrencesChanged: 1 } }] });
    const ctx = mockContext(
      { operation: "document_replace_text", document_id: "doc1", search_text: "borrar", match_case: false },
      creds
    );
    await GoogleDocsNode.run(ctx);

    const req = JSON.parse(spy.mock.calls[0][1].body).requests[0];
    expect(req.replaceAllText.replaceText).toBe("");
    expect(req.replaceAllText.containsText.matchCase).toBe(false);
  });

  it("passes raw batch update requests through", async () => {
    const spy = mockFetchSeq({ replies: [{}, {}] });
    const ctx = mockContext(
      {
        operation: "document_batch_update", document_id: "doc1",
        requests: '[{"insertPageBreak":{"location":{"index":1}}},{"insertText":{"text":"x","location":{"index":1}}}]',
      },
      creds
    );
    const result = await GoogleDocsNode.run(ctx);

    expect(result.replies).toHaveLength(2);
    expect(JSON.parse(spy.mock.calls[0][1].body).requests).toHaveLength(2);
  });

  it("rejects batch requests that are not an array", async () => {
    mockFetchSeq({});
    const ctx = mockContext(
      { operation: "document_batch_update", document_id: "doc1", requests: '{"insertPageBreak":{}}' },
      creds
    );
    await expect(GoogleDocsNode.run(ctx)).rejects.toThrow("'requests' must be a JSON array");
  });

  it("deletes through Drive", async () => {
    const spy = mockFetchSeq({});
    const ctx = mockContext({ operation: "document_delete", document_id: "doc1" }, creds);
    const result = await GoogleDocsNode.run(ctx);

    expect(result).toEqual({ ok: true, documentId: "doc1" });
    const [url, opts] = spy.mock.calls[0];
    expect(url).toBe("https://www.googleapis.com/drive/v3/files/doc1");
    expect(opts.method).toBe("DELETE");
  });

  it("normalizes Google auth errors", () => {
    const norm = (message: string) =>
      GoogleDocsNode.normalizeError!({
        error: new Error(message), step: { node_type: "google_docs" }, input: {}, context: {} as any,
      });
    expect(norm("Google Docs API error (401): bad")).toContain("Reconnect your Google account");
    expect(norm("Google Docs API error (404): gone")).toContain("Document not found");
  });

  describe("validate()", () => {
    it("rejects index 0, which is not part of the body", () => {
      const issues = GoogleDocsNode.validate!({ operation: "document_insert_text", index: 0 });
      expect(issues[0].detail).toContain("must be 1 or greater");
    });

    it("accepts index 1", () => {
      expect(GoogleDocsNode.validate!({ operation: "document_insert_text", index: 1 })).toEqual([]);
    });

    it("catches malformed batch update JSON at build time", () => {
      expect(GoogleDocsNode.validate!({ operation: "document_batch_update", requests: "{no json" })[0].detail)
        .toContain("not valid JSON");
      expect(GoogleDocsNode.validate!({ operation: "document_batch_update", requests: '{"a":1}' })[0].detail)
        .toContain("must be a JSON array");
      expect(GoogleDocsNode.validate!({ operation: "document_batch_update", requests: "[]" })).toEqual([]);
    });
  });
});
