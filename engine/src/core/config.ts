import { z } from "zod";

// Helper para limpiar comillas de variables de entorno (Bun nativo a veces las incluye)
const cleanEnvValue = (val: any) => {
  if (typeof val !== "string") return val;
  return val.replace(/^['"]|['"]$/g, "");
};

const envSchema = z.object({
  DATABASE_URL: z.string().optional().transform(cleanEnvValue),
  REDIS_URL: z.string().optional().transform(cleanEnvValue),
  // Sentinel (opcional, pero preferido en prod HA): "host1:26379,host2:26379,..."
  REDIS_SENTINELS: z.string().optional().transform(cleanEnvValue),
  REDIS_MASTER_NAME: z.string().optional().transform(cleanEnvValue),
  REDIS_PASSWORD: z.string().optional().transform(cleanEnvValue),
  JWT_SECRET: z.string().optional().transform(cleanEnvValue),
  GOTRUE_JWT_SECRET: z.string().optional().transform(cleanEnvValue),
  SECRET_KEY: z.string().optional().transform(cleanEnvValue),
  PROJECT_ID: z.string().default("local_dev").transform(cleanEnvValue),
  PORT: z.coerce.number().default(8001),
  LIMIT_STORAGE_GB: z.coerce.number().default(1.0),
  // Variables adicionales del .env original
  GOTRUE_URL: z.string().default("http://localhost:9999").transform(cleanEnvValue),
  PROJECT_API_KEY: z.string().optional().transform(cleanEnvValue),
  ENCRYPTION_KEY: z.string().optional().transform(cleanEnvValue),
  USAGE_TRACKING_ENABLED: z.string().default("false").transform(v => cleanEnvValue(v) === "true"),
  STORAGE_API_URL: z.string().default("http://localhost:8000").transform(cleanEnvValue),
  // Control plane API (FastAPI) para llamadas server-side engine→api, p.ej.
  // el handoff SSO de verticales. Default = Service interno del clúster.
  PLATFORM_API_URL: z.string().default("http://dypai-core-api-svc").transform(cleanEnvValue),
  STORAGE_SERVICE_ROLE_KEY: z.string().optional().transform(cleanEnvValue),
  WORKFLOW_GLOBAL_TIMEOUT_SECONDS: z.coerce.number().default(120),
  // TEMPORAL: suelo mínimo de timeout de workflow para TODOS los planes. Evita que
  // planes con timeout bajo (Free=10s, Lite=20s) corten workflows lentos como la
  // generación de imagen. 0 = desactivado. Retirar cuando exista el budget por-org.
  WORKFLOW_MIN_TIMEOUT_SECONDS: z.coerce.number().default(60),
  MAX_WORKFLOW_STEPS: z.coerce.number().default(1000),
  // ─── Capacidad Fase 2: dos contadores (trabajo vs vivas) ──────────────────
  // off     → exactamente el comportamiento de la Fase 1 (un contador).
  // shadow  → los dos contadores miden y registran divergencias, manda el viejo.
  // enforce → la admisión pasa al contador de VIVAS (max_concurrency × el
  //           multiplicador) y cada nodo toma un hueco de TRABAJO mientras
  //           ejecuta, soltándolo en las esperas externas (patrón Trigger.dev).
  // Mismo protocolo que INPROCESS_JS_VM_GUARD: sombra ≥72h antes de enforce.
  GATE_WORK_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // Vivas = max_concurrency × este multiplicador (interino hasta que plan_config
  // tenga columna propia en la Fase 3). Protege memoria/conexiones, no CPU.
  GATE_LIVE_MULTIPLIER: z.coerce.number().default(5),
  METRICS_DATABASE_URL: z.string().optional().transform(cleanEnvValue),
  CONFIG_DATABASE_URL: z.string().optional().transform(cleanEnvValue), // Pool mode: central DB for project configs
  PLATFORM_ENCRYPTION_KEY: z.string().optional().transform(cleanEnvValue), // Pool mode: Fernet key to decrypt project secrets
  // Rotation only: comma-separated previous platform Fernet keys, accepted for DECRYPTION only.
  PLATFORM_ENCRYPTION_KEYS_PREVIOUS: z.string().optional().transform(cleanEnvValue),
  FREE_MASTER_DB_PASS: z.string().optional().transform(cleanEnvValue), // Pool mode: master password for internal postgres
  FREE_MASTER_DB_HOST: z.string().default("dypai-postgres-free-rw").transform(cleanEnvValue), // Pool mode: hostname (ClusterIP for local, DNS for prod)
  // Transaction-mode pgbouncer in front of the free Postgres. When set, the
  // per-project QUERY pools (getProjectDb) route through it instead of hitting
  // the primary directly — turning thousands of logical connections into a few
  // dozen real ones. Empty = OFF (direct, current behaviour). Realtime LISTEN
  // connections intentionally stay direct (LISTEN doesn't survive transaction
  // pooling). prepare:false is applied automatically when routed.
  FREE_DB_POOLER_HOST: z.string().default("").transform(cleanEnvValue),
  // ─── Connection pool sizing (pool mode) ───────────────────────────────────
  // Per-project Postgres pool size and how many project pools a pod keeps. The
  // product (POOL_MAX × MAX_POOLS) is the connection CEILING one pod can open
  // against the project DBs; keep (pods × that product) under the backend's
  // max_connections. Route free DBs through pgbouncer to relax this safely.
  PROJECT_DB_POOL_MAX: z.coerce.number().default(5),
  PROJECT_DB_MAX_POOLS: z.coerce.number().default(200),
  PROJECT_DB_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(1).default(10000),
  PROJECT_DB_MAX_WAITING: z.coerce.number().int().min(0).default(100),
  // Intended per-statement cap (ms) so a runaway user query cannot pin a pool
  // connection. NOTE: it must NOT be passed as a postgres.js `connection`
  // (startup) parameter — pgbouncer rejects that with 08P01. Apply it at the
  // ROLE level (ALTER ROLE <app> SET statement_timeout) which is pooling-safe.
  // Kept here to document the intended value for that role-level config.
  PROJECT_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().default(30000),
  // Control-plane (config) DB pool. Goes through the Supabase pooler, so it can
  // be larger than the per-project pools without pressuring a raw backend.
  CONFIG_DB_POOL_MAX: z.coerce.number().default(10),
  // Cap on simultaneous per-project realtime LISTEN connections per pod (each
  // holds one dedicated DB connection open). Beyond this, new projects' WS
  // clients still connect but won't receive live table-change events.
  REALTIME_MAX_PROJECT_LISTENERS: z.coerce.number().default(500),
  // Backend's configured max_connections, if known. Lets /metrics compute a
  // connection-utilization % — the key "am I near the cliff" signal for KEDA
  // autoscaling and alerts. 0 = unknown → utilization reported as null.
  DB_BACKEND_MAX_CONNECTIONS: z.coerce.number().default(0),
  // Optional token for scraping /metrics outside the in-cluster service path.
  // When set, Host-based auth is disabled — scrapers (KEDA, Prometheus) must send
  // Authorization: Bearer <token> or X-DYPAI-Metrics-Token. Sync the same value
  // into the dypai-pool-engine-metrics-auth K8s secret (see keda-pool-engine-scaledobject.yaml).
  METRICS_AUTH_TOKEN: z.string().default("").transform(cleanEnvValue),
  USAGE_TRACKING_PROVIDER: z.string().default("timescale").transform(cleanEnvValue),
  // Supervisor de Memoria
  MAX_MEMORY_RSS_MB: z.coerce.number().default(256),
  AUTO_RESTART_INTERVAL_MS: z.coerce.number().default(0), // 0 = desactivado
  IDLE_REFRESH_SECONDS: z.coerce.number().default(60), // Tiempo sin requests para limpiar memoria (0 = desactivado)
  // Workers/Jobs
  WORKER_MODE: z.enum(["local", "distributed"]).default("distributed"), // local = Piscina, distributed = BullMQ + Redis
  ASYNC_EXECUTION_ENABLED: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  SYNC_RESPONSE_WITH_WORKERS: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  WORKER_POOL_SIZE: z.coerce.number().default(1),
  WORKER_POOL_SIZE_MIN: z.coerce.number().default(0), // Mínimo de workers calientes (hibernación no les afecta)
  WORKER_CONCURRENCY: z.coerce.number().default(12), // Alto para I/O-bound workflows
  WORKER_CONCURRENCY_MIN: z.coerce.number().default(1),
  WORKER_RSS_SOFT_LIMIT_MB: z.coerce.number().default(0), // 0 = desactivado
  JOB_TIMEOUT_MS: z.coerce.number().default(120000),
  WORKER_MAX_RSS_MB: z.coerce.number().default(512),
  WORKER_MAX_JOBS: z.coerce.number().default(100), // Reciclar worker después de N jobs
  WORKER_IDLE_TIMEOUT_MS: z.coerce.number().default(0), // 0 = desactivado, KEDA controla scale-to-zero
  WORKER_RETRY_ON_EXIT_MAX: z.coerce.number().default(2),
  // JavaScript Code Node limits (set per plan by control plane)
  JS_CODE_MAX_TIMEOUT_MS: z.coerce.number().default(5000), // Free=5000, Starter=10000, Pro=20000, Ultra=30000
  JS_CODE_MAX_DB_CALLS: z.coerce.number().default(50),     // Free=50, Starter=100, Pro=200, Ultra=500
  JS_CODE_MAX_HTTP_CALLS: z.coerce.number().default(10),   // Free=10, Starter=20, Pro=50, Ultra=100
  JS_CODE_MAX_STORAGE_CALLS: z.coerce.number().default(20), // Free=20, Starter=50, Pro=100, Ultra=200
  JS_CODE_MAX_DYPAI_CALLS: z.coerce.number().default(5),   // Free=5, Starter=10, Pro=20, Ultra=50
  // Managed AI / OpenRouter
  OPENROUTER_API_KEY: z.string().optional().transform(cleanEnvValue),
  OPENROUTER_BASE_URL: z.string().default("https://openrouter.ai/api/v1").transform(cleanEnvValue),
  OPENROUTER_SITE_URL: z.string().default("https://dypai.ai").transform(cleanEnvValue),
  OPENROUTER_APP_NAME: z.string().default("DYPAI").transform(cleanEnvValue),
  AI_MANAGED_ENABLED: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  // M8: verify provider-signed trigger webhooks (Telegram secret_token, Twilio
  // signature). OFF by default — existing Telegram webhooks must be re-activated
  // (re-published) to carry the derived secret_token before enabling.
  WEBHOOK_TRIGGER_VERIFY: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  // Idempotency: drop duplicate inbound webhook deliveries (same Stripe event id
  // or Idempotency-Key header) instead of re-running the workflow. Fail-safe —
  // only acts when a dedup key is present and the schema is available. Default ON.
  WEBHOOK_DEDUP_ENABLED: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  // Max provider-driven attempts per event_key. Only terminal-rejected+200 when
  // WEBHOOK_ATTEMPT_CAP_ENFORCED=true — keep false until failure alerts are live.
  WEBHOOK_ATTEMPT_CAP: z.coerce.number().default(8),
  WEBHOOK_ATTEMPT_CAP_ENFORCED: z.string().default("false").transform((v) => cleanEnvValue(v) === "true"),
  // Running/pending claims older than this are reclaimed as failed so retries
  // are not stuck forever after a process crash mid-delivery.
  WEBHOOK_CLAIM_TTL_SECONDS: z.coerce.number().default(900),
  AI_MONTHLY_INCLUDED_USD: z.coerce.number().default(0),
  AI_MONTHLY_HARD_LIMIT_USD: z.coerce.number().default(0),
  AI_MARKUP_RATE: z.coerce.number().default(0.15),
  AI_RATE_LIMIT_RPM: z.coerce.number().default(10),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().default(8192),
  AI_ALLOWED_MODELS: z.string().default("google/gemini-3.1-flash-lite-preview,google/gemini-3.8-flash,openai/gpt-5-nano,openai/gpt-5.6-luna,x-ai/grok-4.5,google/gemini-3.5-flash,deepseek/deepseek-v4-flash,z-ai/glm-5.2,anthropic/claude-sonnet-5").transform(cleanEnvValue),
  // Default managed model when a flow/node leaves the model unset (e.g. agents).
  // Change this once and every project picks it up — no client package bump.
  AI_DEFAULT_MODEL: z.string().default("google/gemini-3.1-flash-lite-preview").transform(cleanEnvValue),
  // Semantic alias → OpenRouter model_id for DYPAI Managed AI (comma-separated alias=model pairs).
  AI_MODEL_ALIASES: z.string().default(
    "cheap=openai/gpt-5-nano,fast=google/gemini-3.8-flash,balanced=google/gemini-3.8-flash,smart=anthropic/claude-sonnet-5",
  ).transform(cleanEnvValue),
  // Reasoning policy: model=effort, optionally overridden by alias@model=effort.
  // Model-scoped aliases keep tiers distinct without leaking effort on fallback.
  // Reasoning is a request option; never append it to an OpenRouter model ID.
  AI_MODEL_REASONING_EFFORTS: z.string().default(
    "openai/gpt-5.6-luna=high,fast@google/gemini-3.8-flash=low,balanced@google/gemini-3.8-flash=medium",
  ).transform(cleanEnvValue),
  // Kill-switch opcional para modelos de imagen (lista separada por comas).
  // Vacío = sin restricción extra; el catálogo lo valida el nodo image_generation.
  AI_IMAGE_ALLOWED_MODELS: z.string().default("").transform(cleanEnvValue),
  // Modelo de imagen gestionado por la plataforma. NO configurable por el usuario/agente;
  // solo se cambia por env. El nodo image_generation siempre usa este modelo.
  // ⚠️ Mantener alineado con MCP_DEFAULT_IMAGE_MODEL / BUILDER_IMAGE_MODEL
  // (dypai-mcp-cloud `images_sdk/pricing.py` y dypai-builder-agent). Si difieren,
  // engine y MCP generan con modelos distintos sin avisar.
  AI_DEFAULT_IMAGE_MODEL: z.string().default("black-forest-labs/flux.2-pro").transform(cleanEnvValue),
  // Tarifa USD→crédito para imágenes. MISMO nombre y valor que usa el MCP/builder,
  // para que el cobro de imágenes sea idéntico en ambos caminos.
  AI_CREDIT_TARGET_PROVIDER_COST_USD: z.coerce.number().default(0.13),
  // DYPAI Managed web search (built-in agent tools — no user API key required)
  DYPAI_WEB_SEARCH_PROVIDER: z.enum(["tavily", "brave"]).default("tavily").transform(cleanEnvValue),
  DYPAI_WEB_SEARCH_API_KEY: z.string().optional().transform(cleanEnvValue),
  DYPAI_WEB_SEARCH_BASE_URL: z.string().default("https://api.tavily.com").transform(cleanEnvValue),
  DYPAI_BRAVE_SEARCH_API_KEY: z.string().optional().transform(cleanEnvValue),
  DYPAI_BRAVE_SEARCH_BASE_URL: z.string().default("https://api.search.brave.com/res/v1").transform(cleanEnvValue),
  // AI Credits charged per web_search tool invocation (flat rate, like image generation)
  DYPAI_WEB_SEARCH_CREDITS_PER_CALL: z.coerce.number().default(0.05),
  // Managed audio transcription (OpenAI /v1/audio/transcriptions — not OpenRouter)
  OPENAI_API_KEY: z.string().optional().transform(cleanEnvValue),
  TRANSCRIPTION_PROVIDER: z.string().default("openai").transform(cleanEnvValue),
  TRANSCRIPTION_MODEL: z.string().default("gpt-4o-mini-transcribe").transform(cleanEnvValue),
  TRANSCRIPTION_MAX_BYTES: z.coerce.number().default(12 * 1024 * 1024),
  // Provider cost used when OpenAI returns duration usage (seconds).
  TRANSCRIPTION_USD_PER_MINUTE: z.coerce.number().default(0.003),
  // Fallback token pricing when usage is token-based (per 1M tokens).
  TRANSCRIPTION_INPUT_USD_PER_MILLION: z.coerce.number().default(1.25),
  TRANSCRIPTION_OUTPUT_USD_PER_MILLION: z.coerce.number().default(5.0),
  TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().default(60_000),
  JOB_RESULT_TTL_SECONDS: z.coerce.number().default(3600),
  LOG_LEVEL: z.enum(["DEBUG", "INFO", "WARN", "ERROR", "NONE"]).default("ERROR"),
  // Email hook (GoTrue send_email)
  RESEND_API_KEY: z.string().optional().transform(cleanEnvValue),
  SITE_URL: z.string().optional().transform(cleanEnvValue),
  // Secreto del hook `send_email` de GoTrue (Standard Webhooks).
  // Vacío = las rutas `/_hooks` quedan cerradas. Ver DYP-379.
  GOTRUE_HOOK_SECRET: z.string().default("").transform(cleanEnvValue),
  GOTRUE_SMTP_HOST: z.string().default("smtp.resend.com").transform(cleanEnvValue),
  GOTRUE_SMTP_PORT: z.string().default("587").transform(cleanEnvValue),
  GOTRUE_SMTP_USER: z.string().default("").transform(cleanEnvValue),
  GOTRUE_SMTP_PASS: z.string().default("").transform(cleanEnvValue),
  GOTRUE_SMTP_ADMIN_EMAIL: z.string().default("noreply@dypai.ai").transform(cleanEnvValue),
  GOTRUE_SMTP_SENDER_NAME: z.string().default("DYPAI").transform(cleanEnvValue),
  GOTRUE_MAILER_SUBJECTS_CONFIRMATION: z.string().default("Confirm Your Signup").transform(cleanEnvValue),
  GOTRUE_MAILER_SUBJECTS_RECOVERY: z.string().default("Reset Your Password").transform(cleanEnvValue),
  GOTRUE_MAILER_SUBJECTS_MAGIC_LINK: z.string().default("Your Magic Link").transform(cleanEnvValue),
  GOTRUE_MAILER_SUBJECTS_EMAIL_CHANGE: z.string().default("Confirm Email Change").transform(cleanEnvValue),
  SMTP_RELAY_URL: z.string().default("https://relay.dypai.es").transform(cleanEnvValue),
  SMTP_RELAY_KEY: z.string().optional().transform(cleanEnvValue),
  // DYPAI Mail (managed email node): platform-owned sender on a dedicated
  // subdomain (mail.dypai.ai), isolated from the auth/billing sender
  // (noreply@dypai.ai) so user workflow email can't poison the deliverability
  // of system emails. Per-app identity is the display name + reply-to, not the
  // address — any local-part on the verified domain works without extra DNS.
  DYPAI_MAIL_FROM_ADDRESS: z.string().default("noreply@mail.dypai.ai").transform(cleanEnvValue),
  // Auth redirect URL (frontend del usuario, configurable desde Settings)
  AUTH_REDIRECT_URL: z.string().default("").transform(cleanEnvValue),
  // URL base pública del engine (para construir webhook URLs, ej: https://proj.dypai.app)
  ENGINE_BASE_URL: z.string().default("").transform(cleanEnvValue),
  // Managed OAuth (DYPAI-owned Google app + central relay callback)
  DYPAI_MANAGED_GOOGLE_CLIENT_ID: z.string().default("").transform(cleanEnvValue),
  DYPAI_MANAGED_GOOGLE_CLIENT_SECRET: z.string().default("").transform(cleanEnvValue),
  DYPAI_OAUTH_RELAY_URL: z.string().default("").transform(cleanEnvValue),
  // Master switch for the managed-OAuth hardening (trustedOrigins allow-list,
  // cross-site cookies, OAuth code-exchange). OFF by default: with false, auth
  // behaves EXACTLY as before (trustedOrigins ["*"], legacy cookies, token in
  // the callback hash) so deploying this build never changes existing apps.
  // Flip to true only when activating managed Google (also needs the relay +
  // credentials above). Backward-compat + kill switch, same pattern as
  // CF_FUNCTIONS_ENABLED.
  MANAGED_OAUTH_ENABLED: z.string().default("false").transform((v) => cleanEnvValue(v) === "true"),
  // Endpoint .input() JSON Schema enforcement on /api/v0/*. Dual knobs so pool
  // engines can shadow live traffic while enforcing (or not) on draft hosts.
  // Values: off | shadow | enforce. Defaults stay off — never break prod on deploy.
  ENDPOINT_INPUT_VALIDATION_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  ENDPOINT_INPUT_VALIDATION_DRAFT_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // ─── CF Functions (tier de código potente sobre Cloudflare Workers for Platforms) ───
  // Interruptor maestro del runtime externo.
  CF_FUNCTIONS_ENABLED: z.string().default("false").transform((v) => cleanEnvValue(v) === "true"),
  // Pool multi-tenant: nunca ejecutar código de un proyecto dentro del proceso
  // compartido. Para rollout seguro se puede poner temporalmente false, desplegar
  // todas las functions y volver a true. El default seguro es true.
  POOL_FORCE_CF_JS: z.string().default("true").transform((v) => cleanEnvValue(v) === "true"),
  // Guardia sobre `node:vm` en el propio proceso. El enrutado ya manda el
  // tráfico de pool a los runtimes aislados, pero decide a partir del contexto
  // de la petición; esta guardia decide a partir del PROCESO, que es lo que de
  // verdad determina el daño: este proceso lleva PLATFORM_ENCRYPTION_KEY y
  // CONFIG_DATABASE_URL, así que un escape aquí no expone el proyecto que
  // llama, expone a todos los tenants.
  //   off     — sin guardia. Es lo correcto en engines dedicados de un tenant.
  //   shadow  — registra la llamada y la deja pasar. Desplegar aquí primero: un
  //             log en silencio es la prueba de que enforce no cambia nada.
  //   enforce — falla cerrado.
  // El default es "off" a propósito: en CI no hay PROJECT_ID, así que el proceso
  // de tests se ve a sí mismo como pool y cualquier otro default llenaría la
  // salida de tests de alarmas que no significan nada. El valor se activa en el
  // despliegue del pool, que es el único proceso donde el escape importa.
  INPROCESS_JS_VM_GUARD: z.enum(["off", "shadow", "enforce"]).default("off"),
  // Expectativas de salida de los flows (`.expect(...)`, DYP-266).
  //   enforce — se validan antes del primer nodo y se evalúan sobre la
  //             respuesta; si no se cumplen, la ejecución acaba failed /
  //             expect_failed.
  //   reject  — este binario RECHAZA cualquier workflow que lleve
  //             expectativas antes de ejecutar un solo nodo. Es la postura de
  //             retroceso: un runtime que no las evalúa no puede devolver
  //             success; fallos visibles, nunca éxitos silenciosos.
  EXPECTATIONS_MODE: z.enum(["enforce", "reject"]).default("enforce"),
  QUERY_RESULT_V2_MODE: z.enum(["enforce", "reject"]).default("enforce"),
  // Techo de filas para `many` con contrato SQL v2 cuando el plan del proyecto
  // no fija `db_max_rows` (mismo papel que `db-max-rows`/`max_rows` en Supabase).
  QUERY_RESULT_V2_MAX_ROWS: z.coerce.number().int().min(1).max(100000).default(1000),
  // statement_timeout applied with SET LOCAL inside each SQL v2 transaction when
  // the plan does not set `db_statement_timeout_ms` (DYP-421). 0 = off. Only v2:
  // v1 keeps autocommit and whatever the database role/DB already enforces.
  // Dedicated engines receive it from the plan through the config builder.
  QUERY_RESULT_V2_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(600000).default(0),
  // Quién paga la IA que consume una app publicada de un vertical.
  //
  // "charge"  → sale del monedero del creador, como cualquier otro proyecto.
  // "exempt"  → no se cobra: es coste del producto del vertical, cuyo precio ya
  //             va por número de usuarios finales. El consumo se sigue
  //             registrando en organization_usage_ledger y en
  //             monthly_capacity_events; lo único que no ocurre es el débito.
  //
  // Por defecto "charge" a propósito: desplegar esto no debe cambiar el cobro de
  // nadie. La exención se enciende en el despliegue, y se apaga igual de rápido
  // si algo va mal, sin volver a construir.
  MANAGED_AI_VERTICAL_BILLING: z.enum(["charge", "exempt"]).default("charge"),
  // Lista cerrada de verticales cuyo runtime publicado puede usar la exención.
  // Nunca usar "*": una vertical nueva tiene que adoptar explícitamente este
  // contrato de producto. "dytrain" es el alias histórico de "dytrainer" que
  // aún existe en proyectos de producción.
  MANAGED_AI_VERTICAL_EXEMPT_SLUGS: z.string().default("dytrainer,dytrain").transform(cleanEnvValue),
  // Tope duro mensual (USD, coste real) para el runtime de IA de un vertical
  // EXENTO. Red de seguridad de la decisión de FastAPI_DYPAI#104: al no debitar
  // el monedero, sin esto una app desbocada consumiría sin freno ni aviso.
  //
  // Cuenta contra monthly_capacity_events (actual_cost), que es donde el modo
  // "exempt" sigue registrando el coste completo — organization_usage_ledger va
  // a 0 en ese modo, así que el tope de ai_monthly_hard_limit_usd no ve nada.
  //
  // Por defecto 0 (apagado) a propósito: desplegar esto no cambia nada. El tope
  // se enciende por env en el despliegue del pool (p. ej. 10 ≈ 75× la org que
  // más consume, medida ago-2026) y se apaga igual de rápido, sin reconstruir.
  MANAGED_AI_VERTICAL_MONTHLY_CAP_USD: z.coerce.number().default(0),
  CF_ACCOUNT_ID: z.string().optional().transform(cleanEnvValue),
  CF_WFP_API_TOKEN: z.string().optional().transform(cleanEnvValue), // Workers Scripts: Edit
  CF_FN_NAMESPACE: z.string().default("dypai-functions").transform(cleanEnvValue),
  CF_FN_DISPATCHER_URL: z.string().default("").transform(cleanEnvValue), // https://dypai-functions-dispatcher.<sub>.workers.dev
  CF_FN_DISPATCH_SECRET: z.string().optional().transform(cleanEnvValue), // secreto compartido que el engine manda al dispatcher
  CF_FN_BUNDLER_ENABLED: z.string().default("false").transform((v) => cleanEnvValue(v) === "true"), // ON → encola al microservicio dypai-cf-bundler; OFF → bundlea inline (fallback)
  CF_JOB_SECRET_KEY: z.string().optional().transform(cleanEnvValue), // AES-256-GCM (32B base64): cifra los secrets del job que viaja por Redis al bundler
  // Self-host: JavaScript code nodes run in a separate process without this
  // engine's secrets (selfhost/jsrunner). Empty = unchanged behaviour. When set,
  // the in-process node:vm path is never used for javascript_code and the
  // /internal/cf/rpc bridge serves the runner's ctx.db/http/storage/dypai calls.
  JS_RUNNER_URL: z.string().default("").transform(cleanEnvValue),
  JS_RUNNER_SECRET: z.string().optional().transform(cleanEnvValue),
  // URL the runner calls back for helpers (e.g. http://engine:8000/internal/cf/rpc).
  JS_RUNNER_RPC_URL: z.string().default("").transform(cleanEnvValue),
}).superRefine((data, ctx) => {
  if (data.CF_FN_BUNDLER_ENABLED && !data.CF_JOB_SECRET_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "CF_JOB_SECRET_KEY is required when CF_FN_BUNDLER_ENABLED=true",
      path: ["CF_JOB_SECRET_KEY"],
    });
  }
});

// En Bun, process.env está disponible nativamente
export const config = envSchema.parse(process.env);

export const getSettings = () => config;
