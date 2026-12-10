/**
 * Empaqueta el código de un nodo (con sus imports npm) en un único módulo ESM listo
 * para un Worker de Cloudflare.
 *
 * NO se puede hacer en memoria: Bun.build necesita un entrypoint en disco. Y el código
 * del usuario es no confiable, así que el `bun install` corre con `--ignore-scripts`
 * (sin hooks pre/post = vector RCE) y con timeout real, en un directorio temporal que
 * se borra siempre. Pensado para ejecutarse FUERA del pool de requests (vía la ruta de
 * deploy), no en el camino caliente.
 */
import { buildWorkerSource } from "./harness";
import { restoreBundlerAsciiEscapes } from "./restoreBundlerAsciiEscapes";

const DEFAULT_INSTALL_TIMEOUT_MS = 60_000;
const MAX_BUNDLE_BYTES = 1_000_000; // ~1MB; límite conservador para user worker de CF

export interface CfBundle {
  code: string;
  sizeBytes: number;
}

export async function bundleCodeForCf(
  userCode: string,
  specifiers: string[],
  opts?: { timeoutMs?: number },
): Promise<CfBundle> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = await mkdtemp(join(tmpdir(), "dypai-cf-"));
  try {
    // 1) package.json declarando las deps (el resolver pinea versiones).
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({
        name: "dypai-fn",
        private: true,
        dependencies: Object.fromEntries(specifiers.map((s) => [s, "latest"])),
      }),
    );

    // 2) bun install fuera del pool, sin lifecycle-scripts, con kill-on-timeout.
    if (specifiers.length > 0) {
      const proc = Bun.spawn(["bun", "install", "--no-save", "--ignore-scripts"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        env: { ...process.env }, // merge: poner solo `env` borraría las heredadas
        timeout: opts?.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      });
      const exit = await proc.exited;
      if (exit !== 0) {
        const err = await new Response(proc.stderr).text();
        throw new Error(`bun install falló (exit ${exit}): ${err.slice(0, 2000)}`);
      }
    }

    // 3) Entry = código de usuario + harness (userCode primero → sus imports al tope).
    const entry = join(dir, "entry.ts");
    await Bun.write(entry, buildWorkerSource(userCode));

    // 4) Bundle a un único ESM, resolviendo node_modules del dir temporal.
    const out = await Bun.build({
      entrypoints: [entry],
      format: "esm",
      target: "browser", // runtime tipo Workers
      packages: "bundle", // inline de node_modules
      minify: { whitespace: true, syntax: true, identifiers: false },
    });
    if (!out.success) {
      throw new Error(`bundle falló: ${out.logs.map((l) => String(l)).join("; ").slice(0, 2000)}`);
    }

    const code = restoreBundlerAsciiEscapes(await out.outputs[0].text(), [userCode]);
    const sizeBytes = Buffer.byteLength(code, "utf8");
    if (sizeBytes > MAX_BUNDLE_BYTES) {
      throw new Error(`bundle demasiado grande: ${sizeBytes} bytes (máx ${MAX_BUNDLE_BYTES})`);
    }
    return { code, sizeBytes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
