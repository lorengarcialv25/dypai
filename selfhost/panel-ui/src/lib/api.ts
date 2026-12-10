// Calls to the box's admin API with the session cookie and, for writes, the
// CSRF token (api/src/panel/*). Same endpoints the old panel used.

let csrf: string | null = null;
let onUnauthorized: () => void = () => {};
export const setCsrf = (v: string | null) => { csrf = v; };
export const setOnUnauthorized = (fn: () => void) => { onUnauthorized = fn; };

export class ApiError extends Error {
  constructor(message: string, public status: number, public data: unknown) { super(message); }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw new ApiError("No hay conexión con tu servidor. Comprueba tu internet y vuelve a intentarlo.", 0, null);
  }
  let data: any = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && path !== "/panel/api/login") {
    onUnauthorized();
    throw new ApiError("Tu sesión ha terminado. Vuelve a entrar.", 401, data);
  }
  if (!res.ok) throw new ApiError((data && data.error) || `Error ${res.status}`, res.status, data);
  return data as T;
}

export const appPath = (app: string) => `/v1/apps/${encodeURIComponent(app)}`;

// ─── Shapes the API answers with ─────────────────────────────────────────────

export interface PanelApp {
  app: string; web: string; api: string; status: "ok" | "down"; own_webs: string[];
  db_bytes: number; files_bytes: number | null; version: number | null; version_at: string | null; created_at: string;
}
export interface Created { app: string; web: string; api: string; ready: boolean; dns: string[] }
export interface ConnectInfo { admin_url: string; mcp_url: string; token: string }
export interface Version { n: number; created_at: string; message: string | null; size_bytes: number | string }
export interface CredentialType {
  type: string; name: string; description?: string; oauth2?: boolean;
  fields: { name: string; label: string; secret?: boolean; required?: boolean; options?: string[]; placeholder?: string; description?: string }[];
}
export interface Saved { name: string; type?: string; created_at?: string; updated_at?: string }
export interface AuthInfo { providers: { provider: string; enabled: boolean }[]; callback_urls: { google: string } }
export interface ImportJob { id: string; state: "running" | "done" | "failed"; step?: string; app?: string; web?: string; error?: string; log?: string[] }
