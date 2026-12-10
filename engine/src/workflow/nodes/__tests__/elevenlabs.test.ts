import { describe, it, expect, spyOn, afterEach, afterAll, mock } from "bun:test";
import { mockContext } from "./helpers";
import {
  MAX_AUDIO_BYTES,
  maxCharsForModel,
  parseLooseBoolean,
  parseSamplePaths,
  resolveOutputFormat,
} from "../elevenlabs/audio";
import { formatElevenLabsError, extractMeta } from "../elevenlabs/api";
import { getAllResolvedNodes } from "../registry";
import { generateCapabilityCatalog } from "../capabilityCatalog";

import * as realStorage from "../../../core/storage";

let getBucketImpl: (id: string) => Promise<any> = async (id: string) => ({
  id: "bucket-uuid-1",
  name: id,
  public: false,
});
let uploadCalls: Array<{ bucket: string; filename: string; contentType: string; prefix?: string }> = [];
let signDownloadCalls: Array<{ bucket: string; name: string }> = [];
let getObjectInfoImpl: (bucket: string, idOrPath: string) => Promise<any> = async () => ({
  name: "uploads/sample.mp3",
  mime_type: "audio/mpeg",
  size: 12,
});

mock.module("../../../core/storage", () => ({
  StorageClient: class {
    async getBucket(id: string) {
      return getBucketImpl(id);
    }
    async getObjectInfo(bucket: string, idOrPath: string) {
      return getObjectInfoImpl(bucket, idOrPath);
    }
    async uploadFile(bucket: string, filename: string, content: any, contentType: string, prefix?: string) {
      uploadCalls.push({ bucket, filename, contentType, prefix });
      return {
        id: "file-audio-1",
        name: `${prefix || "elevenlabs"}/${filename}`,
        size: content?.length ?? content?.byteLength ?? 0,
        mime_type: contentType,
        bucket_id: "bucket-uuid-1",
      };
    }
    async signDownload(bucket: string, name: string) {
      signDownloadCalls.push({ bucket, name });
      return { signed_url: `https://signed.example/${name}`, expires_in: 86400 };
    }
  },
}));

const { ElevenLabsNode, ElevenLabsCredentials } = await import("../elevenlabs");

afterAll(() => {
  mock.module("../../../core/storage", () => ({ ...realStorage }));
});

const CREDS = { apiKey: "el_test_key" };
const AUDIO_BYTES = Buffer.from("fake-audio-bytes");

let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore?.();
  fetchSpy = undefined;
  uploadCalls = [];
  signDownloadCalls = [];
  getBucketImpl = async (id: string) => ({ id: "bucket-uuid-1", name: id, public: false });
  getObjectInfoImpl = async () => ({
    name: "uploads/sample.mp3",
    mime_type: "audio/mpeg",
    size: 12,
  });
});

function mockJsonFetch(body: any, status = 200, headers: Record<string, string> = {}) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    }),
  );
  return fetchSpy;
}

function mockBinaryFetch(bytes: Buffer | Uint8Array, status = 200, headers: Record<string, string> = {}) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(bytes, {
      status,
      headers: { "Content-Type": "audio/mpeg", ...headers },
    }),
  );
  return fetchSpy;
}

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

describe("ElevenLabs helpers", () => {
  it("maps output_format to extension and mime", () => {
    expect(resolveOutputFormat("mp3_44100_128")).toEqual({
      format: "mp3_44100_128",
      extension: "mp3",
      mimeType: "audio/mpeg",
    });
    expect(resolveOutputFormat("pcm_16000").extension).toBe("pcm");
    expect(resolveOutputFormat("opus_48000_64").mimeType).toBe("audio/opus");
    expect(resolveOutputFormat("wav_44100")).toEqual({
      format: "wav_44100",
      extension: "wav",
      mimeType: "audio/wav",
    });
  });

  it("rejects unknown output_format", () => {
    expect(() => resolveOutputFormat("wav_magic")).toThrow(/Unsupported output_format/);
  });

  it("exposes model character limits", () => {
    expect(maxCharsForModel("eleven_v3")).toBe(5000);
    expect(maxCharsForModel("eleven_flash_v2_5")).toBe(40000);
  });

  it("parses sample path lists", () => {
    expect(parseSamplePaths("a.mp3, b.wav")).toEqual(["a.mp3", "b.wav"]);
    expect(parseSamplePaths('["x.mp3","y.mp3"]')).toEqual(["x.mp3", "y.mp3"]);
  });

  it("parses loose booleans without treating 'false' as true", () => {
    expect(parseLooseBoolean("false")).toBe(false);
    expect(parseLooseBoolean("true")).toBe(true);
    expect(parseLooseBoolean(false)).toBe(false);
    expect(parseLooseBoolean("0")).toBe(false);
  });

  it("formats ElevenLabs errors from detail.message and detail arrays", () => {
    expect(
      formatElevenLabsError(401, JSON.stringify({ detail: { message: "Invalid API key" } })),
    ).toContain("Invalid API key");
    expect(
      formatElevenLabsError(
        422,
        JSON.stringify({ detail: [{ loc: ["body", "text"], msg: "field required" }] }),
      ),
    ).toContain("body.text: field required");
  });

  it("extracts provider meta headers", () => {
    const headers = new Headers({
      "request-id": "req-1",
      "character-cost": "42",
      "current-concurrent-requests": "1",
      "maximum-concurrent-requests": "5",
    });
    expect(extractMeta(headers)).toEqual({
      requestId: "req-1",
      traceId: undefined,
      characterCost: 42,
      currentConcurrentRequests: 1,
      maximumConcurrentRequests: 5,
    });
  });
});

