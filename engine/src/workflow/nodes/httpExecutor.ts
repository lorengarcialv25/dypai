import type { DypaiAction } from "./types";

/**
 * Ejecutor HTTP compartido para acciones declarativas (Stripe, Telegram, etc.).
 * Elimina la duplicación de lógica de fetch entre nodos de integración.
 */
export async function executeHttpAction(
  action: DypaiAction,
  params: Record<string, any>,
  baseUrl?: string,
  abortSignal?: AbortSignal
): Promise<any> {
  if (!action.api) {
    throw new Error(`Action "${action.key}" has no api definition.`);
  }

  const url = typeof action.api.url === "function" ? action.api.url(params) : action.api.url;
  const method = typeof action.api.method === "function" ? action.api.method(params) : action.api.method;
  const headers = {
    ...action.api.headers(params),
    ...((params.__extraHeaders as Record<string, string> | undefined) || {}),
  };
  const rawBody = action.api.body ? action.api.body(params) : undefined;

  // Actions can return { body: "encoded_string" } for form-urlencoded,
  // or a plain object/string for JSON serialization.
  let body: string | undefined;
  if (method !== "GET" && rawBody != null) {
    if (typeof rawBody === "string") {
      body = rawBody;
    } else if (typeof rawBody === "object" && rawBody !== null && "body" in rawBody && typeof (rawBody as any).body === "string") {
      body = (rawBody as any).body;
    } else {
      body = JSON.stringify(rawBody);
    }
  }

  const fullUrl = url.startsWith("http") ? url : `${baseUrl}${url}`;

  let response: Response;
  try {
    response = await fetch(fullUrl, {
      method,
      headers,
      body,
      signal: abortSignal,
    });
  } catch (error: any) {
    if (abortSignal?.aborted) {
      throw (abortSignal.reason instanceof Error
        ? abortSignal.reason
        : new Error("Workflow execution was aborted."));
    }
    throw error;
  }

  if (action.mapResponse) {
    return await action.mapResponse(response, params);
  }

  return await response.json();
}
