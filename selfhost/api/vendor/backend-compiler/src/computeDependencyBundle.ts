import { createCompilerYield } from "./compilerYield";
import { parse } from "acorn";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkAst } from "./astWalk";
import type { EndpointPushPayload } from "./effectiveWorkflows";
import { restoreBundlerAsciiEscapes } from "./restoreBundlerAsciiEscapes";

const MAX_DEPENDENCIES = 16;
const MAX_SPECIFIER_BYTES = 256;
const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)$/i;

type ImportReplacement = {
  start: number;
  end: number;
  packageName: string;
  version: string;
};

type PreparedNode = {
  endpointName: string;
  nodeId: string;
  code: string;
  replacements: ImportReplacement[];
};

export class ComputeDependencyBundleError extends Error {
  constructor(
    message: string,
    readonly endpointName?: string,
    readonly nodeId?: string,
  ) {
    super(message);
    this.name = "ComputeDependencyBundleError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parsePinnedNpmSpecifier(value: string): { packageName: string; version: string } {
  if (Buffer.byteLength(value, "utf8") > MAX_SPECIFIER_BYTES || !value.startsWith("npm:")) {
    throw new Error(
      `module '${value}' must use an exact npm specifier such as npm:package@1.2.3`,
    );
  }
  const body = value.slice(4);
  const separator = body.lastIndexOf("@");
  const packageName = body.slice(0, separator);
  const version = body.slice(separator + 1);
  if (separator <= 0 || !PACKAGE_NAME.test(packageName) || !EXACT_VERSION.test(version)) {
    throw new Error(
      `module '${value}' must pin an exact npm version such as npm:package@1.2.3`,
    );
  }
  return { packageName, version };
}

export function analyzeComputeNpmImports(code: string): ImportReplacement[] {
  let ast: any;
  try {
    ast = parse(code, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    throw new Error(`JavaScript parse failed before npm bundling: ${String((error as Error).message)}`);
  }

  const replacements: ImportReplacement[] = [];
  walkAst(ast, (node) => {
    if (
      node.type === "CallExpression"
      && node.callee?.type === "Identifier"
      && node.callee.name === "require"
    ) {
      throw new Error("require() is not supported; use a literal exact npm:package@1.2.3 import");
    }
    let source: any = null;
    if (
      node.type === "ImportDeclaration"
      || node.type === "ExportNamedDeclaration"
      || node.type === "ExportAllDeclaration"
      || node.type === "ImportExpression"
    ) {
      source = node.source;
    }
    if (!source) return;
    if (typeof source.value !== "string") {
      throw new Error("dynamic imports must use a literal exact npm:package@1.2.3 specifier");
    }
    const dependency = parsePinnedNpmSpecifier(source.value);
    replacements.push({
      // Acorn's Literal range includes the quotes. Replacing the complete
      // literal also handles both static and dynamic imports without regex.
      start: Number(source.start),
      end: Number(source.end),
      ...dependency,
    });
  });

  return replacements.sort((a, b) => a.start - b.start);
}

function rewritePinnedImports(code: string, replacements: ImportReplacement[]): string {
  let output = code;
  for (const item of [...replacements].sort((a, b) => b.start - a.start)) {
    output = `${output.slice(0, item.start)}${JSON.stringify(item.packageName)}${output.slice(item.end)}`;
  }
  return output;
}

async function collectPreparedNodes(payloads: EndpointPushPayload[]): Promise<PreparedNode[]> {
  const yieldToIO = createCompilerYield();
  const nodes: PreparedNode[] = [];
  for (const payload of payloads) {
    const workflowNodes = Array.isArray(payload.workflow_code.nodes)
      ? payload.workflow_code.nodes
      : [];
    for (const rawNode of workflowNodes) {
      await yieldToIO();
      const node = asRecord(rawNode);
      if (node.node_type !== "javascript_code") continue;
      const parameters = asRecord(node.parameters);
      const code = parameters.code;
      if (typeof code !== "string" || !code.trim()) continue;
      try {
        const replacements = analyzeComputeNpmImports(code);
        if (replacements.length) {
          nodes.push({
            endpointName: payload.name,
            nodeId: String(node.id || "<missing>"),
            code,
            replacements,
          });
        }
      } catch (error) {
        throw new ComputeDependencyBundleError(
          String((error as Error).message),
          payload.name,
          String(node.id || "<missing>"),
        );
      }
    }
  }
  return nodes;
}

function clonePayloads(payloads: EndpointPushPayload[]): EndpointPushPayload[] {
  return structuredClone(payloads);
}

function replaceNodeCode(
  payloads: EndpointPushPayload[],
  endpointName: string,
  nodeId: string,
  bundledCode: string,
): void {
  const payload = payloads.find((item) => item.name === endpointName);
  const nodes = Array.isArray(payload?.workflow_code.nodes) ? payload.workflow_code.nodes : [];
  const node = nodes.find((item: any) => item?.id === nodeId) as Record<string, unknown> | undefined;
  if (!node) throw new Error(`bundled javascript_code node disappeared: ${endpointName}/${nodeId}`);
  node.parameters = { ...asRecord(node.parameters), code: bundledCode };
}

function stripEntryExport(code: string): string {
  const stripped = code.replace(/\bexport\s*\{\s*main(?:\s+as\s+main)?\s*\};?\s*$/u, "").trim();
  if (stripped === code.trim()) {
    throw new Error("bundler output did not preserve the expected main export");
  }
  if (!/\b(?:async\s+)?function\s+main\b|\b(?:const|let|var)\s+main\b/u.test(stripped)) {
    throw new Error("bundler output did not preserve main()");
  }
  return stripped;
}

async function assertDependenciesAreBaked(
  modulesRoot: string,
  dependencies: ReadonlyMap<string, string>,
): Promise<void> {
  for (const [packageName, expectedVersion] of dependencies) {
    const packageJsonPath = join(
      modulesRoot,
      "node_modules",
      ...packageName.split("/"),
      "package.json",
    );
    let actualVersion = "";
    try {
      const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
        version?: unknown;
      };
      actualVersion = typeof packageJson.version === "string"
        ? packageJson.version
        : "";
    } catch {
      // Report one stable fail-closed message below. Do not expose filesystem
      // layout from the isolated compiler to project authors.
    }
    if (actualVersion !== expectedVersion) {
      throw new ComputeDependencyBundleError(
        `npm dependency '${packageName}@${expectedVersion}' is not available in the isolated Compute compiler`,
      );
    }
  }
}

/**
 * Resolves exact `npm:package@version` imports at publish time and returns
 * self-contained JavaScript. Dependencies must be pre-approved and baked into
 * the compiler image. Neither compiler requests nor runtime invocations install
 * packages, access npm, or perform module resolution.
 */
export async function bundleComputePayloadDependencies(
  payloads: EndpointPushPayload[],
  options?: {
    installedModulesRoot?: string;
    onBundledNode?: (endpointName: string, nodeId: string, originalCode: string) => void;
  },
): Promise<EndpointPushPayload[]> {
  const preparedNodes = await collectPreparedNodes(payloads);
  if (!preparedNodes.length) return payloads;

  const dependencies = new Map<string, string>();
  for (const node of preparedNodes) {
    for (const item of node.replacements) {
      const previous = dependencies.get(item.packageName);
      if (previous && previous !== item.version) {
        throw new ComputeDependencyBundleError(
          `conflicting npm versions for '${item.packageName}': ${previous} and ${item.version}`,
          node.endpointName,
          node.nodeId,
        );
      }
      dependencies.set(item.packageName, item.version);
    }
  }
  if (dependencies.size > MAX_DEPENDENCIES) {
    throw new ComputeDependencyBundleError(
      `Compute npm bundle declares ${dependencies.size} dependencies (maximum ${MAX_DEPENDENCIES})`,
    );
  }

  const directory = await mkdtemp(join(tmpdir(), "dypai-compute-npm-"));
  try {
    await writeFile(
      join(directory, "package.json"),
      `${JSON.stringify({
        name: "dypai-compute-artifact",
        private: true,
        dependencies: Object.fromEntries([...dependencies.entries()].sort(([a], [b]) => a.localeCompare(b))),
      }, null, 2)}\n`,
      "utf8",
    );
    const modulesRoot = options?.installedModulesRoot ?? join(import.meta.dir, "..");
    await assertDependenciesAreBaked(modulesRoot, dependencies);
    await symlink(
      join(modulesRoot, "node_modules"),
      join(directory, "node_modules"),
      "dir",
    );

    const outputPayloads = clonePayloads(payloads);
    for (let index = 0; index < preparedNodes.length; index += 1) {
      const node = preparedNodes[index];
      const rewritten = rewritePinnedImports(node.code, node.replacements);
      const entryPath = join(directory, `entry-${index}.js`);
      await writeFile(entryPath, `${rewritten}\nexport { main };\n`, "utf8");
      const result = await Bun.build({
        entrypoints: [entryPath],
        format: "esm",
        target: "browser",
        packages: "bundle",
        splitting: false,
        minify: { whitespace: true, syntax: true, identifiers: false },
      });
      if (!result.success || !result.outputs[0]) {
        throw new ComputeDependencyBundleError(
          `npm bundle failed: ${result.logs.map((item) => String(item)).join("; ").slice(0, 1200)}`,
          node.endpointName,
          node.nodeId,
        );
      }
      const bundledCode = restoreBundlerAsciiEscapes(
        stripEntryExport(await result.outputs[0].text()),
        [rewritten],
      );
      replaceNodeCode(outputPayloads, node.endpointName, node.nodeId, bundledCode);
      options?.onBundledNode?.(node.endpointName, node.nodeId, node.code);
    }
    return outputPayloads;
  } catch (error) {
    if (error instanceof ComputeDependencyBundleError) throw error;
    throw new ComputeDependencyBundleError(String((error as Error).message || error));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