describe("ElevenLabs Node metadata", () => {
  it("declares seven operations and BYO credentials", () => {
    expect(ElevenLabsNode.type).toBe("elevenlabs");
    expect(ElevenLabsNode.callableByAgent).toBe(true);
    expect(ElevenLabsCredentials.name).toBe("elevenlabs");

    const opParam = ElevenLabsNode.parameters.find((p) => p.name === "operation");
    const values = (opParam?.options || []).map((o) => o.value);
    expect(values).toEqual([
      "text_to_speech",
      "speech_to_text",
      "speech_to_speech",
      "list_voices",
      "get_voice",
      "create_voice_clone",
      "delete_voice",
    ]);
  });
});

describe("ElevenLabs validate()", () => {
  it("requires text and voice_id for TTS", () => {
    const issues = ElevenLabsNode.validate!({ operation: "text_to_speech" });
    expect(issues.some((i) => i.detail.includes("voice_id"))).toBe(true);
    expect(issues.some((i) => i.detail.includes("text"))).toBe(true);
  });

  it("requires audio source for STT", () => {
    const issues = ElevenLabsNode.validate!({ operation: "speech_to_text" });
    expect(issues.some((i) => i.detail.includes("file_path"))).toBe(true);
  });

  it("requires confirm:true for delete_voice", () => {
    const issues = ElevenLabsNode.validate!({
      operation: "delete_voice",
      voice_id: "v1",
      confirm: false,
    });
    expect(issues.some((i) => i.error === "invalid_parameter")).toBe(true);
  });

  it("rejects voice settings outside 0–1", () => {
    const issues = ElevenLabsNode.validate!({
      operation: "text_to_speech",
      voice_id: "v1",
      text: "hi",
      stability: 2,
    });
    expect(issues.some((i) => i.detail.includes("stability"))).toBe(true);
  });

  it("allows placeholders without hard failures", () => {
    const issues = ElevenLabsNode.validate!({
      operation: "text_to_speech",
      voice_id: "${nodes.voices.voice_id}",
      text: "${input.script}",
    });
    expect(issues).toEqual([]);
  });
});

describe("ElevenLabs capability catalog", () => {
  it("marks text and voice_id required for textToSpeech capability", async () => {
    const catalog = generateCapabilityCatalog(await getAllResolvedNodes());
    const group = catalog.groups.find((g) => g.id === "elevenlabs");
    const op = group?.operations.find((o) => o.operation === "textToSpeech");
    expect(op?.authoring_signature).toContain("text");
    expect(op?.authoring_signature).toContain("voice_id");
    expect(op?.input_schema?.required).toEqual(
      expect.arrayContaining(["credential_id", "voice_id", "text"]),
    );
  });
});

