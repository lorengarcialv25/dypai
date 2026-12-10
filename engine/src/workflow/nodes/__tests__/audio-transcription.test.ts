import { describe, it, expect, spyOn, afterEach, afterAll, mock, beforeEach } from "bun:test";
import { mockContext } from "./helpers";
import {
  estimateTranscriptionCostUsd,
  normalizeAudioMime,
  OPENAI_TRANSCRIPTIONS_URL,
} from "../audio-transcription/provider";

import * as realManaged from "../ai/managed";
import * as realStorage from "../../../core/storage";
import * as realConfig from "../../../core/config";

// Capture the real getter before mock.module replaces it (avoids recursive mock).
const realGetSettings = realConfig.getSettings;

let enforceCalls = 0;
let recordedUsage: any = null;
let creditBalance = 10;
let settingsOverride: Record<string, unknown> = {
  OPENAI_API_KEY: "sk-test-transcription",
  TRANSCRIPTION_PROVIDER: "openai",
  TRANSCRIPTION_MODEL: "gpt-4o-mini-transcribe",
  TRANSCRIPTION_MAX_BYTES: 12 * 1024 * 1024,
  TRANSCRIPTION_USD_PER_MINUTE: 0.003,
  TRANSCRIPTION_INPUT_USD_PER_MILLION: 1.25,
  TRANSCRIPTION_OUTPUT_USD_PER_MILLION: 5,
  TRANSCRIPTION_TIMEOUT_MS: 60_000,
  AI_CREDIT_TARGET_PROVIDER_COST_USD: 0.13,
};
let getObjectInfoImpl: (bucket: string, idOrPath: string) => Promise<any> = async () => ({
  name: "uploads/note.webm",
  mime_type: "audio/webm",
  size: 4096,
});

mock.module("../ai/managed", () => ({
  ...realManaged,
  enforceManagedTranscriptionPolicy: async (estimatedCredits?: number) => {
    enforceCalls += 1;
    if (creditBalance <= 0) {
      throw new Error("No hay AI Credits disponibles");
    }
    if (estimatedCredits && creditBalance < estimatedCredits) {
      throw new Error("Saldo de AI Credits insuficiente para transcribir");
    }
    return {
      enabled: true,
      organizationId: "org-1",
      projectId: "proj-1",
      subscriptionPlan: "pro",
      monthlyIncludedUsd: 0,
      monthlyHardLimitUsd: 0,
      markupRate: 0.15,
      rateLimitRpm: 60,
      maxOutputTokens: 8192,
      allowedModels: [],
      aliases: {},
      allowedServerTools: [],
    };
  },
  recordManagedAIUsage: async (usage: any) => {
    recordedUsage = usage;
    return {
      openrouter_cost_usd: usage.openrouterCostUsd,
      charged_usd: 0.01,
      included_applied_usd: 0.01,
      billable_usd: 0,
      ai_credits_charged: usage.creditsOverride ?? 0.01,
      ai_credit_public_value_usd: 0.15,
      ai_credit_target_provider_cost_usd: 0.13,
      ai_credit_source: "test",
      ai_credits_remaining: creditBalance,
    };
  },
}));

mock.module("../../../core/storage", () => ({
  StorageClient: class {
    async getObjectInfo(bucket: string, idOrPath: string) {
      return getObjectInfoImpl(bucket, idOrPath);
    }
    async signDownload(_bucket: string, name: string) {
      return { signed_url: `https://signed.example/${name}`, expires_in: 300 };
    }
  },
}));

mock.module("../../../core/config", () => ({
  ...realConfig,
  getSettings: () => ({
    ...realGetSettings(),
    ...settingsOverride,
  }),
}));

const { AudioTranscriptionNode } = await import("../audio-transcription");

afterAll(() => {
  mock.module("../ai/managed", () => ({ ...realManaged }));
  mock.module("../../../core/storage", () => ({ ...realStorage }));
  mock.module("../../../core/config", () => ({ ...realConfig }));
});

const AUDIO_BYTES = Buffer.alloc(2048, 1);

let fetchSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  enforceCalls = 0;
  recordedUsage = null;
  creditBalance = 10;
  settingsOverride = {
    OPENAI_API_KEY: "sk-test-transcription",
    TRANSCRIPTION_PROVIDER: "openai",
    TRANSCRIPTION_MODEL: "gpt-4o-mini-transcribe",
    TRANSCRIPTION_MAX_BYTES: 12 * 1024 * 1024,
    TRANSCRIPTION_USD_PER_MINUTE: 0.003,
    TRANSCRIPTION_INPUT_USD_PER_MILLION: 1.25,
    TRANSCRIPTION_OUTPUT_USD_PER_MILLION: 5,
    TRANSCRIPTION_TIMEOUT_MS: 60_000,
    AI_CREDIT_TARGET_PROVIDER_COST_USD: 0.13,
  };
  getObjectInfoImpl = async () => ({
    name: "uploads/note.webm",
    mime_type: "audio/webm",
    size: 4096,
  });
});

afterEach(() => {
  fetchSpy?.mockRestore?.();
  fetchSpy = undefined;
});

function mockFetchRouter(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch);
  return fetchSpy;
}

describe("Audio Transcription helpers", () => {
  it("normalizes browser mime codecs", () => {
    expect(normalizeAudioMime("audio/webm;codecs=opus")).toBe("audio/webm");
  });

  it("estimates cost from duration usage", () => {
    expect(estimateTranscriptionCostUsd({ seconds: 60 })).toBeCloseTo(0.003, 6);
  });
});

