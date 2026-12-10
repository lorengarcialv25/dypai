/**
 * An app's credentials (keys of its services: OpenAI, Stripe, Resend…),
 * project secrets (`ref.secret("NAME")` / `${secrets.NAME}`) and social login
 * providers (Google…). All live in the app's own `system.credentials`, sealed
 * with the app's key (box.ts sealForApp), exactly as the engine reads them.
 *
 * Values only go IN: nothing here ever returns a stored value, not even
 * partially. Lists give names, types and dates.
 *
 * Neither credentials nor secrets are cached by the engine (resolved on every
 * run), so a change is live on the next request. Login providers are: the
 * engine keeps one auth instance per app, evicted with /admin/auth/invalidate.
 */
import { appDb, engineFetch, HttpError, sealForApp, type App } from "./box";

const MAX_VALUE = 64 * 1024;
const CRED_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;
const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** A field whose value is secret (CLI reads it hidden). The registry has no flag for it. */
const SECRET_FIELD_RE = /key|secret|token|pass|sid|private|credential/i;
/** Social login providers the engine reads (core/auth-service.ts loadOAuthCredentials). */
export const AUTH_PROVIDERS = ["google", "github", "apple", "discord", "microsoft"] as const;

export interface CredentialField {
  name: string; label: string; required: boolean; secret: boolean;
  description?: string; placeholder?: string; options?: string[];
}
export interface CredentialType {
  type: string; name: string; description: string; fields: CredentialField[];
  /** Needs a browser sign-in (OAuth2) that the box cannot do yet. */
  oauth2: boolean;
}

let typesCache: CredentialType[] | null = null;

/** CREDENTIAL_REGISTRY of the engine (engine/src/workflow/nodes/credentials.ts), served by the engine itself. */
export async function credentialTypes(app: App): Promise<CredentialType[]> {
  if (typesCache) return typesCache;
  const r = await engineFetch(app, "/api/v0/credentials/types");
  if (!r.ok || !Array.isArray(r.json)) throw new HttpError(502, `the engine did not return the credential types (HTTP ${r.status})`);
  typesCache = r.json.map((d: any) => ({
    type: String(d.name),
    name: String(d.display_name || d.name),
    description: String(d.description || ""),
    oauth2: !!d.oauth2_config,
    fields: (d.schema_json?.properties || []).map((p: any) => ({
      name: String(p.name),
      label: String(p.displayName || p.name),
      required: p.required === true,
      secret: SECRET_FIELD_RE.test(String(p.name)) && p.type !== "options" && p.type !== "boolean",
      ...(p.description ? { description: String(p.description) } : {}),
      ...(p.placeholder ? { placeholder: String(p.placeholder) } : {}),
      ...(Array.isArray(p.options) ? { options: p.options.map((o: any) => String(o?.value ?? o)) } : {}),
    })),
  })).sort((a: CredentialType, b: CredentialType) => a.type.localeCompare(b.type));
  return typesCache!;
}

function checkData(def: CredentialType, data: unknown): Record<string, string | number | boolean> {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "data must be an object of fields");
  const known = new Map(def.fields.map((f) => [f.name, f]));
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (!known.has(k)) {
      throw new HttpError(400, `'${def.type}' has no field '${k}'. Fields: ${def.fields.map((f) => f.name).join(", ")}`);
    }
    if (v === null || v === undefined || v === "") continue;
    if (!["string", "number", "boolean"].includes(typeof v)) throw new HttpError(400, `field '${k}' must be text`);
    const options = known.get(k)!.options;
    if (options && !options.includes(String(v))) throw new HttpError(400, `field '${k}' must be one of: ${options.join(", ")}`);
    out[k] = v as string | number | boolean;
  }
  const missing = def.fields.filter((f) => f.required && (out[f.name] === undefined || String(out[f.name]).trim() === ""));
  if (missing.length) throw new HttpError(400, `missing required field(s) for '${def.type}': ${missing.map((f) => f.name).join(", ")}`);
  if (JSON.stringify(out).length > MAX_VALUE) throw new HttpError(413, "value too large");
  return out;
}

