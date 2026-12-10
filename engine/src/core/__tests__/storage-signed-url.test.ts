import { afterEach, describe, expect, test } from "bun:test";
import { rewriteStorageSignedUrl } from "../storage-signed-url";

const originalHost = process.env.R2_SIGNED_URL_PROXY_HOST;
afterEach(() => {
  if (originalHost === undefined) delete process.env.R2_SIGNED_URL_PROXY_HOST;
  else process.env.R2_SIGNED_URL_PROXY_HOST = originalHost;
});

describe("storage signed URL transport", () => {
  test("preserves the signed path and query byte for byte", () => {
    process.env.R2_SIGNED_URL_PROXY_HOST = " files.dypai.app ";
    const suffix = "/bucket/folder//mi%20foto%2B%25.png?X-Amz-Credential=a%2Fauto&response-content-disposition=attachment%3B%20filename%3D%22foto.png%22&X-Amz-Signature=abc";
    expect(rewriteStorageSignedUrl(`https://account.r2.cloudflarestorage.com${suffix}`))
      .toBe(`https://files.dypai.app${suffix}`);
  });

  test("does not normalize encoded dot segments or escape sequences", () => {
    process.env.R2_SIGNED_URL_PROXY_HOST = "files.dypai.app";
    const suffix = "/bucket/%2e/file%2f.txt?x=%2f&x=%2F";
    expect(rewriteStorageSignedUrl(`https://account.r2.cloudflarestorage.com${suffix}`))
      .toBe(`https://files.dypai.app${suffix}`);
  });

  test("leaves direct URLs available when the proxy is disabled", () => {
    const url = "https://account.r2.cloudflarestorage.com/bucket/key?sig=abc";
    delete process.env.R2_SIGNED_URL_PROXY_HOST;
    expect(rewriteStorageSignedUrl(url)).toBe(url);
    process.env.R2_SIGNED_URL_PROXY_HOST = "  ";
    expect(rewriteStorageSignedUrl(url)).toBe(url);
  });

  test("does not rewrite unrelated domains or bucket virtual hosts", () => {
    process.env.R2_SIGNED_URL_PROXY_HOST = "files.dypai.app";
    for (const url of [
      "https://static.dypai.app/key", "https://example.com/key",
      "https://account.r2.cloudflarestorage.com.evil.test/key",
      "https://bucket.account.r2.cloudflarestorage.com/key",
    ]) expect(rewriteStorageSignedUrl(url)).toBe(url);
  });

  test("rejects malformed proxy configuration", () => {
    for (const host of ["https://files.dypai.app", "files.dypai.app/path", "user@files.dypai.app", "files.dypai.app?x=1"]) {
      process.env.R2_SIGNED_URL_PROXY_HOST = host;
      expect(() => rewriteStorageSignedUrl("https://account.r2.cloudflarestorage.com/key")).toThrow("hostname");
    }
  });
});
