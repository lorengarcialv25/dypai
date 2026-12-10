import { auditComputeCapabilities } from "../../../core/compute-runtime/capability-audit";

/**
 * Detecta si un nodo `javascript_code` necesita el runtime de Cloudflare (edge)
 * en vez del `vm` in-process.
 *
 * Regla: el `vm` NO puede ejecutar módulos — cualquier `import ... from "pkg"`,
 * `export`, `import("pkg")` o `require("pkg")` es un SyntaxError ahí (core/sandbox.ts).
 * Por eso, en cuanto el código usa sintaxis de módulo o un paquete bare, debe ir a CF.
 *
 * En pool mode la decisión efectiva siempre es CF por aislamiento; este detector
 * conserva su función para bundle npm y para engines dedicados compatibles con VM.
 */
export type CfHelper = "db" | "dypai" | "storage" | "http";

export interface CfDetection {
  /** ¿debe ejecutarse en el runtime de CF? */
  needsCf: boolean;
  /** motivos legibles (para logs / mensajes al usuario) */
  reasons: string[];
  /** paquetes npm bare a instalar para el bundle (sin subpaths, sin `node:`) */
  specifiers: string[];
  /** helpers de ctx que el código referencia (informativo: el puente debe soportarlos) */
  usesHelpers: CfHelper[];
}

function isBare(spec: string): boolean {
  // bare = ni relativo (./ ../) ni absoluto (/). Incluye "node:..." builtins.
  return !!spec && !spec.startsWith(".") && !spec.startsWith("/");
}

/** "@scope/pkg/sub" → "@scope/pkg" · "pkg/sub" → "pkg" · "node:fs" → "" (builtin, no se instala) */
function packageName(spec: string): string {
  if (spec.startsWith("node:")) return "";
  const parts = spec.split("/");
  if (spec.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "";
  return parts[0] || "";
}

const RE_IMPORT_FROM = /\bimport\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g;
const RE_BARE_IMPORT = /\bimport\s*["']([^"']+)["']/g;
const RE_DYN_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const RE_REQUIRE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const RE_EXPORT = /\bexport\s+(?:default|const|let|var|function|class|async|\{|\*)/;

export function detectNeedsCf(code: string, opts?: { force?: "vm" | "cf" }): CfDetection {
  const src = typeof code === "string" ? code : "";
  const usesHelpers = detectHelpers(src);

  if (opts?.force === "vm") {
    return { needsCf: false, reasons: ["forced:vm"], specifiers: [], usesHelpers };
  }

  const specSet = new Set<string>();
  let hasModuleImport = false;
  for (const re of [RE_IMPORT_FROM, RE_BARE_IMPORT, RE_DYN_IMPORT, RE_REQUIRE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const spec = m[1];
      if (!isBare(spec)) continue; // relativo → no es npm (no hay ficheros de usuario)
      hasModuleImport = true;
      const pkg = packageName(spec);
      if (pkg) specSet.add(pkg); // node: builtins cuentan como import pero no se instalan
    }
  }

  RE_EXPORT.lastIndex = 0;
  const hasExport = RE_EXPORT.test(src);

  const reasons: string[] = [];
  if (specSet.size > 0) reasons.push(`npm: ${[...specSet].join(", ")}`);
  if (hasModuleImport && specSet.size === 0) reasons.push("node: builtin import");
  if (hasExport) reasons.push("ESM export syntax");

  const needsCf = opts?.force === "cf" || hasModuleImport || hasExport;
  if (opts?.force === "cf" && reasons.length === 0) reasons.push("forced:cf");

  return { needsCf, reasons, specifiers: [...specSet], usesHelpers };
}

/**
 * Nombres de secrets referenciados por el código (`secrets.X`, `ctx.secrets.X`,
 * `secrets["X"]`). Se usa para hornear SOLO esos secrets en el worker (scoped),
 * no todo el set del proyecto (menos blast-radius, menos redeploys por rotación).
 */
export function extractReferencedSecrets(code: string): string[] {
  let audit;
  try {
    audit = auditComputeCapabilities(code, []);
  } catch (error) {
    // This helper historically accepted snippets as well as complete main()
    // bodies. Preserve that compatibility for validation/tests without making
    // the Compute compiler itself accept top-level returns.
    if (!/return.*outside of function/i.test(String((error as Error).message))) throw error;
    audit = auditComputeCapabilities(`async function __dypaiSecretScan__() {\n${code}\n}`, []);
  }
  if (audit.dynamicSecretAccess) {
    throw new Error(
      "Dynamic secret access is not supported; reference explicit keys such as ctx.secrets.API_TOKEN.",
    );
  }
  return audit.referencedSecrets;
}

function detectHelpers(code: string): CfHelper[] {
  const out: CfHelper[] = [];
  // Segundo parámetro destructurado: main(data, { db, dypai, storage, http })
  const sig = /\bmain\s*\(\s*[^,)]*,\s*\{([^}]*)\}/.exec(code);
  const destructured = sig ? sig[1] : "";
  for (const h of ["db", "dypai", "storage", "http"] as const) {
    const viaCtx = new RegExp(`\\bctx\\s*\\.\\s*${h}\\b`).test(code);
    const viaDestructure = destructured.length > 0 && new RegExp(`\\b${h}\\b`).test(destructured);
    if (viaCtx || viaDestructure) out.push(h);
  }
  return out;
}
