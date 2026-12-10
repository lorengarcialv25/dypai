import { afterAll, expect, test } from "bun:test";
import { requestProjectIdStorage, requestSqlStorage } from "../db";
import { signUpload, signDownload } from "../storage-r2";

const keys = ["CLOUDFLARE_R2_ENDPOINT_URL", "CLOUDFLARE_R2_ACCESS_KEY_ID", "CLOUDFLARE_R2_SECRET_ACCESS_KEY", "R2_SIGNED_URL_PROXY_HOST"];
const previous = keys.map(key => process.env[key]);
process.env.CLOUDFLARE_R2_ENDPOINT_URL = "https://account.r2.cloudflarestorage.com";
process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = "test-access";
process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = "test-secret";
process.env.R2_SIGNED_URL_PROXY_HOST = "files.dypai.app";
afterAll(() => keys.forEach((key, i) => {
  if (previous[i] === undefined) delete process.env[key];
  else process.env[key] = previous[i];
}));

// Exercise the real AWS signer and production return values without a database
// or network. This catches virtual-host signing that the fixed upstream rejects.
const database = async (parts: TemplateStringsArray) => {
  const query = parts.join("?");
  if (query.includes("storage.quota")) return [{ used_bytes: 0, limit_bytes: 1000000 }];
  if (query.includes("storage.buckets")) return [{ id: "bucket-id", name: "docs", provider_bucket: "dypai-storage" }];
  if (query.includes("storage.objects")) return [{ name: "folder/mi foto+.txt", metadata: { original_filename: "download.txt" } }];
  throw new Error(`Unexpected query: ${query}`);
};
const inProject = <T>(fn: () => Promise<T>) => requestProjectIdStorage.run("project-a", () => requestSqlStorage.run(database as any, fn));

test("signUpload returns a proxy URL with the bucket and tenant path, still signed for the R2 account", async () => {
  const result = await inProject(() => signUpload({ bucket: "docs", filename: "mi foto+.txt", prefix: "folder", contentType: "text/plain", sizeBytes: 12 }));
  const url = new URL(result.upload_url);
  expect(url.origin).toBe("https://files.dypai.app");
  expect(url.pathname).toBe("/dypai-storage/project-a/docs/folder/mi%20foto%2B.txt");
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain("host");
  expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
  expect(result.file_path).toBe("project-a/docs/folder/mi foto+.txt");
  expect(result.headers).toEqual({ "Content-Type": "text/plain" });
});

test("signDownload uses the proxy and retains attachment and expiry parameters", async () => {
  const result = await inProject(() => signDownload({ bucket: "docs", name: "folder/mi foto+.txt", expiresMinutes: 10 }));
  const url = new URL(result.signed_url);
  expect(url.origin).toBe("https://files.dypai.app");
  expect(url.pathname).toBe("/dypai-storage/project-a/docs/folder/mi%20foto%2B.txt");
  expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="download.txt"');
  expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
  expect(result.expires_in).toBe(600);
});
