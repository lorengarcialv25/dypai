/**
 * Compile-time shared modules for Flows under dypai/flows/_shared/.
 *
 * Flow entrypoints may import relative helpers from that root only. The compiler
 * statically resolves the dependency graph (Bun.Transpiler + acorn), hashes the
 * captured closure for cache/diff identity, and Bun.build-bundles that exact
 * captured content inside the killable compiler child before import().
 */
import { parse } from "acorn";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, posix } from "node:path";
import { tmpdir } from "node:os";
import { walkAst } from "./astWalk";
import type { FlowCompileDiagnostic } from "./flowCompileCore";
import { restoreBundlerAsciiEscapes } from "./restoreBundlerAsciiEscapes";
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_SHARED_GRAPH_BYTES } from "./snapshot";

export const SHARED_MODULE_ROOT = "dypai/flows/_shared/";
export const FLOW_PACKAGE_SPECIFIER = "@dypai-ai/flow";

export const MAX_SHARED_DEPS = 64;
export const MAX_SHARED_FILE_BYTES = DEFAULT_MAX_FILE_BYTES;
export const MAX_CLOSURE_BYTES = DEFAULT_MAX_SHARED_GRAPH_BYTES;
export const MAX_BUNDLE_BYTES = DEFAULT_MAX_SHARED_GRAPH_BYTES;

const RELATIVE_SPEC = /^\.\.?(?:\/|$)/;

const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

export type SpecifierHit = {
  specifier: string;
  kind: "static" | "dynamic" | "require";
  isTypeOnly: boolean;
  sideEffectOnly?: boolean;
};

export type ExtractImportResult = {
  ok: boolean;
  hits: SpecifierHit[];
  diagnostics: FlowCompileDiagnostic[];
};

/**
 * Fail-closed import analysis: strip TypeScript via Bun.Transpiler, then walk
 * the resulting JS AST with acorn. Type-only imports disappear in transform;
 * any ImportExpression / require() is rejected by callers.
 */
export function extractImportSpecifiers(source: string, file = "<flow>"): ExtractImportResult {
  let js: string;
  try {
    js = tsTranspiler.transformSync(source);
  } catch (error) {
    return {
      ok: false,
      hits: [],
      diagnostics: [diag(
        "flow_shared_import_parse_failed",
        `Failed to transpile Flow TypeScript: ${error instanceof Error ? error.message : String(error)}`,
        file,
        "Fix TypeScript syntax errors in the Flow or shared module.",
        locFromCompileError(error),
      )],
    };
  }

  let ast: unknown;
  try {
    ast = parse(js, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowAwaitOutsideFunction: true,
      locations: true,
    });
  } catch (error) {
    const acornLoc = (error as { loc?: { line?: number; column?: number } } | null)?.loc;
    return {
      ok: false,
      hits: [],
      diagnostics: [diag(
        "flow_shared_import_parse_failed",
        `Failed to parse Flow module: ${error instanceof Error ? error.message : String(error)}`,
        file,
        "Fix syntax errors in the Flow or shared module.",
        acornLoc
          ? {
              line: acornLoc.line,
              // acorn columns are 0-based; match Bun/editor 1-based columns.
              column: typeof acornLoc.column === "number" ? acornLoc.column + 1 : undefined,
            }
          : locFromCompileError(error),
      )],
    };
  }

  const hits: SpecifierHit[] = [];
  walkAst(ast, (node) => {
    const callee = node.type === "CallExpression" ? node.callee : null;
    const memberProperty = callee?.type === "MemberExpression"
      ? callee.computed
        ? callee.property?.value
        : callee.property?.name
      : null;
    if (
      node.type === "CallExpression"
      && (
        (callee?.type === "Identifier" && callee.name === "require")
        || (
          callee?.type === "MemberExpression"
          && callee.object?.type === "Identifier"
          && (
            (callee.object.name === "require" && memberProperty === "resolve")
            || (callee.object.name === "module" && memberProperty === "require")
          )
        )
      )
    ) {
      hits.push({ specifier: "", kind: "require", isTypeOnly: false });
      return;
    }

    if (node.type === "ImportExpression") {
      const sourceNode = node.source;
      const specifier = sourceNode?.type === "Literal" && typeof sourceNode.value === "string"
        ? sourceNode.value
        : "";
      hits.push({ specifier, kind: "dynamic", isTypeOnly: false });
      return;
    }

    if (
      node.type === "ImportDeclaration"
      || node.type === "ExportNamedDeclaration"
      || node.type === "ExportAllDeclaration"
    ) {
      const sourceNode = node.source;
      if (!sourceNode || typeof sourceNode.value !== "string") return;
      hits.push({
        specifier: sourceNode.value,
        kind: "static",
        // Type-only imports are stripped by the TS transform before acorn sees them.
        isTypeOnly: false,
        sideEffectOnly: node.type === "ImportDeclaration"
          && (!Array.isArray(node.specifiers) || node.specifiers.length === 0),
      });
    }
  });

  return { ok: true, hits, diagnostics: [] };
}

