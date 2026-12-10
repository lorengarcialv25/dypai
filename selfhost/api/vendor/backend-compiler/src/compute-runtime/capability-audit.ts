import { parse } from "acorn";
import type { ComputeArtifactManifest } from "./contracts";

export type ComputeCapabilityHelper = "db" | "storage" | "http" | "dypai" | "secrets";

export interface ComputeCapabilityAudit {
  helpers: ComputeCapabilityHelper[];
  missing: ComputeCapabilityHelper[];
  httpLiteralHosts: string[];
  dynamicHttpCalls: boolean;
  referencedSecrets: string[];
  dynamicSecretAccess: boolean;
}

const ACCEPTED_CAPABILITIES: Record<ComputeCapabilityHelper, ReadonlySet<ComputeArtifactManifest["capabilities"][number]>> = {
  db: new Set(["db.user", "db.project"]),
  storage: new Set(["storage.user", "storage.project"]),
  http: new Set(["http.allowlist"]),
  dypai: new Set(["dypai.invoke"]),
  secrets: new Set(["secrets.read"]),
};

function identifierName(node: any): string | null {
  return node?.type === "Identifier" ? node.name : null;
}

function memberPropertyName(node: any): string | null {
  if (!node || node.type !== "MemberExpression") return null;
  if (!node.computed) return identifierName(node.property);
  return node.property?.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : null;
}

function unwrapExpression(node: any): any {
  let current = node;
  while (current?.type === "ChainExpression" || current?.type === "ParenthesizedExpression") {
    current = current.expression;
  }
  return current;
}

function patternIdentifier(node: any): string | null {
  const value = unwrapExpression(node);
  if (value?.type === "Identifier") return value.name;
  if (value?.type === "AssignmentPattern") return patternIdentifier(value.left);
  return null;
}

function objectPropertyName(node: any): string | null {
  if (!node || node.type !== "Property") return null;
  if (!node.computed) return identifierName(node.key);
  return node.key?.type === "Literal" && typeof node.key.value === "string"
    ? node.key.value
    : null;
}

function expressionHelper(
  rawNode: any,
  aliases: ReadonlyMap<string, ComputeCapabilityHelper>,
): ComputeCapabilityHelper | null {
  const node = unwrapExpression(rawNode);
  if (!node) return null;
  if (node.type === "Identifier") {
    if (node.name in ACCEPTED_CAPABILITIES) return node.name as ComputeCapabilityHelper;
    return aliases.get(node.name) || null;
  }
  if (node.type === "MemberExpression" && identifierName(unwrapExpression(node.object)) === "ctx") {
    const property = memberPropertyName(node);
    return property && property in ACCEPTED_CAPABILITIES
      ? property as ComputeCapabilityHelper
      : null;
  }
  if (node.type === "LogicalExpression") {
    const left = expressionHelper(node.left, aliases);
    const right = expressionHelper(node.right, aliases);
    // `helper || {}` preserves the helper object, whereas
    // `helper && helper.API_KEY` evaluates to a scalar secret value. Treating
    // the latter as a helper alias pollutes the alias map and can turn normal
    // calls such as `apiKey.trim()` into a false dynamic-secret access.
    if (node.operator === "&&") return right;
    return left || right;
  }
  if (node.type === "ConditionalExpression") {
    const consequent = expressionHelper(node.consequent, aliases);
    const alternate = expressionHelper(node.alternate, aliases);
    return consequent && consequent === alternate ? consequent : null;
  }
  if (node.type === "SequenceExpression" && node.expressions?.length) {
    return expressionHelper(node.expressions[node.expressions.length - 1], aliases);
  }
  return null;
}

function collectObjectPatternBindings(
  pattern: any,
  callback: (property: string | null, local: string | null, rest: boolean) => void,
): void {
  if (pattern?.type !== "ObjectPattern") return;
  for (const item of pattern.properties || []) {
    if (item?.type === "RestElement") {
      callback(null, patternIdentifier(item.argument), true);
      continue;
    }
    callback(objectPropertyName(item), patternIdentifier(item.value), false);
  }
}

/**
 * Audits direct helper access using the AST. This never grants a capability;
 * it only fails a build when an explicit policy entry is missing.
 */
