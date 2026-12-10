import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Node Definition ──────────────────────────────────────────────

export const CryptoNode = defineNode({
  type: "crypto",
  displayName: "Crypto / Hash",
  description: "Cryptographic operations: hash, HMAC, encode/decode, random string generation.",
  icon: "lucide:shield-check",
  color: "#10b981",
  version: "0.0.1",
  category: "Core",

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "hash",
      options: [
        { name: "Hash", value: "hash", description: "Hash a string (SHA-256, SHA-512, MD5)." },
        { name: "HMAC", value: "hmac", description: "Create HMAC signature for webhook verification." },
        { name: "Base64 Encode", value: "base64_encode" },
        { name: "Base64 Decode", value: "base64_decode" },
        { name: "Random String", value: "random", description: "Generate a cryptographically secure random string." },
        { name: "UUID", value: "uuid", description: "Generate a v4 UUID." },
      ],
      visibility: "both",
    },

    // ── Hash / HMAC input ──
    {
      name: "value",
      displayName: "Value",
      type: "string",
      description: "The string to hash, encode, or decode.",
      displayOptions: { show: { operation: ["hash", "hmac", "base64_encode", "base64_decode"] } },
      visibility: "both",
    },

    // ── Hash algorithm ──
    {
      name: "algorithm",
      displayName: "Algorithm",
      type: "options",
      default: "sha256",
      options: [
        { name: "SHA-256", value: "sha256" },
        { name: "SHA-512", value: "sha512" },
        { name: "SHA-1", value: "sha1" },
        { name: "MD5", value: "md5" },
      ],
      displayOptions: { show: { operation: ["hash", "hmac"] } },
      visibility: "both",
    },

    // ── Hash encoding ──
    {
      name: "encoding",
      displayName: "Output Encoding",
      type: "options",
      default: "hex",
      options: [
        { name: "Hex", value: "hex" },
        { name: "Base64", value: "base64" },
      ],
      displayOptions: { show: { operation: ["hash", "hmac"] } },
      visibility: "both",
    },

    // ── HMAC secret ──
    {
      name: "secret",
      displayName: "Secret Key",
      type: "string",
      description: "Secret key for HMAC signing.",
      displayOptions: { show: { operation: ["hmac"] } },
      visibility: "both",
    },

    // ── Random string options ──
    {
      name: "random_length",
      displayName: "Length",
      type: "number",
      default: 32,
      description: "Length of the random string.",
      displayOptions: { show: { operation: ["random"] } },
      visibility: "both",
    },
    {
      name: "random_type",
      displayName: "Type",
      type: "options",
      default: "hex",
      options: [
        { name: "Hex", value: "hex" },
        { name: "Alphanumeric", value: "alphanumeric" },
        { name: "Base64", value: "base64" },
      ],
      displayOptions: { show: { operation: ["random"] } },
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, value, algorithm, encoding, secret } = ctx.input;

    switch (operation) {
      case "hash": {
        if (!value) throw new Error("Value is required for hashing.");
        const hasher = new Bun.CryptoHasher(algorithm || "sha256");
        hasher.update(value);
        const digest = hasher.digest(encoding === "base64" ? "base64" : "hex");
        return { hash: digest, algorithm: algorithm || "sha256", encoding: encoding || "hex" };
      }

      case "hmac": {
        if (!value) throw new Error("Value is required for HMAC.");
        if (!secret) throw new Error("Secret key is required for HMAC.");
        const hmac = new Bun.CryptoHasher(algorithm || "sha256", secret);
        hmac.update(value);
        const digest = hmac.digest(encoding === "base64" ? "base64" : "hex");
        return { hmac: digest, algorithm: algorithm || "sha256", encoding: encoding || "hex" };
      }

      case "base64_encode": {
        if (!value) throw new Error("Value is required.");
        return { encoded: btoa(value) };
      }

      case "base64_decode": {
        if (!value) throw new Error("Value is required.");
        return { decoded: atob(value) };
      }

      case "random": {
        const length = Math.min(Math.max(ctx.input.random_length || 32, 1), 1024);
        const type = ctx.input.random_type || "hex";

        if (type === "hex") {
          const bytes = new Uint8Array(Math.ceil(length / 2));
          crypto.getRandomValues(bytes);
          const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
          return { random: hex.slice(0, length) };
        }

        if (type === "base64") {
          const bytes = new Uint8Array(Math.ceil((length * 3) / 4));
          crypto.getRandomValues(bytes);
          let b64 = "";
          for (const byte of bytes) b64 += String.fromCharCode(byte);
          return { random: btoa(b64).slice(0, length) };
        }

        // alphanumeric
        const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        const bytes = new Uint8Array(length);
        crypto.getRandomValues(bytes);
        let result = "";
        for (const byte of bytes) {
          result += charset[byte % charset.length];
        }
        return { random: result };
      }

      case "uuid": {
        return { uuid: crypto.randomUUID() };
      }

      default:
        throw new Error(`Unknown Crypto operation: ${operation}`);
    }
  },
});