describe("ElevenLabs text_to_speech", () => {
  it("posts JSON, uploads audio to storage, and returns signed URL", async () => {
    const spy = mockBinaryFetch(AUDIO_BYTES, 200, {
      "request-id": "tts-req-1",
      "character-cost": "12",
      "x-trace-id": "trace-1",
    });

    const ctx = mockContext(
      {
        operation: "text_to_speech",
        voice_id: "voice_abc",
        text: "Hola mundo",
        model_id: "eleven_multilingual_v2",
        output_format: "mp3_44100_128",
        bucket: "dypai-storage",
        prefix: "locuciones",
        use_speaker_boost: "false",
        stability: 0.5,
      },
      { credentials: CREDS },
    );

    const result = await ElevenLabsNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(String(url)).toContain("/v1/text-to-speech/voice_abc");
    expect(String(url)).toContain("output_format=mp3_44100_128");
    expect(opts.method).toBe("POST");
    expect(opts.headers["xi-api-key"]).toBe("el_test_key");
    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({
      text: "Hola mundo",
      model_id: "eleven_multilingual_v2",
      voice_settings: { stability: 0.5, use_speaker_boost: false },
    });

    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].contentType).toBe("audio/mpeg");
    expect(uploadCalls[0].prefix).toBe("locuciones");
    expect(result.url).toContain("https://signed.example/");
    expect(result.file_id).toBe("file-audio-1");
    expect(result.storage_path).toContain("locuciones/");
    expect(result.mime_type).toBe("audio/mpeg");
    expect(result.voice_id).toBe("voice_abc");
    expect(result.provider_request_id).toBe("tts-req-1");
    expect(result.provider_trace_id).toBe("trace-1");
    expect(result.character_cost).toBe(12);
  });

  it("rejects text over model character limit", async () => {
    const ctx = mockContext(
      {
        operation: "text_to_speech",
        voice_id: "voice_abc",
        text: "x".repeat(5001),
        model_id: "eleven_v3",
      },
      { credentials: CREDS },
    );

    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/character limit/);
  });

  it("maps provider error body", async () => {
    mockJsonFetch({ detail: { message: "quota_exceeded" } }, 429);
    const ctx = mockContext(
      {
        operation: "text_to_speech",
        voice_id: "voice_abc",
        text: "hi",
      },
      { credentials: CREDS },
    );
    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/quota_exceeded/);
  });

  it("rejects oversized generated audio via Content-Length before buffering", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(MAX_AUDIO_BYTES + 1),
        },
      }),
    );

    const ctx = mockContext(
      {
        operation: "text_to_speech",
        voice_id: "voice_abc",
        text: "hi",
      },
      { credentials: CREDS },
    );

    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/Content-Length/);
  });
});

describe("ElevenLabs speech_to_text", () => {
  it("sends multipart with scribe_v2 and returns transcript", async () => {
    const spy = mockFetchRouter((url, init) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, { status: 200 });
      }
      return new Response(JSON.stringify({ text: "hola", words: [{ text: "hola" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json", "request-id": "stt-1" },
      });
    });

    const ctx = mockContext(
      {
        operation: "speech_to_text",
        file_path: "uploads/sample.mp3",
        diarize: "false",
        timestamps_granularity: "word",
      },
      { credentials: CREDS },
    );

    const result = await ElevenLabsNode.run(ctx);
    expect(result.text).toBe("hola");
    expect(result.model_id).toBe("scribe_v2");
    expect(result.provider_request_id).toBe("stt-1");

    const apiCall = spy.mock.calls.find((c: any[]) => String(c[0]).includes("/v1/speech-to-text"));
    expect(apiCall).toBeTruthy();
    expect(apiCall![1].headers["xi-api-key"]).toBe("el_test_key");
    expect(apiCall![1].body).toBeInstanceOf(FormData);
    const form = apiCall![1].body as FormData;
    expect(form.get("model_id")).toBe("scribe_v2");
    expect(form.get("diarize")).toBe("false");
  });

  it("propagates abort signal to storage download", async () => {
    const controller = new AbortController();
    controller.abort();

    const spy = mockFetchRouter(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });

    const ctx = mockContext(
      {
        operation: "speech_to_text",
        file_path: "uploads/sample.mp3",
      },
      { credentials: CREDS },
    );
    ctx.abortSignal = controller.signal;

    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/abort/i);
    expect(spy).toHaveBeenCalled();
  });
});

describe("ElevenLabs speech_to_speech", () => {
  it("uploads transformed audio to storage", async () => {
    const spy = mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, { status: 200 });
      }
      return new Response(AUDIO_BYTES, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg", "request-id": "sts-1" },
      });
    });

    const ctx = mockContext(
      {
        operation: "speech_to_speech",
        voice_id: "target_voice",
        file_id: "file-in-1",
        output_format: "wav_44100",
      },
      { credentials: CREDS },
    );

    const result = await ElevenLabsNode.run(ctx);
    expect(result.voice_id).toBe("target_voice");
    expect(result.file_id).toBe("file-audio-1");
    expect(result.output_format).toBe("wav_44100");
    expect(result.mime_type).toBe("audio/wav");
    expect(result.provider_request_id).toBe("sts-1");
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].contentType).toBe("audio/wav");

    const apiCall = spy.mock.calls.find((c: any[]) =>
      String(c[0]).includes("/v1/speech-to-speech/target_voice"),
    );
    expect(apiCall).toBeTruthy();
    expect(String(apiCall![0])).toContain("output_format=wav_44100");
    expect(apiCall![1].body).toBeInstanceOf(FormData);
  });
});

