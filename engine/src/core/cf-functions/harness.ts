/**
 * Genera el código del Worker de Cloudflare que envuelve el código de usuario.
 *
 * El usuario puede escribir legacy `function main(data, ctx)` o agent-first
 * `function main(ctx)` / `function main({ input, nodes })` — EXACTAMENTE igual
 * que en el nodo vm (core/sandbox.ts). El harness reconstruye el MISMO `ctx`
 * y usa la misma convención, de modo que el código es portable vm↔CF.
 *
 * Origen de cada parte de ctx:
 *  - nodes / user / env  → viajan en el body por-request (no se pueden hornear).
 *  - secrets             → del binding cifrado __DYPAI_SECRETS__ (horneado al desplegar).
 *  - db / http / dypai / storage → REALES: llaman de vuelta al engine (/internal/cf/rpc)
 *    con un token firmado y reejecutan los MISMOS helpers del vm (mismos guardarraíles:
 *    SSRF, límites, WHERE obligatorio, anti-recursión). El token va en el body
 *    (__rpc_token__, minteado al invocar) o, en su defecto, en el binding __DYPAI_RPC_TOKEN__.
 *
 * El código de usuario va PRIMERO (sus `import` deben quedar al tope del módulo);
 * el harness añade el `export default { fetch }` al final.
 */
