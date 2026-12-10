const STATUS_NO_RETRY = new Set([
  400, 401, 402, 403, 404, 405, 406, 409, 410, 411, 412, 413, 414, 415, 416, 422,
]);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchJsonWithRetry(
  url: string,
  init: RequestInit,
  options?: { maxRetries?: number; baseDelayMs?: number }
): Promise<any> {
  const maxRetries = options?.maxRetries ?? 2;
  const baseDelayMs = options?.baseDelayMs ?? 300;

  let lastError: any;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, init);
      const data: any = await response.json().catch(() => ({}));

      if (!response.ok) {
        const errMessage =
          data?.error?.message ||
          data?.error ||
          `HTTP ${response.status}`;
        const error = new Error(errMessage) as Error & { status?: number; responseData?: any };
        error.status = response.status;
        error.responseData = data;

        if (STATUS_NO_RETRY.has(response.status) || attempt === maxRetries) {
          throw error;
        }

        await wait(baseDelayMs * Math.pow(2, attempt));
        continue;
      }

      return data;
    } catch (error: any) {
      lastError = error;

      // Si no es un error HTTP explícito o no es no-retry, reintentar.
      const status = error?.status as number | undefined;
      if (attempt === maxRetries || (status && STATUS_NO_RETRY.has(status))) {
        break;
      }

      await wait(baseDelayMs * Math.pow(2, attempt));
    }
  }

  throw lastError || new Error("Unknown provider request error");
}

export function removeAdditionalPropertiesDeep(value: any): any {
  if (Array.isArray(value)) {
    return value.map(removeAdditionalPropertiesDeep);
  }
  if (value && typeof value === "object") {
    const output: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "additionalProperties") continue;
      output[k] = removeAdditionalPropertiesDeep(v);
    }
    return output;
  }
  return value;
}
