import { describe, expect, test } from "bun:test";
import {
  makeVerticalAIFetch,
  modelQuote,
  boundedOpenRouterRequest,
  isVerticalAIProject,
  pcmWavSeconds,
} from "../vertical-ai-runtime";
const quote = {
  version: "test.v1",
  expires_at: "2099-01-01",
  kind: "text",
  provider: "fixture",
  prompt_usd_per_million: 1,
  completion_usd_per_million: 2,
  request_usd: 0,
  max_input_bytes: 100000,
  max_output_tokens: 1024,
};
const quotes = JSON.stringify({ "fixture/text": quote });
test("cache-inclusive holds do not raise the provider's base price ceiling", () => {
  const result = boundedOpenRouterRequest({model:"fixture/text",messages:[{role:"user",content:"hello"}]},
    {...quote,kind:"text",prompt_usd_per_million:6,provider_prompt_usd_per_million:2});
  expect(result.body.provider.max_price.prompt).toBe(2);
  expect(()=>modelQuote('x',JSON.stringify({x:{...quote,provider_prompt_usd_per_million:9}}))).toThrow();
});
test("FLUX 1K uses image parameters and rejects unreviewed request shapes", () => {
  const q = {...quote,kind:"image" as const,provider:"black-forest-labs",fixed_request_usd:.35};
  const request = {model:"black-forest-labs/flux.2-pro",messages:[{role:"user",content:"A pear"}],
    temperature:.7,modalities:["image"],image_config:{image_size:"1K",aspect_ratio:"4:3"}};
  const result = boundedOpenRouterRequest(request,q);
  expect(result.cost).toBe(.35);
  expect(result.body.max_tokens).toBeUndefined();
  expect(result.body.n).toBeUndefined();
  expect(result.body.temperature).toBeUndefined();
  expect(result.body.provider.only).toEqual(["black-forest-labs"]);
  expect(result.body.provider.allow_fallbacks).toBe(false);
  for (const changed of [{stream:true},{modalities:["image","text"]},
    {image_config:{image_size:"4K",aspect_ratio:"4:3"}},{model:"other/image"}])
    expect(()=>boundedOpenRouterRequest({...request,...changed},q)).toThrow("todavía no está disponible");
});
const input = {
  model: "fixture/text",
  messages: [{ role: "user", content: "hello" }],
  max_tokens: 100,
};
function context() {
  return {
    context: { currentUser: { execution_id: "exec", user_id: "owner" } },
    step: { id: "node" },
  } as any;
}
function harness(
  response: () => Promise<Response> = async () =>
    Response.json({ id: "gen", usage: { cost: 0.0004 } }),
  overrides: any = {},
) {
  const calls: { path: string; body: any }[] = [];
  let providers = 0;
  const options = {
    apiUrl: "http://ledger",
    projectId: "project",
    token: "key",
    fetchImpl: (async (url: any, init: any) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init?.body || "{}");
      calls.push({ path, body });
      if (path.endsWith("/reserve"))
        return Response.json({
          allowed: true,
          idempotent_replay: false,
          reservation: { id: "r", status: "reserved", allowed: true },
          ...overrides,
        });
      return Response.json({});
    }) as unknown as typeof fetch,
  };
  const base = (async () => {
    providers++;
    expect(calls.some((c) => c.path.endsWith("/reserve"))).toBe(true);
    return response();
  }) as unknown as typeof fetch;
  const transport = makeVerticalAIFetch(context(), base, {
    options,
    flags: { measure: true, show: true, enforce: true, sell: false },
    quotes,
  });
  return { calls, transport, providers: () => providers };
}
describe("vertical AI provider boundary", () => {
  test("reserves before the provider and settles confirmed cost", async () => {
    const h = harness();
    await h.transport("https://openrouter.test/chat", {
      body: JSON.stringify(input),
    });
    expect(h.providers()).toBe(1);
    expect(h.calls.map((c) => c.path.split("/").pop())).toEqual([
      "reserve",
      "observe",
      "observe",
      "settle",
    ]);
    expect(h.calls.at(-1)?.body.provider_cost_usd).toBe(0.0004);
    expect(h.calls[0].body.metadata.fingerprint).toHaveLength(64);
  });
  test.each([
    "insufficient_balance",
    "activity_paused",
    "concurrency_limited",
    "rate_limited",
  ])("denial %s never dispatches", async (reason) => {
    const h = harness(undefined, { allowed: false, reason });
    await expect(
      h.transport("https://openrouter.test/chat", {
        body: JSON.stringify(input),
      }),
    ).rejects.toThrow();
    expect(h.providers()).toBe(0);
  });
  test.each(["settled", "released", "reverted", "expired"])(
    "terminal replay %s cannot dispatch",
    async (status) => {
      const h = harness(undefined, {
        reservation: { id: "r", status, allowed: true },
      });
      await expect(
        h.transport("https://openrouter.test/chat", {
          body: JSON.stringify(input),
        }),
      ).rejects.toThrow();
      expect(h.providers()).toBe(0);
    },
  );
  test("lost reserve response is fail closed", async () => {
    let dispatched = false;
    const f = makeVerticalAIFetch(
      context(),
      (async () => {
        dispatched = true;
        return Response.json({});
      }) as unknown as typeof fetch,
      {
        options: {
          apiUrl: "http://ledger",
          projectId: "p",
          token: "k",
          fetchImpl: (async () => {
            throw new Error("db down");
          }) as unknown as typeof fetch,
        },
        flags: { measure: true, show: true, enforce: true, sell: false },
        quotes,
      },
    );
    await expect(
      f("https://provider", { body: JSON.stringify(input) }),
    ).rejects.toThrow();
    expect(dispatched).toBe(false);
  });
  test("unknown cost and timeouts keep the reservation", async () => {
    for (const response of [
      async () => Response.json({ id: "gen" }),
      async () => {
        throw new Error("timeout");
      },
    ]) {
      const h = harness(response);
      try {
        await h.transport("https://provider", { body: JSON.stringify(input) });
      } catch {}
      expect(
        h.calls.some(
          (c) => c.path.endsWith("/settle") || c.path.endsWith("/release"),
        ),
      ).toBe(false);
    }
  });
  test("explicit zero is confirmed cost, not unknown", async () => {
    const h = harness(async () =>
      Response.json({ id: "gen", usage: { cost: 0 } }),
    );
    await h.transport("https://provider", { body: JSON.stringify(input) });
    expect(h.calls.at(-1)?.body.provider_cost_usd).toBe(0);
  });
  test("stream cancellation preserves unknown cost and generation correlation", async () => {
    let canceled = false;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"id":"gen-stream"}\n\n'));
      },
      cancel() {
        canceled = true;
      },
    });
    const h = harness(async () => new Response(stream));
    const r = await h.transport("https://provider", {
      body: JSON.stringify({ ...input, stream: true }),
    });
    const reader = r.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(canceled).toBe(true);
    expect(h.calls.some((c) => c.body.provider_id === "gen-stream")).toBe(true);
    expect(h.calls.some((c) => c.path.endsWith("/settle"))).toBe(false);
  });
  test("split SSE final usage is settled exactly once", async () => {
    const stream = new ReadableStream({
      start(c) {
        for (const part of [
          'data: {"id":"gen",',
          '"usage":{"cost":0.001}}\n',
          "\ndata: [DONE]\n\n",
        ])
          c.enqueue(new TextEncoder().encode(part));
        c.close();
      },
    });
    const h = harness(async () => new Response(stream));
    const r = await h.transport("https://provider", {
      body: JSON.stringify({ ...input, stream: true }),
    });
    await r.text();
    expect(h.calls.filter((c) => c.path.endsWith("/settle"))).toHaveLength(1);
    expect(h.calls.at(-1)?.body.provider_cost_usd).toBe(0.001);
  });
  test("every retry/step gets a new hold and stops after sixteen attempts", async () => {
    const h = harness();
    for (let i = 0; i < 16; i++)
      await h.transport("https://provider", { body: JSON.stringify(input) });
    await expect(
      h.transport("https://provider", { body: JSON.stringify(input) }),
    ).rejects.toThrow();
    expect(
      new Set(
        h.calls
          .filter((c) => c.path.endsWith("/reserve"))
          .map((c) => c.body.idempotency_key),
      ).size,
    ).toBe(16);
    expect(h.providers()).toBe(16);
  });
  test("draft and unlisted projects keep their original funding", () => {
    const before = process.env.VERTICAL_AI_PROJECTS;
    process.env.VERTICAL_AI_PROJECTS = "p";
    try {
      expect(
        isVerticalAIProject({
          projectId: "p",
          verticalSlug: "dytrainer",
          draftMode: true,
        }),
      ).toBe(false);
      expect(
        isVerticalAIProject({
          projectId: "p",
          verticalSlug: null,
          draftMode: false,
        }),
      ).toBe(false);
      expect(
        isVerticalAIProject({
          projectId: "p",
          verticalSlug: "dytrainer",
          draftMode: false,
        }),
      ).toBe(true);
    } finally {
      if (before === undefined) delete process.env.VERTICAL_AI_PROJECTS;
      else process.env.VERTICAL_AI_PROJECTS = before;
    }
  });
  test("quotes expire and reject unbounded remote modalities/tools", () => {
    expect(() =>
      modelQuote("fixture/text", quotes, Date.parse("2100-01-01")),
    ).toThrow();
    const q = modelQuote("fixture/text", quotes);
    for (const body of [
      { ...input, max_tokens: 99999 },
      { ...input, plugins: [{ id: "web" }] },
      {
        ...input,
        messages: [
          {
            content: [
              { type: "image_url", image_url: { url: "https://remote" } },
            ],
          },
        ],
      },
      { ...input, tools: [{ type: "openrouter:web_search" }] },
    ])
      expect(() => boundedOpenRouterRequest(body, q)).toThrow();
    expect(
      boundedOpenRouterRequest(input, q).body.provider.allow_fallbacks,
    ).toBe(false);
  });
  test("compressed audio cannot pretend to have a bounded duration", () => {
    expect(() => pcmWavSeconds(new Uint8Array(100))).toThrow();
  });
});

test("abort before dispatch does not strand a reservation", async () => {
  const controller = new AbortController();
  controller.abort();
  const h = harness();
  await expect(
    h.transport("https://provider", {
      body: JSON.stringify(input),
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(h.providers()).toBe(0);
  expect(h.calls).toHaveLength(0);
});

test("PCM duration is verified and ambiguous chunks are rejected", () => {
  const wav = Buffer.alloc(16044);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(16000, 40);
  expect(pcmWavSeconds(wav)).toBe(1);
  wav.write("LIST", 36);
  expect(() => pcmWavSeconds(wav)).toThrow();
});