describe("AudioTranscriptionNode.validate", () => {
  it("requires an audio source", () => {
    const issues = AudioTranscriptionNode.validate!({});
    expect(issues.some((i) => i.detail.includes("file_path"))).toBe(true);
  });

  it("rejects invalid language codes", () => {
    const issues = AudioTranscriptionNode.validate!({
      file_path: "a.mp3",
      language_code: "spanish",
    });
    expect(issues.some((i) => i.detail.includes("language_code"))).toBe(true);
  });
});

describe("AudioTranscriptionNode.run", () => {
  it("loads from storage, calls OpenAI, and records AI Credits", async () => {
    const spy = mockFetchRouter((url, init) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, {
          status: 200,
          headers: { "Content-Type": "audio/webm" },
        });
      }
      expect(url).toBe(OPENAI_TRANSCRIPTIONS_URL);
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization || headers?.authorization).toBe(
        "Bearer sk-test-transcription",
      );
      expect(init?.body).toBeInstanceOf(FormData);
      const form = init!.body as FormData;
      expect(form.get("model")).toBe("gpt-4o-mini-transcribe");
      expect(form.get("language")).toBe("es");
      expect(form.get("response_format")).toBe("json");
      const file = form.get("file") as File;
      expect(file).toBeTruthy();
      expect(file.type).toContain("audio/webm");

      return new Response(
        JSON.stringify({
          text: "hola mundo",
          language: "es",
          usage: { type: "duration", seconds: 12 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "req-stt-1",
          },
        },
      );
    });

    const ctx = mockContext({
      file_path: "uploads/note.webm",
      language_code: "es",
    });

    const result = await AudioTranscriptionNode.run(ctx);

    expect(enforceCalls).toBe(1);
    expect(result.status).toBe("completed");
    expect(result.text).toBe("hola mundo");
    expect(result.language_code).toBe("es");
    expect(result.provider).toBe("openai");
    expect(result.model_id).toBe("gpt-4o-mini-transcribe");
    expect(result.duration_seconds).toBe(12);
    expect(result.provider_request_id).toBe("req-stt-1");
    expect(result.managed_ai_billing?.ai_credits_charged).toBeGreaterThan(0);
    expect(recordedUsage.outputMode).toBe("transcription");
    expect(recordedUsage.audioSeconds).toBe(12);
    expect(recordedUsage.provider).toBe("openai");
    expect(spy).toHaveBeenCalled();

    // Ensure we never log the API key in safe context
    const safe = AudioTranscriptionNode.getSafeLogContext!({
      step: { node_type: "audio_transcription" },
      input: ctx.input,
      context: ctx.context,
      result,
    });
    expect(JSON.stringify(safe)).not.toContain("sk-test");
    expect(JSON.stringify(safe)).not.toContain("hola mundo");
  });

  it("accepts base64 data-URL input", async () => {
    mockFetchRouter((url, init) => {
      expect(url).toBe(OPENAI_TRANSCRIPTIONS_URL);
      const form = init!.body as FormData;
      const file = form.get("file") as File;
      expect(file.type).toBe("audio/wav");
      return new Response(JSON.stringify({ text: "ok", usage: { seconds: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const b64 = Buffer.alloc(2048, 2).toString("base64");
    const result = await AudioTranscriptionNode.run(
      mockContext({
        base64: `data:audio/wav;base64,${b64}`,
      }),
    );
    expect(result.text).toBe("ok");
  });

  it("fails before provider when credits are empty", async () => {
    creditBalance = 0;
    let openaiCalls = 0;
    mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, {
          status: 200,
          headers: { "Content-Type": "audio/webm" },
        });
      }
      openaiCalls += 1;
      throw new Error("should not call OpenAI when credits are empty");
    });

    await expect(
      AudioTranscriptionNode.run(mockContext({ file_path: "uploads/note.webm" })),
    ).rejects.toThrow(/AI Credits/);
    expect(enforceCalls).toBe(1);
    expect(openaiCalls).toBe(0);
    expect(recordedUsage).toBeNull();
  });

  it("maps provider HTTP errors without exposing body secrets", async () => {
    mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: "secret upstream detail" } }), {
        status: 500,
        headers: { "Content-Type": "application/json", "x-request-id": "req-err" },
      });
    });

    await expect(
      AudioTranscriptionNode.run(mockContext({ file_path: "uploads/note.webm" })),
    ).rejects.toThrow(/servicio de transcripción falló/);
    expect(recordedUsage).toBeNull();
  });

  it("rejects unsupported mime types", async () => {
    getObjectInfoImpl = async () => ({
      name: "uploads/clip.txt",
      mime_type: "text/plain",
      size: 4096,
    });
    mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }
      throw new Error("should not call openai");
    });

    await expect(
      AudioTranscriptionNode.run(mockContext({ file_path: "uploads/clip.txt" })),
    ).rejects.toThrow(/Formato de audio no soportado/);
  });

  it("propagates abort during storage download", async () => {
    const controller = new AbortController();
    controller.abort();
    mockFetchRouter(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });

    const ctx = mockContext({ file_path: "uploads/note.webm" });
    ctx.abortSignal = controller.signal;

    await expect(AudioTranscriptionNode.run(ctx)).rejects.toThrow(/abort/i);
  });

  it("requires OPENAI_API_KEY", async () => {
    settingsOverride.OPENAI_API_KEY = "";

    mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, { status: 200, headers: { "Content-Type": "audio/webm" } });
      }
      throw new Error("should not reach openai without key");
    });

    await expect(
      AudioTranscriptionNode.run(mockContext({ file_path: "uploads/note.webm" })),
    ).rejects.toThrow(/no está configurada/);
  });
});
