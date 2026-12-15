/**
 * Builds a fake "DYPAI cloud" for selfhost/test/import.sh. Runs inside the
 * admin container of the SOURCE box (box A plays the cloud engine, so users,
 * sessions, JWKS and files are made by the real engine code).
 *
 *   build.ts prepare-source <slug>   add a credential, a webhook that needs
 *                                    it, and endpoints the exporter must warn
 *                                    about (managed AI, npm:) to box A's app
 *   build.ts build-cloud <slug>      control-plane rows (keys under the FAKE
 *                                    cloud platform key), files → fake R2,
 *                                    a frontend release → fake R2
 *
 * Synthetic data only. Bun built-ins only (Bun.SQL, Bun.S3Client).
 */
import crypto from "node:crypto";
import { fernetEncrypt, platformSeal, platformValue, s3Client, listKeys } from "../../admin/commands/bundle.ts";

const env = (k: string) => (process.env[k] ?? "").trim();
const pg = (db: string, host = "postgres", pass = env("POSTGRES_PASSWORD")) =>
  new Bun.SQL(`postgresql://postgres:${encodeURIComponent(pass)}@${host}:5432/${db}`, { max: 1 } as any);

async function sourceApp(slug: string) {
  const reg = pg("dypai_registry");
  const [row] = await reg`
    SELECT a.project_id::text, a.db_name, p.name, p.jwt_secret, p.engine_encryption_key, p.api_key, p.engine_service_key
    FROM selfhost_apps a JOIN projects p ON p.id = a.project_id WHERE a.slug = ${slug}`;
  await reg.close();
  const k = [env("PLATFORM_ENCRYPTION_KEY")];
  return {
    ...row,
    keys: {
      jwt_secret: platformValue(row.jwt_secret, k, "jwt_secret"),
      engine_encryption_key: platformValue(row.engine_encryption_key, k, "engine_encryption_key"),
      api_key: platformValue(row.api_key, k, "api_key"),
      engine_service_key: platformValue(row.engine_service_key, k, "engine_service_key"),
    },
  };
}

const ret = (fields: Record<string, unknown>) => ({ node_type: "set_fields", id: "main", is_return: true, parameters: { operation: "compose", fields } });

