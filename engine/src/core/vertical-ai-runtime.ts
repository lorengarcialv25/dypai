/** DYP-564: every actual provider attempt gets a durable hold. */
import { createHash, randomUUID } from "node:crypto";
import {
  currentProjectId,
  currentStorageServiceRoleKey,
  isDraftMode,
} from "./current-project";
import { requestConfigStorage } from "./db";
import { getSettings } from "./config";
import {
  reserveVerticalAI,
  settleVerticalAI,
  verticalAIBaseUrl,
} from "./vertical-ai-client";
import {
  isVerticalAISpendAuthorization,
  type VerticalAIClientOptions,
} from "./vertical-ai-types";
import type { NodeExecutionContext } from "../workflow/nodes/types";
import { logger } from "./logger";
import { usesCreatorAICredits } from "./ai-billing-origin";

export class VerticalAIRuntimeError extends Error {
  constructor(readonly code: string) {
    const messages: Record<string, string> = {
      insufficient_balance:
        "No hay capacidad de IA suficiente para esta generación. Consulta el consumo y la renovación en la burbuja de tu app.",
      activity_paused:
        "La IA está en pausa temporal por actividad elevada. Consulta cuándo se reanuda en el panel.",
      concurrency_limited:
        "Hay otras generaciones de IA en curso. Espera a que terminen.",
      rate_limited:
        "Has iniciado varias generaciones seguidas. Espera un minuto.",
      action_pending:
        "Esta generación ya está en curso o pendiente de confirmar.",
      subscription_inactive: "La IA requiere una suscripción vigente.",
      unsupported_cost_bound:
        "Este modelo o formato todavía no está disponible con la bolsa de IA.",
      execution_limit: "Esta ejecución ha alcanzado su límite de pasos de IA.",
    };
    super(
      messages[code] ||
        "El servicio de consumo de IA no está disponible temporalmente. Inténtalo de nuevo.",
    );
    this.name = "VerticalAIRuntimeError";
  }
}
export function isVerticalAIProject(policy?: {
  projectId: string;
  verticalSlug: string | null;
  draftMode: boolean;
}): boolean {
  if (usesCreatorAICredits()) return false;
  return (
    Boolean(
      policy
        ? policy.verticalSlug
        : requestConfigStorage.getStore()?.vertical_slug,
    ) &&
    !(policy?.draftMode ?? isDraftMode()) &&
    (process.env.VERTICAL_AI_PROJECTS || "")
      .split(",")
      .map((s) => s.trim())
      .includes(policy?.projectId ?? currentProjectId())
  );
}
export function verticalAIOptions(): VerticalAIClientOptions {
  const token = currentStorageServiceRoleKey();
  if (!token) throw new VerticalAIRuntimeError("service_unavailable");
  return {
    apiUrl: getSettings().PLATFORM_API_URL,
    projectId: currentProjectId(),
    token,
  };
}
export async function verticalAIRequest<T>(
  options: VerticalAIClientOptions,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await (options.fetchImpl ?? fetch)(
    verticalAIBaseUrl(options.apiUrl) + path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "X-Project-Id": options.projectId,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new VerticalAIRuntimeError(
      response.status === 403 ? "forbidden" : "service_unavailable",
    );
  }
  return (await response.json()) as T;
}
export interface RuntimeFlags {
  measure: boolean;
  show: boolean;
  enforce: boolean;
  sell: boolean;
}
export interface CostQuote {
  version: string;
  expires_at: string;
  kind: "text" | "image" | "audio" | "search" | "embedding";
  provider: string;
  prompt_usd_per_million: number;
  /** Base provider ceiling stays separate from cache-inclusive hold pricing. */
  provider_prompt_usd_per_million?: number;
  completion_usd_per_million: number;
  request_usd: number;
  max_input_bytes: number;
  max_output_tokens: number;
  /** Reviewed, all-inclusive fixed request price; never inferred from credits. */
  fixed_request_usd?: number;
  max_audio_seconds?: number;
  audio_usd_per_second?: number;
}
export function modelQuote(
  model: string,
  raw = process.env.VERTICAL_AI_COST_QUOTES || "{}",
  now = Date.now(),
): CostQuote {
  let q: CostQuote;
  try {
    q = JSON.parse(raw)[model];
  } catch {
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  }
  if (
    !q ||
    !q.version ||
    !q.provider ||
    !(Date.parse(q.expires_at) > now) ||
    !["text", "image", "audio", "search", "embedding"].includes(q.kind) ||
    ![
      q.prompt_usd_per_million,
      q.completion_usd_per_million,
      q.request_usd,
    ].every((v) => Number.isFinite(v) && v >= 0) ||
    (q.provider_prompt_usd_per_million !== undefined &&
      (!Number.isFinite(q.provider_prompt_usd_per_million) || q.provider_prompt_usd_per_million < 0 || q.provider_prompt_usd_per_million > q.prompt_usd_per_million)) ||
    !Number.isSafeInteger(q.max_input_bytes) ||
    q.max_input_bytes <= 0 ||
    !Number.isSafeInteger(q.max_output_tokens) ||
    q.max_output_tokens <= 0
  )
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  return q;
}
export function boundedOpenRouterRequest(
  body: any,
  q: CostQuote,
): { body: any; cost: number } {
  const bytes = Buffer.byteLength(JSON.stringify(body));
  if (q.kind === "embedding") {
    if (
      bytes > q.max_input_bytes ||
      !Array.isArray(body.input) ||
      !body.input.every((v: unknown) => typeof v === "string") ||
      body.messages ||
      body.models
    )
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    const cost =
      ((bytes + 512) * q.prompt_usd_per_million) / 1e6 + q.request_usd;
    if (!Number.isFinite(cost) || cost <= 0)
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    return {
      cost,
      body: {
        ...body,
        provider: {
          only: [q.provider],
          allow_fallbacks: false,
          max_price: {
            prompt: q.provider_prompt_usd_per_million ?? q.prompt_usd_per_million,
            request: q.request_usd,
          },
        },
      },
    };
  }
  const tokens = Number(
    body.max_completion_tokens ?? body.max_tokens ?? q.max_output_tokens,
  );
  if (
    bytes > q.max_input_bytes ||
    !Number.isSafeInteger(tokens) ||
    tokens <= 0 ||
    tokens > q.max_output_tokens ||
    (body.n !== undefined && body.n !== 1) ||
    body.models ||
    body.route ||
    body.plugins ||
    (body.tools || []).some((t: any) => t.type !== "function") ||
    (body.messages || []).some(
      (m: any) =>
        Array.isArray(m.content) &&
        m.content.some((p: any) => p.type !== "text"),
    ) ||
    (body.modalities?.includes("image")
      ? q.kind !== "image"
      : q.kind !== "text")
  )
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  // UTF-8 bytes bound text tokens; charge conservatively for chat/schema overhead.
  // max_tokens covers reasoning and visible output; pin provider and ceiling.
  const input = bytes + 512 + (body.messages?.length || 0) * 128;
  if (q.kind === "image") {
    // The deployed recipe node uses FLUX 2 Pro at 1K. Its provider supports
    // seed, not text sampling/max_tokens/n. Forward only the reviewed image
    // shape; require_parameters must not reject our own invented text fields.
    if (body.model !== "black-forest-labs/flux.2-pro" || body.stream ||
        body.image_config?.image_size !== "1K" ||
        !["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"].includes(body.image_config?.aspect_ratio) ||
        body.tools?.length || body.modalities?.length !== 1 ||
        !Number.isFinite(q.fixed_request_usd) || Number(q.fixed_request_usd) <= 0)
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    return {cost: Number(q.fixed_request_usd), body: {
      model: body.model, messages: body.messages, modalities: ["image"],
      image_config: {image_size: "1K", aspect_ratio: body.image_config.aspect_ratio},
      ...(body.seed === undefined ? {} : {seed: body.seed}),
      provider: {only: [q.provider], allow_fallbacks: false, require_parameters: true,
        max_price: {prompt: q.prompt_usd_per_million, completion: q.completion_usd_per_million}},
    }};
  }
  const cost =
    (input * q.prompt_usd_per_million) / 1e6 +
        (tokens * q.completion_usd_per_million) / 1e6 +
        q.request_usd;
  if (!Number.isFinite(cost) || cost <= 0)
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  return {
    cost,
    body: {
      ...body,
      n: 1,
      max_tokens: tokens,
      max_completion_tokens: undefined,
      provider: {
        only: [q.provider],
        allow_fallbacks: false,
        require_parameters: true,
        max_price: {
            prompt: q.provider_prompt_usd_per_million ?? q.prompt_usd_per_million,
          completion: q.completion_usd_per_million,
          request: q.request_usd,
        },
      },
    },
  };
}
type Scope = {
  options: VerticalAIClientOptions;
  flags: RuntimeFlags;
  key: string;
  model: string;
  actor?: string;
  endpoint?: string;
  reservation?: string;
};
type Dependencies = {
  options: VerticalAIClientOptions;
  flags: RuntimeFlags;
  quotes?: string;
};
const calls = new WeakMap<object, number>();
const fallbackExecutions = new WeakMap<object, string>();
async function begin(
  ctx: NodeExecutionContext | undefined,
  model: string,
  content: string,
  bound: () => { cost: number; version: string },
  deps?: Dependencies,
): Promise<Scope | null> {
  if (!deps && !isVerticalAIProject()) return null;
  if (!ctx) throw new VerticalAIRuntimeError("service_unavailable");
  ctx.abortSignal?.throwIfAborted();
  const options = deps?.options ?? verticalAIOptions();
  const flags =
    deps?.flags ??
    (await verticalAIRequest<RuntimeFlags>(options, "/runtime-policy"));
  if (!flags.measure && !flags.enforce) return null;
  const ordinal = (calls.get(ctx) || 0) + 1;
  calls.set(ctx, ordinal);
  const user = ctx.context.currentUser || {};
  if (!fallbackExecutions.has(ctx)) fallbackExecutions.set(ctx, randomUUID());
  const execution = String(user.execution_id || fallbackExecutions.get(ctx));
  const key = `runtime:${execution}:${ctx.step?.id || "ai"}:${ordinal}`;
  const scope: Scope = {
    options,
    flags,
    key,
    model,
    actor: user.user_id || user.sub || user.id,
    endpoint: user.endpoint_name,
  };
  if (flags.enforce) {
    if (ordinal > 16) throw new VerticalAIRuntimeError("execution_limit");
    const quote = bound();
    if (!Number.isFinite(quote.cost) || quote.cost <= 0)
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    let result;
    try {
      result = await reserveVerticalAI(options, {
        idempotency_key: key,
        estimated_max_provider_cost_usd: quote.cost,
        actor_id: scope.actor,
        execution_id: execution,
        workflow_id: user.workflow_id,
        node_id: ctx.step?.id,
        origin: "managed_runtime",
        metadata: {
          fingerprint: createHash("sha256").update(content).digest("hex"),
          pricing_version: quote.version,
          model,
          endpoint_name: scope.endpoint,
        },
      });
    } catch {
      throw new VerticalAIRuntimeError("service_unavailable");
    }
    if (
      !result.allowed ||
      result.idempotent_replay ||
      !isVerticalAISpendAuthorization(result.reservation)
    )
      throw new VerticalAIRuntimeError(result.reason || "action_pending");
    scope.reservation = result.reservation.id;
    user.vertical_ai_enforced = true;
  }
  await observe(scope, null).catch(() =>
    logger.warn(
      "[Vertical AI] Observation pending; durable reservation retained",
    ),
  );
  return scope;
}
async function observe(scope: Scope, cost: number | null, providerId?: string) {
  await verticalAIRequest(scope.options, "/observe", {
    action_key: scope.key,
    model: scope.model,
    actor_id: scope.actor,
    endpoint_name: scope.endpoint,
    provider_id: providerId,
    provider_cost_usd: cost,
  });
}
async function finish(
  scope: Scope | null,
  cost: number | null,
  providerId?: string,
) {
  if (!scope) return;
  if (cost !== null && (!Number.isFinite(cost) || cost < 0)) cost = null;
  await observe(scope, cost, providerId).catch(() =>
    logger.warn("[Vertical AI] Cost observation pending"),
  );
  if (cost !== null && scope.reservation)
    await settleVerticalAI(scope.options, {
      idempotency_key: scope.key,
      reservation_id: scope.reservation,
      provider_cost_usd: cost,
      origin: "provider_accounting",
      metadata: { provider_id: providerId },
    }).catch(() =>
      logger.warn("[Vertical AI] Settlement pending; reservation retained"),
    );
}
function reportedCost(value: any): number | null {
  const cost = value?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : null;
}
export function makeVerticalAIFetch(
  ctx?: NodeExecutionContext,
  baseFetch: typeof fetch = fetch,
  deps?: Dependencies,
): typeof fetch {
  return (async (input: any, init?: RequestInit) => {
    if (!deps && !isVerticalAIProject()) return baseFetch(input, init);
    if (typeof init?.body !== "string")
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    init.signal?.throwIfAborted();
    let body = JSON.parse(init.body);
    const model = String(body.model || "");
    const scope = await begin(
      ctx,
      model,
      init.body,
      () => {
        const q = modelQuote(model, deps?.quotes);
        const b = boundedOpenRouterRequest(body, q);
        body = b.body;
        return { cost: b.cost, version: q.version };
      },
      deps,
    );
    // Unknown cost on transport failure: no release/refund on timeout.
    if (init.signal?.aborted || ctx?.abortSignal?.aborted) {
      // No provider call has been dispatched: zero is known, not assumed.
      await finish(scope, 0);
      (init.signal?.aborted ? init.signal : ctx?.abortSignal)?.throwIfAborted();
    }
    const response = await baseFetch(input, {
      ...init,
      body: JSON.stringify(body),
    });
    if (!scope) return response;
    if (!response.ok) {
      await finish(scope, null);
      return response;
    }
    if (!body.stream) {
      const text = await response.text();
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      await finish(scope, reportedCost(payload), payload?.id);
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    if (!response.body) {
      await finish(scope, null);
      return response;
    }
    // Consume with backpressure. No tee that continues spending after cancel.
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "",
      cost: number | null = null,
      providerId: string | undefined,
      closed = false,
      completed = false;
    async function account() {
      if (closed) return;
      closed = true;
      await finish(scope, completed ? cost : null, providerId);
    }
    async function frames(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      if (buffer.length > 1024 * 1024)
        throw new Error("Provider accounting frame too large");
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        if (line.slice(5).trim() === "[DONE]") {
          completed = true;
          continue;
        }
        let p: any;
        try {
          p = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        if (p.id && !providerId) {
          providerId = String(p.id);
          await observe(scope!, null, providerId).catch(() => {});
        }
        const next = reportedCost(p);
        if (next !== null) cost = next;
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            await frames(new TextEncoder().encode("\n"));
            await account();
            controller.close();
          } else {
            await frames(next.value);
            controller.enqueue(next.value);
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          await account();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
        await account();
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;
}
export async function verticalAIOperation<T>(
  ctx: NodeExecutionContext,
  model: string,
  content: string,
  estimate: (q: CostQuote) => number,
  run: () => Promise<T>,
  cost: (result: T, q: CostQuote) => number | null,
): Promise<T> {
  let q: CostQuote | undefined;
  const scope = await begin(ctx, model, content, () => {
    q = modelQuote(model);
    return { cost: estimate(q), version: q.version };
  });
  if (ctx.abortSignal?.aborted) {
    await finish(scope, 0);
    ctx.abortSignal.throwIfAborted();
  }
  const result = await run();
  if (scope && !q) {
    try {
      q = modelQuote(model);
    } catch {}
  }
  await finish(scope, q ? cost(result, q) : null);
  return result;
}
/** PCM WAV has a verifiable duration. Compressed formats require a trusted decoder. */
export function pcmWavSeconds(bytes: Uint8Array): number {
  const b = Buffer.from(bytes);
  if (
    b.length < 44 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WAVE" ||
    b.readUInt32LE(4) + 8 !== b.length
  )
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  let rate = 0,
    block = 0,
    data = 0;
  let p = 12;
  for (; p + 8 <= b.length;) {
    const size = b.readUInt32LE(p + 4);
    if (p + 8 + size > b.length)
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    const id = b.toString("ascii", p, p + 4);
    if (id === "fmt ") {
      if (rate || data || size !== 16 || b.readUInt16LE(p + 8) !== 1)
        throw new VerticalAIRuntimeError("unsupported_cost_bound");
      const channels = b.readUInt16LE(p + 10),
        hz = b.readUInt32LE(p + 12),
        bits = b.readUInt16LE(p + 22);
      block = b.readUInt16LE(p + 20);
      rate = b.readUInt32LE(p + 16);
      if (
        ![1, 2].includes(channels) ||
        ![8, 16, 24, 32].includes(bits) ||
        hz < 8000 ||
        hz > 192000 ||
        block !== (channels * bits) / 8 ||
        rate !== hz * block
      )
        throw new VerticalAIRuntimeError("unsupported_cost_bound");
    } else if (id === "data") {
      if (!rate || data)
        throw new VerticalAIRuntimeError("unsupported_cost_bound");
      data = size;
    } else {
      // Reject alternate waveform/LIST/silence chunks and ambiguous formats;
      // they need decoding before their duration can be bounded reliably.
      throw new VerticalAIRuntimeError("unsupported_cost_bound");
    }
    p += 8 + size + (size % 2);
  }
  if (p !== b.length || !rate || !block || !data || data % block)
    throw new VerticalAIRuntimeError("unsupported_cost_bound");
  return data / rate;
}