/** One writer at a time per app database (name uniqueness is checked, not a constraint). */
async function locked<T>(app: App, fn: (tx: any) => Promise<T>): Promise<T> {
  return appDb(app.db_name).begin(async (tx: any) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('dypai-selfhost-credentials'))`;
    return fn(tx);
  }) as Promise<T>;
}

// ─── Credentials ─────────────────────────────────────────────────────────────

export async function listCredentials(app: App) {
  return appDb(app.db_name)`
    SELECT id::text, name, type, created_at, updated_at FROM system.credentials
    WHERE type <> 'custom' ORDER BY name, created_at`;
}

export async function saveCredential(app: App, body: any) {
  const name = String(body?.name || "").trim();
  const type = String(body?.type || "").trim();
  if (!CRED_NAME_RE.test(name)) throw new HttpError(400, "name is required: letters, digits, spaces, '.', '_' or '-' (up to 80)");
  if (type === "custom") throw new HttpError(400, "project secrets are saved with the secrets API (./dypai secret set)");
  const def = (await credentialTypes(app)).find((t) => t.type === type);
  if (!def) throw new HttpError(400, `unknown credential type '${type}' (see the list of types)`);
  const data = checkData(def, body?.data);
  const sealed = await sealForApp(app, data);
  return locked(app, async (tx) => {
    const rows = await tx`SELECT id::text, type FROM system.credentials WHERE name = ${name} AND type <> 'custom'`;
    if (rows.length > 1) throw new HttpError(409, `there are ${rows.length} credentials named '${name}': delete the extra ones first`);
    if (rows[0] && rows[0].type !== type) {
      throw new HttpError(409, `a credential named '${name}' already exists with type '${rows[0].type}': choose another name or delete it first`);
    }
    if (rows[0]) {
      await tx`UPDATE system.credentials SET data_encrypted = ${sealed}, updated_at = now() WHERE id = ${rows[0].id}::uuid`;
      return { id: rows[0].id, name, type, status: "updated", fields: Object.keys(data) };
    }
    const [row] = await tx`
      INSERT INTO system.credentials (name, type, data_encrypted, created_by)
      VALUES (${name}, ${type}, ${sealed}, 'selfhost-admin') RETURNING id::text`;
    return { id: row.id, name, type, status: "created", fields: Object.keys(data) };
  });
}

export async function deleteCredential(app: App, name: string) {
  if (!name) throw new HttpError(400, "name is required");
  return locked(app, async (tx) => {
    const rows = await tx`SELECT id::text FROM system.credentials WHERE name = ${name} AND type <> 'custom'`;
    if (!rows.length) throw new HttpError(404, `no credential named '${name}'`);
    const ids = rows.map((r: any) => r.id);
    const used = await tx`SELECT provider FROM system.auth_providers WHERE credential_id::text = ANY(${ids})`;
    if (used.length) {
      throw new HttpError(409, `'${name}' is the ${used.map((u: any) => u.provider).join(", ")} sign-in of this app: turn it off first (auth ... --off)`);
    }
    await tx`DELETE FROM system.credentials WHERE id::text = ANY(${ids})`;
    return { name, deleted: rows.length };
  });
}

// ─── Project secrets (type 'custom', resolved by name) ───────────────────────

export async function listSecrets(app: App) {
  return appDb(app.db_name)`
    SELECT name, created_at, updated_at FROM system.credentials WHERE type = 'custom' ORDER BY name`;
}

export async function saveSecret(app: App, body: any) {
  const name = String(body?.name || "").trim();
  if (!SECRET_NAME_RE.test(name)) throw new HttpError(400, "secret name: letters, digits and '_', starting with a letter (e.g. STRIPE_KEY)");
  if (typeof body?.value !== "string" || body.value === "") throw new HttpError(400, "value is required (text)");
  if (body.value.length > MAX_VALUE) throw new HttpError(413, "value too large");
  // The engine reads { value } (workflow/stepExecutor.ts loadProjectSecrets).
  const sealed = await sealForApp(app, { value: body.value });
  return locked(app, async (tx) => {
    const updated = await tx`
      UPDATE system.credentials SET data_encrypted = ${sealed}, updated_at = now()
      WHERE name = ${name} AND type = 'custom' RETURNING id`;
    if (updated.length) return { name, status: "updated" };
    await tx`INSERT INTO system.credentials (name, type, data_encrypted, created_by) VALUES (${name}, 'custom', ${sealed}, 'selfhost-admin')`;
    return { name, status: "created" };
  });
}

export async function deleteSecret(app: App, name: string) {
  const r = await appDb(app.db_name)`DELETE FROM system.credentials WHERE name = ${name} AND type = 'custom' RETURNING id`;
  if (!r.length) throw new HttpError(404, `no secret named '${name}'`);
  return { name, deleted: r.length };
}

// ─── Social login (system.auth_providers, like the cloud Control Plane) ──────

export function oauthCallbackUrl(apiBase: string, provider: string) {
  return `${apiBase}/api/v0/auth/callback/${provider}`;
}

export async function listAuthProviders(app: App, apiBase: string) {
  const rows = await appDb(app.db_name)`
    SELECT p.provider, p.enabled, c.name AS credential, p.updated_at
    FROM system.auth_providers p LEFT JOIN system.credentials c ON c.id = p.credential_id
    ORDER BY p.provider`;
  return {
    providers: rows,
    // What to paste in the provider's console ("Authorized redirect URI").
    callback_urls: Object.fromEntries(AUTH_PROVIDERS.map((p) => [p, oauthCallbackUrl(apiBase, p)])),
  };
}

export async function saveAuthProvider(app: App, provider: string, body: any, apiBase: string) {
  if (!(AUTH_PROVIDERS as readonly string[]).includes(provider)) {
    throw new HttpError(400, `provider must be one of: ${AUTH_PROVIDERS.join(", ")}`);
  }
  const enabled = body?.enabled !== false;
  const clientId = typeof body?.client_id === "string" ? body.client_id.trim() : "";
  const clientSecret = typeof body?.client_secret === "string" ? body.client_secret.trim() : "";
  if ((clientId && !clientSecret) || (!clientId && clientSecret)) throw new HttpError(400, "client_id and client_secret go together");
  if (clientId.length > 1024 || clientSecret.length > 1024) throw new HttpError(413, "value too large");
  const sealed = clientId ? await sealForApp(app, { clientId, clientSecret }) : null;
  const type = `${provider}_oauth`;
  const name = `Auth ${provider[0].toUpperCase()}${provider.slice(1)} OAuth`;
  const result = await locked(app, async (tx) => {
    const [current] = await tx`SELECT credential_id::text FROM system.auth_providers WHERE provider = ${provider}`;
    let credentialId: string | null = current?.credential_id || null;
    if (sealed) {
      const [existing] = await tx`SELECT id::text FROM system.credentials WHERE type = ${type} ORDER BY created_at LIMIT 1`;
      if (existing) {
        credentialId = existing.id;
        await tx`UPDATE system.credentials SET name = ${name}, data_encrypted = ${sealed}, updated_at = now() WHERE id = ${existing.id}::uuid`;
      } else {
        const [row] = await tx`
          INSERT INTO system.credentials (name, type, data_encrypted, created_by)
          VALUES (${name}, ${type}, ${sealed}, 'selfhost-admin') RETURNING id::text`;
        credentialId = row.id;
      }
    } else if (enabled && !credentialId) {
      throw new HttpError(400, `client_id and client_secret are required to turn on ${provider} sign-in`);
    }
    await tx`
      INSERT INTO system.auth_providers (provider, enabled, credential_id, config)
      VALUES (${provider}, ${enabled}, ${credentialId}::uuid, '{}'::jsonb)
      ON CONFLICT (provider) DO UPDATE
      SET enabled = EXCLUDED.enabled, credential_id = EXCLUDED.credential_id, config = '{}'::jsonb, updated_at = now()`;
    return { provider, enabled, callback_url: oauthCallbackUrl(apiBase, provider) };
  });
  // The engine caches one auth instance per app: drop it so the change is live now.
  const inv = await engineFetch(app, "/api/v0/admin/auth/invalidate", { method: "POST", body: {} });
  return { ...result, live: inv.ok ? "now" : "within 30 minutes (the engine did not confirm the reload)" };
}