async function prepareSource(slug: string) {
  const app = await sourceApp(slug);
  const db = pg(app.db_name);
  // The engine stores credentials as Fernet(json.dumps(data)) under the
  // project's engine_encryption_key.
  const data = fernetEncrypt(JSON.stringify({ value: env("WEBHOOK_TOKEN") }), app.keys.engine_encryption_key);
  await db`INSERT INTO system.credentials (name, type, data_encrypted) VALUES ('shared-secret', 'custom', ${data})`;
  const webhookCfg = {
    triggers: {
      http_api: { enabled: false },
      webhook: { enabled: true, auth_mode: "header_token", auth_header_name: "X-Token", credential: "shared-secret" },
    },
  };
  const endpoints = [
    { name: "inbound", method: "POST", cfg: webhookCfg, wf: { schema_version: "2.0", nodes: [ret({ ok: true, via: "webhook" })], edges: [], execution_config: webhookCfg } },
    { name: "ai-helper", method: "POST", cfg: { triggers: { http_api: { enabled: true, auth_mode: "jwt" } } },
      wf: { schema_version: "2.0", nodes: [{ node_type: "agent", id: "main", is_return: true, parameters: { provider: "openrouter", prompt: "hola" } }], edges: [] } },
    { name: "npm-thing", method: "POST", cfg: { triggers: { http_api: { enabled: true, auth_mode: "jwt" } } },
      wf: { schema_version: "2.0", nodes: [{ node_type: "javascript_code", id: "main", is_return: true, parameters: { code: 'import _ from "npm:lodash@4";\nreturn _.chunk([1,2,3],2);' } }], edges: [] } },
  ];
  // A code step as DYPAI cloud stores it: compiled by Compute (the reference
  // in the node AND in metadata), a timeout, a variable equal to its id.
  const ref = { artifactHash: "a".repeat(64), sourceHash: "b".repeat(64), runtime: "deno-v1", capabilities: [], httpAllowedHosts: [], limits: { timeoutMs: 5000 } };
  await db`INSERT INTO system.compute_artifacts (artifact_hash, source_hash, bundle_hash, runtime, bundle_format, compiler_version,
             object_key, source_bytes, bundle_bytes, manifest, status, ready_at, last_verified_at)
           VALUES (${ref.artifactHash}, ${ref.sourceHash}, ${"c".repeat(64)}, 'deno-v1', 'source-v1', 'test', 'artifacts/x', 10, 10,
                   ${db.json({ ...ref, nodeId: "main", endpointId: "code-step" } as any)}, 'ready', now(), now())`;
  endpoints.push({ name: "code-step", method: "POST", cfg: { triggers: { http_api: { enabled: true, auth_mode: "public" } } },
    wf: { schema_version: "2.0", timeout_seconds: 45, metadata: { compute_artifacts: { main: ref }, source: "studio" },
      nodes: [{ node_type: "javascript_code", id: "main", variable: "main", is_return: true, parameters: { code: "return { n: 41 + 1 };", compute_artifact: ref } }],
      edges: [], execution_config: { triggers: { http_api: { enabled: true, auth_mode: "public" } } } } } as any);
  // A Telegram bot: its trigger points Telegram at the server that activates it.
  endpoints.push({ name: "bot-in", method: "POST", cfg: { triggers: { http_api: { enabled: false } } },
    wf: { schema_version: "2.0", nodes: [{ node_type: "telegram_trigger", id: "start", parameters: { operation: "on_message" } }, ret({ ok: true })],
      edges: [{ source: "start", target: "main" }] } } as any);
  // Endpoints that write auth.* tables (refused here: the import must say so).
  endpoints.push({ name: "make-admin", method: "POST", cfg: { triggers: { http_api: { enabled: true, auth_mode: "jwt" } } },
    wf: { schema_version: "2.0", nodes: [{ node_type: "dypai_database", id: "main", is_return: true,
      parameters: { operation: "custom_query", query: 'UPDATE auth."user" SET role = \'admin\' WHERE id = ${current_user.id}' } }], edges: [] } } as any);
  for (const ep of endpoints) {
    // jsonb as a SQL literal: a string parameter would be stored as a JSON string.
    const lit = (v: unknown) => `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
    const [row] = await db.unsafe(
      `INSERT INTO system.endpoints (name, description, method, workflow_code, execution_config, is_active)
       VALUES ('${ep.name}', 'fake cloud fixture', '${ep.method}', ${lit(ep.wf)}, ${lit(ep.cfg)}, true) RETURNING id::text`);
    if (ep.name === "inbound") {
      await db`INSERT INTO system.webhooks (name, provider, endpoint_id, is_active) VALUES ('inbound', 'custom', ${row.id}::uuid, true)`;
    }
  }
  await db.close();
  console.log(`PROJECT_ID=${app.project_id}`);
}

async function buildCloud(slug: string) {
  const app = await sourceApp(slug);
  const pid: string = app.project_id;
  const fcKey = env("FC_PLATFORM_KEY");
  const cp = pg("controlplane", "fc-pg", env("FC_PG_PASS"));
  const [dp] = await cp`INSERT INTO deploy_providers (name, kind) VALUES ('r2-worker-1', 'r2_worker') RETURNING id::text`;
  const evId = crypto.randomUUID();
  await cp`INSERT INTO engine_versions (id, version_tag, major_version, image_tag) VALUES (${evId}, 'v2.31.0', 2, 'abc1234')`;
  // jwt_secret stored like Core does (Fernet of json.dumps); api_key left as a
  // legacy PLAIN value to exercise both paths of the exporter.
  await cp`
    INSERT INTO projects (id, name, organization_id, api_key, engine_service_key, engine_url, subscription_plan,
                          engine_encryption_key, jwt_secret, frontend_slug, engine_version_id, deploy_provider_id)
    VALUES (${pid}, 'Tienda de prueba', ${crypto.randomUUID()}, ${app.keys.api_key}, ${platformSeal(app.keys.engine_service_key, fcKey)},
            ${`https://${pid}.engine.dypai.example`}, 'starter', ${platformSeal(app.keys.engine_encryption_key, fcKey)},
            ${platformSeal(app.keys.jwt_secret, fcKey)}, ${slug}, ${evId}, ${dp.id})`;
  const dbName = `project_${pid.replace(/-/g, "_")}`;
  await cp`
    INSERT INTO database_credentials (provider, project_id, database_name, connection_uri_encrypted, project_id_internal)
    VALUES ('internal', ${pid}, ${dbName}, ${platformSeal(`postgresql://postgres@dypai-postgres-free-rw:5432/${dbName}`, fcKey)}, ${pid})`;
  await cp`INSERT INTO project_domains (project_id, domain, status) VALUES (${pid}, 'tienda-prueba.example', 'active'), (${pid}, 'old.example', 'failed')`;

  // Files: copy box A's objects for this project into the fake R2 buckets.
  const boxS3 = { endpoint: env("S3_ENDPOINT"), region: env("S3_REGION"), accessKeyId: env("S3_ACCESS_KEY_ID"), secretAccessKey: env("S3_SECRET_ACCESS_KEY") };
  const fcS3 = { endpoint: "http://fc-r2:3900", region: "garage", accessKeyId: env("FC_S3_KEY"), secretAccessKey: env("FC_S3_SECRET") };
  let copied = 0;
  for (const [from, to] of [[env("S3_BUCKET_PRIVATE"), "fc-r2-private"], [env("S3_BUCKET_PUBLIC"), "fc-r2-public"]]) {
    const src = s3Client(boxS3, from), dst = s3Client(fcS3, to);
    for await (const o of listKeys(src, `${pid}/`)) {
      const f = src.file(o.key);
      await dst.write(o.key, await f.arrayBuffer(), { type: (await f.stat()).type });
      copied++;
      // A key that is both a file and a "folder", as R2 allows and a disk does
      // not (a real app had downloads/fr/certificado.pdf and .../certificado.pdf/1-….pdf).
      if (o.key.endsWith("/docs/factura.txt")) {
        const dir = o.key.slice(0, -"factura.txt".length);
        await dst.write(`${dir}cert.pdf`, "CERT-FILE", { type: "application/pdf" });
        await dst.write(`${dir}cert.pdf/1.pdf`, "CERT-INNER", { type: "application/pdf" });
        copied += 2;
      }
    }
  }
  // A public photo of the app (test/import.sh keeps its whole address in the data).
  await s3Client(fcS3, "fc-r2-public").write(`${pid}/gallery/foto 1.txt`, "FOTO-PROPIA", { type: "text/plain" });
  // The cloud project DB points at the cloud's physical buckets.
  const pdb = pg(dbName, "fc-pg", env("FC_PG_PASS"));
  await pdb`UPDATE storage.buckets SET provider_bucket = CASE WHEN public THEN 'fc-r2-public' ELSE 'fc-r2-private' END`;
  await pdb.close();

  // Frontend: a live immutable release + a stale legacy tree (must be ignored).
  const fe = s3Client(fcS3, "dypai-frontends");
  const key = "c" + crypto.randomBytes(20).toString("hex").slice(0, 39);
  const prefix = `${slug}/releases/${key}`;
  await fe.write(`${prefix}/index.html`, `<!doctype html><html><head><script src="/assets/app.js"></script></head><body><h1>${env("FRONTEND_MARKER")}</h1></body></html>`, { type: "text/html" });
  // A cloud build has the cloud API address compiled in (the SDK's baseUrl).
  await fe.write(`${prefix}/assets/app.js`,
    `console.log("release ${key}");const api="https://${pid}.dypai.dev",eng="https://${pid}.engine.dypai.example";`
    + `const FILES="https://static.dypai.es/${pid}/gallery",SHARED="https://static.dypai.es/templates/pack/assets",img=SHARED+"/"+"icons/pesa.png",share="https://${slug}.dypai.app/hola";`,
    { type: "text/javascript" });
  await fe.write(`${slug}/index.html`, "<h1>OLD LEGACY TREE</h1>", { type: "text/html" });
  const [rel] = await cp`
    INSERT INTO frontend_releases (project_id, subdomain, release_key, prefix, status, files_count, size_bytes)
    VALUES (${pid}, ${slug}, ${key}, ${prefix}, 'live', 2, 200) RETURNING id::text`;
  await cp`
    INSERT INTO frontend_deployments (project_id, subdomain, status, live_release_id, release_gen)
    VALUES (${pid}, ${slug}, 'active', ${rel.id}::uuid, 1)`;
  await cp.close();
  console.log(`fake cloud: project ${pid}, ${copied} object(s) copied, release ${key}`);
}

/** Prints `<key suffix>=<bytes>` for the file/folder clash objects in this box's storage. */
async function clashObjects() {
  const boxS3 = { endpoint: env("S3_ENDPOINT"), region: env("S3_REGION"), accessKeyId: env("S3_ACCESS_KEY_ID"), secretAccessKey: env("S3_SECRET_ACCESS_KEY") };
  for (const b of [env("S3_BUCKET_PRIVATE"), env("S3_BUCKET_PUBLIC")]) {
    const c = s3Client(boxS3, b);
    for await (const o of listKeys(c, "")) {
      const m = o.key.match(/\/docs\/(cert\.pdf(?:\/1\.pdf)?)$/);
      if (m) console.log(`${m[1]}=${await c.file(o.key).text()}`);
    }
  }
}

const [cmd, slug] = process.argv.slice(2);
if (cmd === "prepare-source") await prepareSource(slug);
else if (cmd === "build-cloud") await buildCloud(slug);
else if (cmd === "clash-objects") await clashObjects();
else { console.error("usage: build.ts prepare-source|build-cloud <slug> | clash-objects"); process.exit(2); }