export function auditComputeCapabilities(
  source: string,
  capabilities: ComputeArtifactManifest["capabilities"],
): ComputeCapabilityAudit {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true }) as any;
  const helpers = new Set<ComputeCapabilityHelper>();
  const httpLiteralHosts = new Set<string>();
  const referencedSecrets = new Set<string>();
  let dynamicHttpCalls = false;
  let dynamicSecretAccess = false;
  const seen = new Set<any>();
  const nodes: any[] = [];

  const collect = (node: any): void => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    nodes.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end" || key === "loc") continue;
      if (Array.isArray(value)) value.forEach(collect);
      else collect(value);
    }
  };
  collect(ast);

  // Resolve helper aliases to a fixed point. This covers legacy code such as
  // `const dbx = ctx.db, httpx = ctx.http, sec = ctx.secrets || {}` as well as
  // destructured function parameters. Merely declaring an unused parameter
  // does not count as helper use; it only teaches the later scan its origin.
  const aliases = new Map<string, ComputeCapabilityHelper>();
  let changed = true;
  while (changed) {
    changed = false;
    const bind = (name: string | null, helper: ComputeCapabilityHelper | null) => {
      if (!name || !helper || aliases.get(name) === helper) return;
      aliases.set(name, helper);
      changed = true;
    };
    const bindContextPattern = (pattern: any) => collectObjectPatternBindings(
      pattern,
      (property, local, rest) => {
        if (!rest && property && property in ACCEPTED_CAPABILITIES) {
          bind(local, property as ComputeCapabilityHelper);
        }
      },
    );

    for (const node of nodes) {
      if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
        for (const parameter of node.params || []) bindContextPattern(parameter);
      }
      if (node.type === "VariableDeclarator") {
        const init = unwrapExpression(node.init);
        if (node.id?.type === "Identifier") bind(node.id.name, expressionHelper(init, aliases));
        if (node.id?.type === "ObjectPattern" && identifierName(init) === "ctx") bindContextPattern(node.id);
      }
      if (node.type === "AssignmentExpression" && node.operator === "=") {
        const left = unwrapExpression(node.left);
        if (left?.type === "Identifier") bind(left.name, expressionHelper(node.right, aliases));
        if (left?.type === "ObjectPattern" && identifierName(unwrapExpression(node.right)) === "ctx") {
          bindContextPattern(left);
        }
      }
    }
  }

  const httpMethods = new Set(["get", "post", "put", "patch", "delete"]);
  const recognizedHttpCallees = new Set<any>();
  for (const node of nodes) {
    if (node.type !== "CallExpression") continue;
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "MemberExpression") continue;
    const method = memberPropertyName(callee);
    if (expressionHelper(callee.object, aliases) !== "http" || !httpMethods.has(method || "")) continue;
    helpers.add("http");
    recognizedHttpCallees.add(callee);
    const argument = unwrapExpression(node.arguments?.[0]);
    let raw: string | null = null;
    if (argument?.type === "Literal" && typeof argument.value === "string") raw = argument.value;
    if (argument?.type === "TemplateLiteral" && argument.expressions?.length === 0) {
      raw = argument.quasis?.[0]?.value?.cooked ?? null;
    }
    if (raw) {
      try {
        httpLiteralHosts.add(new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase());
      } catch {
        dynamicHttpCalls = true;
      }
    } else {
      dynamicHttpCalls = true;
    }
  }

  for (const node of nodes) {
    if (node.type === "MemberExpression") {
      const helper = expressionHelper(node, aliases);
      const owner = expressionHelper(node.object, aliases);
      if (helper) helpers.add(helper);
      if (owner) helpers.add(owner);

      if (owner === "http" && httpMethods.has(memberPropertyName(node) || "") && !recognizedHttpCallees.has(node)) {
        // Passing a method around hides the eventual URL from this local AST.
        dynamicHttpCalls = true;
      }
      if (owner === "secrets") {
        const name = memberPropertyName(node);
        if (name && /^[A-Z_][A-Z0-9_]*$/.test(name)) referencedSecrets.add(name);
        else dynamicSecretAccess = true;
      }
    }

    if (node.type === "VariableDeclarator" || (node.type === "AssignmentExpression" && node.operator === "=")) {
      const pattern = node.type === "VariableDeclarator" ? node.id : node.left;
      const value = node.type === "VariableDeclarator" ? node.init : node.right;
      if (pattern?.type === "ObjectPattern" && expressionHelper(value, aliases) === "secrets") {
        helpers.add("secrets");
        collectObjectPatternBindings(pattern, (property, _local, rest) => {
          if (rest || !property || !/^[A-Z_][A-Z0-9_]*$/.test(property)) dynamicSecretAccess = true;
          else referencedSecrets.add(property);
        });
      }
    }
  }

  if (helpers.has("secrets") && referencedSecrets.size === 0) dynamicSecretAccess = true;

  const missing = [...helpers].filter((helper) =>
    !capabilities.some((capability) => ACCEPTED_CAPABILITIES[helper].has(capability))
  );
  return {
    helpers: [...helpers].sort(),
    missing: missing.sort(),
    httpLiteralHosts: [...httpLiteralHosts].sort(),
    dynamicHttpCalls,
    referencedSecrets: [...referencedSecrets].sort(),
    dynamicSecretAccess,
  };
}
