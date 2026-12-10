import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GoogleDriveNode, GoogleDriveCredentials } from "../google-drive";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200, asJson = true) {
  if (asJson) {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      })
    );
  } else {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status })
    );
  }
  return fetchSpy;
}

afterEach(() => {
  fetchSpy?.mockRestore?.();
});

const CREDS = { auth_type: "oauth2", access_token: "ya29.test-token" };

describe("Google Drive Node", () => {
  it("declares BYO oauth credentials", () => {
    expect(GoogleDriveCredentials.name).toBe("google_drive");
    expect(GoogleDriveCredentials.auth_method).toBe("oauth2");
    expect(GoogleDriveCredentials.oauth2_config?.client_mode).toBe("user");
    expect(GoogleDriveNode.type).toBe("google_drive");
  });

  describe("list_files", () => {
    it("lists files with folder filter and shared drives", async () => {
      const spy = mockFetch({
        files: [
          {
            id: "f1",
            name: "Invoice.pdf",
            mimeType: "application/pdf",
            parents: ["folder1"],
            modifiedTime: "2026-01-01T00:00:00.000Z",
            size: "123",
            webViewLink: "https://drive.google.com/file/d/f1",
          },
        ],
        nextPageToken: "next-1",
      });

      const ctx = mockContext(
        {
          operation: "list_files",
          folder_id: "folder1",
          page_size: 25,
          include_shared_drives: true,
        },
        { credentials: CREDS }
      );

      const result = await GoogleDriveNode.run(ctx);
      const [url, init] = spy.mock.calls[0];
      expect(String(url)).toContain("/drive/v3/files?");
      expect(String(url)).toContain("supportsAllDrives=true");
      expect(String(url)).toContain("folder1");
      expect(String(url)).toContain("in+parents");
      expect((init as RequestInit).headers).toMatchObject({
        Authorization: "Bearer ya29.test-token",
      });
      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe("Invoice.pdf");
      expect(result.next_page_token).toBe("next-1");
    });

    it("surfaces 403 with helpful message", async () => {
      mockFetch({ error: { message: "Insufficient Permission" } }, 403);
      const ctx = mockContext({ operation: "list_files" }, { credentials: CREDS });
      await expect(GoogleDriveNode.run(ctx)).rejects.toThrow(/403.*scopes|API/i);
    });
  });

  describe("upload_file", () => {
    it("uploads multipart base64 content", async () => {
      const spy = mockFetch({
        id: "up1",
        name: "hello.txt",
        mimeType: "text/plain",
        parents: ["folder1"],
        size: "5",
      });

      const content = btoa("hello");
      const ctx = mockContext(
        {
          operation: "upload_file",
          file_name: "hello.txt",
          mime_type: "text/plain",
          folder_id: "folder1",
          content_base64: content,
        },
        { credentials: CREDS }
      );

      const result = await GoogleDriveNode.run(ctx);
      const [url, init] = spy.mock.calls[0];
      expect(String(url)).toContain("/upload/drive/v3/files?");
      expect(String(url)).toContain("uploadType=multipart");
      expect((init as RequestInit).method).toBe("POST");
      expect(result.id).toBe("up1");
      expect(result.name).toBe("hello.txt");
    });
  });

  describe("download_file", () => {
    it("downloads binary media as base64", async () => {
      fetchSpy = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: "f1",
              name: "a.txt",
              mimeType: "text/plain",
              size: "5",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
        .mockResolvedValueOnce(new Response("hello", { status: 200 }));

      const ctx = mockContext(
        { operation: "download_file", file_id: "f1" },
        { credentials: CREDS }
      );
      const result = await GoogleDriveNode.run(ctx);
      expect(result.content_base64).toBe(btoa("hello"));
      expect(result.name).toBe("a.txt");
      expect(String(fetchSpy.mock.calls[1][0])).toContain("alt=media");
    });

    it("exports Google Docs", async () => {
      fetchSpy = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: "doc1",
              name: "Notes",
              mimeType: "application/vnd.google-apps.document",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
        .mockResolvedValueOnce(new Response("docx-bytes", { status: 200 }));

      const ctx = mockContext(
        { operation: "download_file", file_id: "doc1" },
        { credentials: CREDS }
      );
      const result = await GoogleDriveNode.run(ctx);
      expect(String(fetchSpy.mock.calls[1][0])).toContain("/export?");
      expect(result.mime_type).toContain("wordprocessingml");
      expect(result.content_base64).toBeTruthy();
    });
  });
});