describe("ElevenLabs voices", () => {
  it("lists voices via /v2/voices with pagination fields", async () => {
    const spy = mockJsonFetch({
      voices: [{ voice_id: "v1", name: "Rachel", category: "premade" }],
      has_more: true,
      next_page_token: "tok-2",
      total_count: 42,
    });

    const ctx = mockContext(
      { operation: "list_voices", page_size: 10, search: "Rachel" },
      { credentials: CREDS },
    );
    const result = await ElevenLabsNode.run(ctx);

    expect(String(spy.mock.calls[0][0])).toContain("/v2/voices");
    expect(String(spy.mock.calls[0][0])).toContain("page_size=10");
    expect(String(spy.mock.calls[0][0])).toContain("search=Rachel");
    expect(result.voices[0].voice_id).toBe("v1");
    expect(result.has_more).toBe(true);
    expect(result.next_page_token).toBe("tok-2");
    expect(result.total_count).toBe(42);
    expect(result.page_count).toBe(1);
  });

  it("gets a single voice", async () => {
    mockJsonFetch({ voice_id: "v1", name: "Rachel", category: "premade" });
    const ctx = mockContext({ operation: "get_voice", voice_id: "v1" }, { credentials: CREDS });
    const result = await ElevenLabsNode.run(ctx);
    expect(result.voice_id).toBe("v1");
    expect(result.name).toBe("Rachel");
  });

  it("creates a voice clone with multipart files and labels", async () => {
    const spy = mockFetchRouter((url) => {
      if (url.includes("signed.example")) {
        return new Response(AUDIO_BYTES, { status: 200 });
      }
      return new Response(
        JSON.stringify({ voice_id: "clone_1", requires_verification: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const ctx = mockContext(
      {
        operation: "create_voice_clone",
        voice_name: "My Clone",
        sample_file_paths: "uploads/a.mp3,uploads/b.mp3",
        labels: '{"language":"es","gender":"female"}',
        remove_background_noise: "false",
      },
      { credentials: CREDS },
    );

    const result = await ElevenLabsNode.run(ctx);
    expect(result.voice_id).toBe("clone_1");
    expect(result.requires_verification).toBe(false);

    const apiCall = spy.mock.calls.find((c: any[]) => String(c[0]).includes("/v1/voices/add"));
    expect(apiCall).toBeTruthy();
    const form = apiCall![1].body as FormData;
    expect(form.get("name")).toBe("My Clone");
    expect(form.get("labels")).toBe('{"language":"es","gender":"female"}');
    expect(form.get("remove_background_noise")).toBe("false");
    expect(form.getAll("files").length).toBe(2);
  });

  it("deletes a voice only with confirm:true", async () => {
    const spy = mockJsonFetch({ status: "ok" });
    const ctx = mockContext(
      { operation: "delete_voice", voice_id: "v1", confirm: "true" },
      { credentials: CREDS },
    );
    const result = await ElevenLabsNode.run(ctx);
    expect(result.ok).toBe(true);
    expect(String(spy.mock.calls[0][0])).toContain("/v1/voices/v1");
    expect(spy.mock.calls[0][1].method).toBe("DELETE");

    await expect(
      ElevenLabsNode.run(
        mockContext({ operation: "delete_voice", voice_id: "v1", confirm: "false" }, { credentials: CREDS }),
      ),
    ).rejects.toThrow(/confirm must be true/);
  });
});

describe("ElevenLabs limits", () => {
  it("rejects oversized base64 audio input before full decode when possible", async () => {
    const big = Buffer.alloc(MAX_AUDIO_BYTES + 1, 1).toString("base64");
    const ctx = mockContext(
      {
        operation: "speech_to_text",
        base64: big,
      },
      { credentials: CREDS },
    );
    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/exceeds the/);
  });

  it("preserves MIME from data-URL base64", async () => {
    const wavB64 = Buffer.from("RIFF....WAVEfmt ").toString("base64");
    const spy = mockFetchRouter((_url, init) => {
      const form = init?.body as FormData;
      const file = form.get("file") as File;
      expect(file.type).toBe("audio/wav");
      expect(file.name).toBe("audio.wav");
      return new Response(JSON.stringify({ text: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const ctx = mockContext(
      {
        operation: "speech_to_text",
        base64: `data:audio/wav;base64,${wavB64}`,
      },
      { credentials: CREDS },
    );

    await ElevenLabsNode.run(ctx);
    expect(spy).toHaveBeenCalled();
  });

  it("requires API key", async () => {
    const ctx = mockContext({
      operation: "list_voices",
    });
    await expect(ElevenLabsNode.run(ctx)).rejects.toThrow(/API key is required/);
  });
});
