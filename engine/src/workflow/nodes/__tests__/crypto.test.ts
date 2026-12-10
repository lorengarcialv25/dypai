import { describe, it, expect } from "bun:test";
import { CryptoNode } from "../crypto";
import { mockContext } from "./helpers";

describe("Crypto Node", () => {
  describe("hash operation", () => {
    it("hashes with SHA-256 hex", async () => {
      const ctx = mockContext({ operation: "hash", value: "hello", algorithm: "sha256", encoding: "hex" });
      const result = await CryptoNode.run(ctx);
      expect(result.hash).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
      expect(result.algorithm).toBe("sha256");
    });

    it("hashes with SHA-256 base64", async () => {
      const ctx = mockContext({ operation: "hash", value: "hello", algorithm: "sha256", encoding: "base64" });
      const result = await CryptoNode.run(ctx);
      expect(result.encoding).toBe("base64");
      expect(result.hash).toBeTruthy();
    });

    it("hashes with MD5", async () => {
      const ctx = mockContext({ operation: "hash", value: "hello", algorithm: "md5", encoding: "hex" });
      const result = await CryptoNode.run(ctx);
      expect(result.hash).toBe("5d41402abc4b2a76b9719d911017c592");
    });

    it("throws without value", async () => {
      const ctx = mockContext({ operation: "hash", value: "", algorithm: "sha256" });
      expect(CryptoNode.run(ctx)).rejects.toThrow("Value is required");
    });
  });

  describe("hmac operation", () => {
    it("creates HMAC with secret", async () => {
      const ctx = mockContext({ operation: "hmac", value: "hello", secret: "my-secret", algorithm: "sha256", encoding: "hex" });
      const result = await CryptoNode.run(ctx);
      expect(result.hmac).toBeTruthy();
      expect(typeof result.hmac).toBe("string");
    });

    it("throws without secret", async () => {
      const ctx = mockContext({ operation: "hmac", value: "hello", algorithm: "sha256" });
      expect(CryptoNode.run(ctx)).rejects.toThrow("Secret key is required");
    });

    it("produces different output with different secrets", async () => {
      const ctx1 = mockContext({ operation: "hmac", value: "hello", secret: "secret1", algorithm: "sha256", encoding: "hex" });
      const ctx2 = mockContext({ operation: "hmac", value: "hello", secret: "secret2", algorithm: "sha256", encoding: "hex" });
      const r1 = await CryptoNode.run(ctx1);
      const r2 = await CryptoNode.run(ctx2);
      expect(r1.hmac).not.toBe(r2.hmac);
    });
  });

  describe("base64 operations", () => {
    it("encodes to base64", async () => {
      const ctx = mockContext({ operation: "base64_encode", value: "hello world" });
      const result = await CryptoNode.run(ctx);
      expect(result.encoded).toBe("aGVsbG8gd29ybGQ=");
    });

    it("decodes from base64", async () => {
      const ctx = mockContext({ operation: "base64_decode", value: "aGVsbG8gd29ybGQ=" });
      const result = await CryptoNode.run(ctx);
      expect(result.decoded).toBe("hello world");
    });
  });

  describe("random operation", () => {
    it("generates hex string of correct length", async () => {
      const ctx = mockContext({ operation: "random", random_length: 16, random_type: "hex" });
      const result = await CryptoNode.run(ctx);
      expect(result.random).toHaveLength(16);
      expect(/^[0-9a-f]+$/.test(result.random)).toBe(true);
    });

    it("generates alphanumeric string", async () => {
      const ctx = mockContext({ operation: "random", random_length: 20, random_type: "alphanumeric" });
      const result = await CryptoNode.run(ctx);
      expect(result.random).toHaveLength(20);
      expect(/^[A-Za-z0-9]+$/.test(result.random)).toBe(true);
    });
  });

  describe("uuid operation", () => {
    it("generates valid UUID v4", async () => {
      const ctx = mockContext({ operation: "uuid" });
      const result = await CryptoNode.run(ctx);
      expect(result.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it("generates unique UUIDs", async () => {
      const ctx1 = mockContext({ operation: "uuid" });
      const ctx2 = mockContext({ operation: "uuid" });
      const r1 = await CryptoNode.run(ctx1);
      const r2 = await CryptoNode.run(ctx2);
      expect(r1.uuid).not.toBe(r2.uuid);
    });
  });
});