export function buildWorkerSource(userCode: string): string {
  return `${userCode}

// ─── DYPAI CF harness (auto-generado; replica core/sandbox.ts wrapUserCode) ───
// ctx.{db,http,dypai,storage}: proxies RPC contra /internal/cf/rpc, reusando los MISMOS
// helpers del engine (mismos guardarraíles). Paridad total con el vm.
function __dypai_rpc__(env, body) {
  const url = env.__DYPAI_RPC_URL__;
  const token = (body && body.__rpc_token__) || env.__DYPAI_RPC_TOKEN__;
  const dispatch = env.__DYPAI_DISPATCH_SECRET__;
  const call = async (helper, op, args) => {
    if (!url || !token) {
      throw new Error("ctx." + helper + ": runtime edge no configurado (faltan __DYPAI_RPC_URL__/TOKEN)");
    }
    const headers = { "content-type": "application/json" };
    if (dispatch) headers["x-dypai-dispatch"] = dispatch;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ token, helper, op, args }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) {
      throw new Error("ctx." + helper + "." + op + ": " + (json.error || ("HTTP " + res.status)));
    }
    return json.result;
  };
  return {
    db: {
      query:  (q, params) => call("db", "query",  [q, params]),
      select: (table, opts) => call("db", "select", [table, opts]),
      insert: (table, data) => call("db", "insert", [table, data]),
      update: (table, data, where) => call("db", "update", [table, data, where]),
      delete: (table, where) => call("db", "delete", [table, where]),
    },
    http: {
      get:    (url, options) => call("http", "get",    [url, options]),
      post:   (url, body, options) => call("http", "post",   [url, body, options]),
      put:    (url, body, options) => call("http", "put",    [url, body, options]),
      patch:  (url, body, options) => call("http", "patch",  [url, body, options]),
      delete: (url, options) => call("http", "delete", [url, options]),
    },
    dypai: {
      run: (endpointName, data) => call("dypai", "run", [endpointName, data]),
    },
    storage: {
      read:   (bucket, path) => call("storage", "read",   [bucket, path]),
      list:   (bucket, prefix, limit) => call("storage", "list",   [bucket, prefix, limit]),
      getUrl: (bucket, path, mins) => call("storage", "getUrl", [bucket, path, mins]),
      delete: (bucket, path) => call("storage", "delete", [bucket, path]),
      upload: (bucket, filename, content, contentType) =>
        call("storage", "upload", [bucket, filename, content, contentType]),
    },
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "GET" || request.method === "HEAD") {
      return new Response("ok", { status: 200 });
    }
    let body = {};
    try { body = await request.json(); } catch {}
    // Smoke-gate: si llegamos al fetch handler, el módulo + sus imports npm bootearon OK
    // (un import roto peta al cargar el módulo, antes de aquí). NO ejecutamos main(): así
    // el smoke no falla por funciones válidas que esperan data.X.
    if (body && body.__dypai_smoke__) {
      return new Response(
        JSON.stringify({ __dypai_result__: null, __dypai_logs__: [], smoke: true }),
        { headers: { "content-type": "application/json" } },
      );
    }
    const data = body.data;
    const input = body.input ?? data;
    const automation = body.automation ?? (input && typeof input === "object" ? input.__automation__ : {}) ?? {};
    const nodes = body.nodes ?? {};
    const user = body.user ?? null;
    const envVars = body.env ?? {};
    const now = new Date().toISOString();
    let secrets = {};
    try { secrets = JSON.parse(env.__DYPAI_SECRETS__ || "{}"); } catch {}

    const rpc = __dypai_rpc__(env, body);

    // Captura de console.* (mismo shape que core/sandbox.ts) para devolverla al engine,
    // que la reproduce por debugEventBus igual que el vm.
    const capturedLogs = [];
    const captureLog = (level) => (...args) => {
      if (capturedLogs.length < 50) {
        const safeArgs = args.map((a) => {
          try { return typeof a === "object" && a !== null ? JSON.parse(JSON.stringify(a)) : a; }
          catch { return String(a); }
        });
        capturedLogs.push({ level, args: safeArgs });
      }
    };

    // Descompresión dentro del isolate, igual que en Compute: el contrato de
    // ctx es universal y el runtime un detalle oculto, así que el mismo código
    // de usuario tiene que correr aquí sin cambios. DYP-277.
    const __DYPAI_GUNZIP_MAX_BYTES = 16 * 1024 * 1024;
    const __DYPAI_GUNZIP_CEILING_BYTES = 32 * 1024 * 1024;
    const __dypai_compress__ = Object.freeze({
      async gunzip(input, options) {
        const max = Math.min(
          Math.max(1, Math.floor((options && options.maxBytes) || __DYPAI_GUNZIP_MAX_BYTES)),
          __DYPAI_GUNZIP_CEILING_BYTES,
        );
        const bytes = __dypaiToBytes(input);
        if (!(bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
          throw new Error("ctx.compress.gunzip(): the input is not gzip (it does not start with 1f 8b).");
        }
        const tooBig = () => new Error(
          "ctx.compress.gunzip(): the data expands past the " + Math.round(max / 1024 / 1024)
          + " MB limit. Decompress it outside the workflow, or process the report in parts.",
        );

        // El techo se comprueba por trozo, así que una bomba muere en los primeros
        // megabytes en vez de materializarse entera. Y el camino de texto decodifica
        // SEGÚN LLEGA: acumular los bytes, concatenarlos y decodificar al final
        // multiplica el pico por cuatro — medido, 147 MB para 32 MB de salida en un
        // isolate de 128. En flujo son 82 MB.
        const source = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));

        if (options && options.as === "bytes") {
          const reader = source.getReader();
          const chunks = [];
          let total = 0;
          while (true) {
            const step = await reader.read();
            if (step.done) break;
            total += step.value.length;
            if (total > max) { await reader.cancel(); throw tooBig(); }
            chunks.push(step.value);
          }
          const out = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
          let binary = "";
          for (let i = 0; i < out.length; i += 0x8000) {
            binary += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
          }
          return btoa(binary);
        }

        const reader = source.pipeThrough(new TextDecoderStream()).getReader();
        let text = "";
        let total = 0;
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          total += step.value.length;
          if (total > max) { await reader.cancel(); throw tooBig(); }
          text += step.value;
        }
        return text;
      },
    });

    // Mismo shape y orden que core/sandbox.ts (CTX_KEYS).
    const ctx = Object.freeze({
      input,
      automation,
      nodes,
      user,
      env: envVars,
      secrets,
      db: rpc.db,        // REAL vía puente RPC — mismos helpers (y guardarraíles) que el vm
      http: rpc.http,
      dypai: rpc.dypai,
      storage: rpc.storage,
      compress: __dypai_compress__,
      now,
    });

    try {
      if (typeof main !== "function") {
        throw new Error("Code must define a main(data, ctx) function.");
      }
      const orig = { log: console.log, warn: console.warn, error: console.error };
      console.log = captureLog("log");
      console.warn = captureLog("warn");
      console.error = captureLog("error");
      try {
        function __readFirstParam__(srcRaw) {
          const src = String(srcRaw || "").trim();
          const arrow = src.indexOf("=>");
          const open = src.indexOf("(");
          if (arrow >= 0 && (open < 0 || arrow < open)) {
            const before = src.slice(0, arrow).trim().replace(/^async\\s+/, "").trim();
            if (!before || before.includes(" ") || before.includes("=")) return { name: "", destructured: false };
            return {
              name: before[0] === "{" || before[0] === "[" ? "" : before,
              destructured: before[0] === "{" || before[0] === "[",
            };
          }
          if (open < 0) return { name: "", destructured: false };
          let depth = 0;
          let first = "";
          for (let i = open + 1; i < src.length; i += 1) {
            const ch = src[i];
            if (ch === "(" || ch === "{" || ch === "[") depth += 1;
            else if (ch === ")" || ch === "}" || ch === "]") {
              if (depth === 0 && ch === ")") break;
              depth = Math.max(0, depth - 1);
            }
            if (ch === "," && depth === 0) break;
            first += ch;
          }
          first = first.trim();
          if (!first) return { name: "", destructured: false };
          if (first[0] === "{" || first[0] === "[") return { name: "", destructured: true };
          const eq = first.indexOf("=");
          if (eq >= 0) first = first.slice(0, eq).trim();
          if (/^[A-Za-z_$][\\w$]*$/.test(first)) return { name: first, destructured: false };
          return { name: "", destructured: false };
        }
        const firstParam = __readFirstParam__(main.toString());
        const ctxOnly = main.length <= 1
          && (firstParam.destructured || (firstParam.name !== "" && firstParam.name !== "data"));
        const result = ctxOnly
          ? await main(ctx)
          : main.length <= 1
            ? await main(data)
            : await main(data, ctx);
        // Envelope { __dypai_result__, __dypai_logs__ } → el engine lo desempaqueta.
        return new Response(
          JSON.stringify({ __dypai_result__: result ?? null, __dypai_logs__: capturedLogs }),
          { headers: { "content-type": "application/json" } },
        );
      } finally {
        console.log = orig.log;
        console.warn = orig.warn;
        console.error = orig.error;
      }
    } catch (err) {
      return new Response(
        JSON.stringify({ error: String((err && err.message) || err) }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
  },
};
`;
}