export function hasRelativeFlowImports(source: string): boolean {
  const extracted = extractImportSpecifiers(source);
  if (!extracted.ok) return false;
  return extracted.hits.some(
    (hit) => hit.kind === "static" && !hit.isTypeOnly && RELATIVE_SPEC.test(hit.specifier),
  );
}

function diag(
  rule: string,
  message: string,
  file?: string,
  fixHint?: string,
  loc?: { line?: number; column?: number },
): FlowCompileDiagnostic {
  return {
    severity: "error",
    rule,
    message,
    file,
    fixHint,
    ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
    ...(typeof loc?.column === "number" ? { column: loc.column } : {}),
  };
}

/** Extract line/column from Bun BuildMessage / parser errors when present. */
export function locFromCompileError(error: unknown): { line?: number; column?: number } {
  const position = (error as { position?: { line?: number; column?: number } } | null)?.position;
  if (!position || typeof position !== "object") return {};
  return {
    ...(typeof position.line === "number" ? { line: position.line } : {}),
    ...(typeof position.column === "number" ? { column: position.column } : {}),
  };
}

function normalizePosix(path: string): string {
  return path.replace(/\\/g, "/");
}

export function resolveRelativeModulePath(fromRelPath: string, specifier: string): string {
  const fromDir = posix.dirname(normalizePosix(fromRelPath));
  return posix.normalize(posix.join(fromDir, specifier));
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function assertSafeSharedRealpath(
  projectRoot: string,
  absolutePath: string,
  relPath: string,
): Promise<FlowCompileDiagnostic | null> {
  try {
    const sharedRootAbs = join(projectRoot, "dypai", "flows", "_shared");
    const [realFile, realSharedRoot] = await Promise.all([
      realpath(absolutePath),
      realpath(sharedRootAbs),
    ]);
    const filePosix = normalizePosix(realFile);
    const rootPosix = normalizePosix(realSharedRoot);
    if (filePosix !== rootPosix && !filePosix.startsWith(`${rootPosix}/`)) {
      return diag(
        "flow_shared_import_unsafe_path",
        `Shared module '${relPath}' resolves outside ${SHARED_MODULE_ROOT} (symlink or escape).`,
        relPath,
        `Keep helpers as real files under ${SHARED_MODULE_ROOT}; symlinks outside that root are rejected.`,
      );
    }
    return null;
  } catch (error) {
    return diag(
      "flow_shared_import_unsafe_path",
      `Failed to resolve real path for '${relPath}': ${error instanceof Error ? error.message : String(error)}`,
      relPath,
    );
  }
}

async function resolveSharedModuleFile(
  projectRoot: string,
  candidateRel: string,
): Promise<{ relPath: string; absolutePath: string } | FlowCompileDiagnostic | null> {
  const normalized = normalizePosix(candidateRel).replace(/^\.\//, "");
  const candidates = normalized.endsWith(".ts")
    ? [normalized]
    : [
      `${normalized}.ts`,
      `${normalized}/index.ts`,
    ];

  for (const relPath of candidates) {
    if (!relPath.startsWith(SHARED_MODULE_ROOT)) continue;
    if (/\.flow\.ts$/i.test(relPath) || /\.automation\.ts$/i.test(relPath)) continue;
    const absolutePath = join(projectRoot, ...relPath.split("/"));
    if (!(await fileExists(absolutePath))) continue;
    const unsafe = await assertSafeSharedRealpath(projectRoot, absolutePath, relPath);
    if (unsafe) return unsafe;
    return { relPath, absolutePath };
  }
  return null;
}

function isAllowedBareSpecifier(spec: string): boolean {
  return spec === FLOW_PACKAGE_SPECIFIER;
}

export type FlowDependency = {
  relPath: string;
  content: string;
};

export type FlowImportGraph = {
  ok: boolean;
  needsBundle: boolean;
  dependencies: FlowDependency[];
  diagnostics: FlowCompileDiagnostic[];
  /** Deterministic identity for cache + source_hash (entry + transitive deps). */
  closureIdentity: string;
  closureHash: string;
  /** Captured entry source used for immutable bundling (same bytes as hashed). */
  entrySource: string;
  entryRelPath: string;
  closureBytes: number;
};

export function buildClosureIdentity(
  entryRelPath: string,
  entrySource: string,
  dependencies: FlowDependency[],
): string {
  const parts = [`#entry ${normalizePosix(entryRelPath)}\n${entrySource.replace(/\r\n?/g, "\n")}`];
  for (const dep of [...dependencies].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    parts.push(`#dep ${normalizePosix(dep.relPath)}\n${dep.content.replace(/\r\n?/g, "\n")}`);
  }
  return parts.join("\n");
}

export function hashFlowClosure(closureIdentity: string): string {
  return createHash("sha256").update(closureIdentity).digest("hex").slice(0, 16);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function validateHits(
  hits: SpecifierHit[],
  file: string,
): FlowCompileDiagnostic[] {
  const diagnostics: FlowCompileDiagnostic[] = [];
  if (hits.some((hit) => hit.kind === "dynamic")) {
    diagnostics.push(diag(
      "flow_shared_import_forbidden",
      "Dynamic import() is not allowed in Flow files.",
      file,
      `Use a static import from ${SHARED_MODULE_ROOT} instead.`,
    ));
  }
  if (hits.some((hit) => hit.kind === "require")) {
    diagnostics.push(diag(
      "flow_shared_import_forbidden",
      "require(), require.resolve() and module.require() are not allowed in Flow files.",
      file,
      `Use a static import from ${SHARED_MODULE_ROOT} instead.`,
    ));
  }
  for (const hit of hits) {
    if (hit.kind !== "static" || hit.isTypeOnly) continue;
    const spec = hit.specifier;
    if (isAllowedBareSpecifier(spec)) {
      if (hit.sideEffectOnly) {
        diagnostics.push(diag(
          "flow_shared_import_forbidden",
          `Side-effect-only import '${FLOW_PACKAGE_SPECIFIER}' is not supported.`,
          file,
          `Import the helpers you use, for example: import { flow, db, ref, s } from "${FLOW_PACKAGE_SPECIFIER}".`,
        ));
      }
      continue;
    }
    if (RELATIVE_SPEC.test(spec)) continue;
    diagnostics.push(diag(
      "flow_shared_import_forbidden",
      `External module '${spec}' is not allowed in Flow files.`,
      file,
      `Only '${FLOW_PACKAGE_SPECIFIER}' and relative imports under ${SHARED_MODULE_ROOT} are allowed.`,
    ));
  }
  return diagnostics;
}

export async function resolveFlowImportGraph(options: {
  entryRelPath: string;
  entrySource: string;
  projectRoot: string | null;
}): Promise<FlowImportGraph> {
  const entryRelPath = normalizePosix(options.entryRelPath);
  const entrySource = options.entrySource;
  const empty = (diagnostics: FlowCompileDiagnostic[], needsBundle = false): FlowImportGraph => ({
    ok: false,
    needsBundle,
    dependencies: [],
    diagnostics,
    closureIdentity: "",
    closureHash: "",
    entrySource,
    entryRelPath,
    closureBytes: 0,
  });

  const entryExtracted = extractImportSpecifiers(entrySource, entryRelPath);
  if (!entryExtracted.ok) return empty(entryExtracted.diagnostics);

  const entryPolicy = validateHits(entryExtracted.hits, entryRelPath);
  if (entryPolicy.length) return empty(entryPolicy);

  const needsBundle = entryExtracted.hits.some(
    (hit) => hit.kind === "static" && RELATIVE_SPEC.test(hit.specifier),
  );
  if (!needsBundle) {
    // Preserve legacy identity for autocontained flows so existing source_hash
    // values and cache keys stay stable across the shared-module rollout.
    const closureIdentity = entrySource;
    return {
      ok: true,
      needsBundle: false,
      dependencies: [],
      diagnostics: [],
      closureIdentity,
      closureHash: hashFlowClosure(closureIdentity),
      entrySource,
      entryRelPath,
      closureBytes: byteLength(entrySource),
    };
  }

  if (!options.projectRoot) {
    return empty([diag(
      "flow_shared_import_failed",
      "Relative Flow imports require a materialized project root for resolution.",
      entryRelPath,
    )], true);
  }

  const entryBytes = byteLength(entrySource);
  if (entryBytes > MAX_SHARED_FILE_BYTES) {
    return empty([diag(
      "flow_shared_closure_too_large",
      `Flow entry exceeds ${MAX_SHARED_FILE_BYTES} bytes (${entryBytes}).`,
      entryRelPath,
    )], true);
  }

  const dependencies = new Map<string, FlowDependency>();
  const stack: string[] = [];
  const stackSet = new Set<string>();
  const done = new Set<string>();
  const diagnostics: FlowCompileDiagnostic[] = [];
  let closureBytes = entryBytes;

  const visit = async (fromRel: string, source: string): Promise<void> => {
    if (stackSet.has(fromRel)) {
      const idx = stack.indexOf(fromRel);
      const chain = [...stack.slice(Math.max(0, idx)), fromRel].join(" -> ");
      diagnostics.push(diag(
        "flow_shared_import_cycle",
        `Circular import: ${chain}.`,
        fromRel,
        "Break the cycle between shared helpers.",
      ));
      return;
    }
    if (done.has(fromRel)) return;

    stack.push(fromRel);
    stackSet.add(fromRel);

    const extracted = fromRel === entryRelPath
      ? entryExtracted
      : extractImportSpecifiers(source, fromRel);
    if (!extracted.ok) {
      diagnostics.push(...extracted.diagnostics);
      stack.pop();
      stackSet.delete(fromRel);
      done.add(fromRel);
      return;
    }

    const policy = fromRel === entryRelPath ? [] : validateHits(extracted.hits, fromRel);
    if (policy.length) {
      diagnostics.push(...policy);
      stack.pop();
      stackSet.delete(fromRel);
      done.add(fromRel);
      return;
    }

    for (const hit of extracted.hits) {
      if (hit.kind !== "static" || hit.isTypeOnly) continue;
      const spec = hit.specifier;
      if (isAllowedBareSpecifier(spec)) continue;
      if (!RELATIVE_SPEC.test(spec)) continue;

      const unresolved = resolveRelativeModulePath(fromRel, spec);
      if (/\.flow\.ts$/i.test(unresolved) || /\.automation\.ts$/i.test(unresolved)) {
        diagnostics.push(diag(
          "flow_shared_import_forbidden",
          `Importing another Flow file ('${unresolved}') is not allowed.`,
          fromRel,
          `Move shared logic to ${SHARED_MODULE_ROOT} instead of importing *.flow.ts.`,
        ));
        continue;
      }

      if (!normalizePosix(unresolved).startsWith(SHARED_MODULE_ROOT)) {
        diagnostics.push(diag(
          "flow_shared_import_outside_allowlist",
          `Relative import '${spec}' resolves outside ${SHARED_MODULE_ROOT} (got '${unresolved}').`,
          fromRel,
          `Place helpers in ${SHARED_MODULE_ROOT} and import them with a relative path.`,
        ));
        continue;
      }

      const resolved = await resolveSharedModuleFile(options.projectRoot!, unresolved);
      if (resolved && "rule" in resolved) {
        diagnostics.push(resolved);
        continue;
      }
      if (!resolved) {
        diagnostics.push(diag(
          "flow_shared_import_missing",
          `Shared module '${spec}' (resolved '${unresolved}') was not found under ${SHARED_MODULE_ROOT}.`,
          fromRel,
          `Place helpers in ${SHARED_MODULE_ROOT} and import them with a relative path.`,
        ));
        continue;
      }

      if (dependencies.has(resolved.relPath)) {
        await visit(resolved.relPath, dependencies.get(resolved.relPath)!.content);
        continue;
      }

      if (dependencies.size >= MAX_SHARED_DEPS) {
        diagnostics.push(diag(
          "flow_shared_import_too_many",
          `Flow imports more than ${MAX_SHARED_DEPS} shared modules.`,
          entryRelPath,
        ));
        continue;
      }

      const content = await readFile(resolved.absolutePath, "utf8");
      const depBytes = byteLength(content);
      if (depBytes > MAX_SHARED_FILE_BYTES) {
        diagnostics.push(diag(
          "flow_shared_closure_too_large",
          `Shared module '${resolved.relPath}' exceeds ${MAX_SHARED_FILE_BYTES} bytes (${depBytes}).`,
          resolved.relPath,
        ));
        continue;
      }
      if (closureBytes + depBytes > MAX_CLOSURE_BYTES) {
        diagnostics.push(diag(
          "flow_shared_closure_too_large",
          `Flow closure exceeds ${MAX_CLOSURE_BYTES} bytes.`,
          entryRelPath,
        ));
        continue;
      }

      closureBytes += depBytes;
      dependencies.set(resolved.relPath, { relPath: resolved.relPath, content });
      await visit(resolved.relPath, content);
    }

    stack.pop();
    stackSet.delete(fromRel);
    done.add(fromRel);
  };

  await visit(entryRelPath, entrySource);

  if (diagnostics.length) {
    return empty(diagnostics, true);
  }

  const deps = [...dependencies.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const closureIdentity = buildClosureIdentity(entryRelPath, entrySource, deps);
  return {
    ok: true,
    needsBundle: true,
    dependencies: deps,
    diagnostics: [],
    closureIdentity,
    closureHash: hashFlowClosure(closureIdentity),
    entrySource,
    entryRelPath,
    closureBytes,
  };
}

export type BundleFlowResult = {
  ok: boolean;
  bundledSource?: string;
  diagnostics: FlowCompileDiagnostic[];
};

export function validateBundledSourceSize(
  bundledBytes: number,
  diagFile: string,
): FlowCompileDiagnostic | null {
  if (bundledBytes <= MAX_BUNDLE_BYTES) return null;
  return diag(
    "flow_shared_bundle_too_large",
    `Bundled Flow exceeds ${MAX_BUNDLE_BYTES} bytes (${bundledBytes}).`,
    diagFile,
  );
}

class CapturedClosureError extends Error {
  constructor(
    readonly rule: "flow_shared_import_unsafe_path" | "flow_shared_closure_too_large",
    message: string,
  ) {
    super(message);
    this.name = "CapturedClosureError";
  }
}

function validateCapturedRelPath(rawPath: string, kind: "entry" | "dependency"): string {
  const normalized = normalizePosix(rawPath);
  const segments = normalized.split("/");
  if (
    !normalized
    || normalized.startsWith("/")
    || normalized.includes("\0")
    || segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new CapturedClosureError(
      "flow_shared_import_unsafe_path",
      `Captured ${kind} path '${rawPath}' is not a safe relative path.`,
    );
  }

  const isEntry = (
    normalized.startsWith("dypai/flows/")
    && !normalized.startsWith(SHARED_MODULE_ROOT)
    && /\.flow\.ts$/i.test(normalized)
  ) || (
    normalized.startsWith("dypai/automations/")
    && /\.automation\.ts$/i.test(normalized)
  );
  const isDependency = normalized.startsWith(SHARED_MODULE_ROOT)
    && /\.ts$/i.test(normalized)
    && !/\.flow\.ts$/i.test(normalized)
    && !/\.automation\.ts$/i.test(normalized);

  if ((kind === "entry" && !isEntry) || (kind === "dependency" && !isDependency)) {
    throw new CapturedClosureError(
      "flow_shared_import_unsafe_path",
      `Captured ${kind} path '${rawPath}' is outside the allowed Flow closure layout.`,
    );
  }
  return normalized;
}

function validateMaterializeRoot(rawRoot: string): string {
  const normalizedRoot = normalizePosix(rawRoot).replace(/\/+$/, "");
  const normalizedTmp = normalizePosix(tmpdir()).replace(/\/+$/, "");
  if (
    !normalizedRoot.startsWith(`${normalizedTmp}/dypai-flow-task-`)
    || !normalizedRoot.endsWith("/closure")
  ) {
    throw new CapturedClosureError(
      "flow_shared_import_unsafe_path",
      "Compiler process materialization root is not a parent-owned DYPAI task directory.",
    );
  }
  return rawRoot;
}

/**
 * Materialize the *captured* closure (not live disk) into a temp tree and
 * Bun.build it. This eliminates TOCTOU between graph hashing and bundling.
 */
export async function materializeCapturedClosure(options: {
  entryRelPath: string;
  entrySource: string;
  dependencies: FlowDependency[];
  materializeRoot?: string;
}): Promise<{ projectRoot: string; entryAbsolutePath: string; cleanup: () => Promise<void> }> {
  if (options.dependencies.length > MAX_SHARED_DEPS) {
    throw new CapturedClosureError(
      "flow_shared_closure_too_large",
      `Captured closure contains more than ${MAX_SHARED_DEPS} shared modules.`,
    );
  }

  const entryRelPath = validateCapturedRelPath(options.entryRelPath, "entry");
  const dependencies = options.dependencies.map((dep) => ({
    relPath: validateCapturedRelPath(dep.relPath, "dependency"),
    content: dep.content,
  }));
  const seen = new Set<string>([entryRelPath]);
  let closureBytes = byteLength(options.entrySource);
  if (closureBytes > MAX_SHARED_FILE_BYTES) {
    throw new CapturedClosureError(
      "flow_shared_closure_too_large",
      `Captured Flow entry exceeds ${MAX_SHARED_FILE_BYTES} bytes.`,
    );
  }
  for (const dep of dependencies) {
    if (seen.has(dep.relPath)) {
      throw new CapturedClosureError(
        "flow_shared_import_unsafe_path",
        `Captured closure contains duplicate path '${dep.relPath}'.`,
      );
    }
    seen.add(dep.relPath);
    const depBytes = byteLength(dep.content);
    if (depBytes > MAX_SHARED_FILE_BYTES) {
      throw new CapturedClosureError(
        "flow_shared_closure_too_large",
        `Captured module '${dep.relPath}' exceeds ${MAX_SHARED_FILE_BYTES} bytes.`,
      );
    }
    closureBytes += depBytes;
  }
  if (closureBytes > MAX_CLOSURE_BYTES) {
    throw new CapturedClosureError(
      "flow_shared_closure_too_large",
      `Captured Flow closure exceeds ${MAX_CLOSURE_BYTES} bytes.`,
    );
  }

  const projectRoot = options.materializeRoot
    ? validateMaterializeRoot(options.materializeRoot)
    : await mkdtemp(join(tmpdir(), "dypai-flow-closure-"));
  await mkdir(projectRoot, { recursive: true });
  const files: Array<{ relPath: string; content: string }> = [
    { relPath: entryRelPath, content: options.entrySource },
    ...dependencies,
  ];

  for (const file of files) {
    const absolutePath = join(projectRoot, ...file.relPath.split("/"));
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, file.content, "utf8");
  }

  return {
    projectRoot,
    entryAbsolutePath: join(projectRoot, ...entryRelPath.split("/")),
    cleanup: async () => {
      await rm(projectRoot, { recursive: true, force: true });
    },
  };
}

export async function bundleCapturedClosure(options: {
  entryRelPath: string;
  entrySource: string;
  dependencies: FlowDependency[];
  diagFile: string;
  materializeRoot?: string;
}): Promise<BundleFlowResult> {
  let cleanup: (() => Promise<void>) | null = null;
  try {
    const materialized = await materializeCapturedClosure({
      entryRelPath: options.entryRelPath,
      entrySource: options.entrySource,
      dependencies: options.dependencies,
      materializeRoot: options.materializeRoot,
    });
    cleanup = materialized.cleanup;

    const result = await Bun.build({
      entrypoints: [materialized.entryAbsolutePath],
      target: "bun",
      format: "esm",
      external: [FLOW_PACKAGE_SPECIFIER],
    });

    if (!result.success) {
      const message = result.logs.map((log) => String(log)).join("\n") || "Bun.build failed.";
      return {
        ok: false,
        diagnostics: [diag("flow_shared_bundle_failed", message, options.diagFile)],
      };
    }

    const output = result.outputs[0];
    if (!output) {
      return {
        ok: false,
        diagnostics: [diag("flow_shared_bundle_failed", "Bun.build produced no output.", options.diagFile)],
      };
    }

    const bundledSource = restoreBundlerAsciiEscapes(
      await output.text(),
      [options.entrySource, ...options.dependencies.map((dep) => dep.content)],
    );
    const bundledBytes = byteLength(bundledSource);
    const sizeDiagnostic = validateBundledSourceSize(bundledBytes, options.diagFile);
    if (sizeDiagnostic) {
      return {
        ok: false,
        diagnostics: [sizeDiagnostic],
      };
    }

    if (!/\bexport\s*\{[\s\S]*\bdefault\b/.test(bundledSource) && !/\bexport\s+default\b/.test(bundledSource)) {
      return {
        ok: false,
        diagnostics: [diag(
          "flow_shared_bundle_failed",
          "Bundled Flow output is missing a default export.",
          options.diagFile,
        )],
      };
    }

    return { ok: true, bundledSource, diagnostics: [] };
  } catch (error) {
    const capturedError = error instanceof CapturedClosureError ? error : null;
    return {
      ok: false,
      diagnostics: [diag(
        capturedError?.rule ?? "flow_shared_bundle_failed",
        error instanceof Error ? error.message : "Bun.build failed.",
        options.diagFile,
      )],
    };
  } finally {
    if (cleanup) await cleanup().catch(() => {});
  }
}

export function inferProjectRoot(filePath: string, relPath?: string): string | null {
  const normalizedFile = normalizePosix(filePath);
  if (relPath) {
    const normalizedRel = normalizePosix(relPath);
    if (normalizedFile.endsWith(normalizedRel)) {
      const root = normalizedFile.slice(0, -normalizedRel.length).replace(/\/$/, "");
      return root || dirname(filePath);
    }
  }
  const marker = "/dypai/flows/";
  const idx = normalizedFile.lastIndexOf(marker);
  if (idx >= 0) return filePath.slice(0, idx);
  return null;
}

/** True when a failed compile result looks like transient infra (do not cache). */
export function isTransientCompileFailure(diagnostics: FlowCompileDiagnostic[]): boolean {
  for (const item of diagnostics) {
    if (item.rule === "flow_compile_timeout" || item.rule === "flow_compile_invalid_timeout") return true;
    if (item.rule === "flow_compiler_overloaded") return true;
    if (item.rule === "flow_shared_bundle_failed") {
      if (/EAGAIN|ENOMEM|ENOSPC|EIO|EMFILE|ENFILE|busy|temporarily|ECONNRESET/i.test(item.message)) {
        return true;
      }
    }
  }
  return false;
}
