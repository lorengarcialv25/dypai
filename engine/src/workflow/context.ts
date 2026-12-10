import nunjucks from "nunjucks";
import { logger } from "../core/logger";
import { collectCredentialValues, redactSecrets, type SecretSource } from "../core/redact-secrets";
import type { JsonSchemaCardinality } from "./nodes/jsonSchema";
import {
  assertTemplateSandbox,
  isForbiddenTemplateKey,
  isTemplateSecurityError,
  safeTemplateMember,
} from "./template-sandbox";

interface WorkflowContextOptions {
  abortSignal?: AbortSignal;
  debug?: boolean;
  readOnlyDatabase?: boolean;
  learnedEffect?: "read" | "write";
  learnedBinding?: string;
  learnedEndpointId?: string;
}

const SIMPLE_RUNTIME_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_-]*|\[[0-9]+\])*$/;

/**
 * Serializa un valor de runtime como literal JavaScript, para poder incrustarlo
 * en una expresión que se evalúa con scope vacío. Los números y booleanos van
 * desnudos (`90`, `true`) y todo lo demás entre comillas o como JSON.
 */
function toJsLiteral(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return JSON.stringify(String(value));
  }
}

export interface WorkflowNodeOutputMetadata {
  cardinality?: JsonSchemaCardinality;
}

export class WorkflowContext {
  /** Set for a read-only grant: the database refuses every write of this run. */
  public readonly readOnlyDatabase: boolean;
  /** Set for a learned capability: the node guard limits what may run. */
  public readonly learnedEffect?: "read" | "write";
  public readonly learnedBinding?: string;
  public readonly learnedEndpointId?: string;
  public initialData: any;
  public currentUser: any;
  public nodesResults: Record<string, any> = {};
  public nodesInputs: Record<string, any> = {};
  public nodesByVar: Record<string, any> = {};
  public nodesOutputMetadata: Record<string, WorkflowNodeOutputMetadata> = {};
  public varsOutputMetadata: Record<string, WorkflowNodeOutputMetadata> = {};
  public currentStep: number = 0;
  public totalTokens: number = 0;
  public abortSignal?: AbortSignal;
  public debug: boolean;
  /** Secretos de proyecto (type='custom') resueltos por nombre, cargados una vez por ejecución. */
  public projectSecrets: Record<string, string> = {};
  /** Flag de carga perezosa de `projectSecrets` (evita N queries por workflow). */
  public secretsLoaded: boolean = false;
  /**
   * Valores de credenciales resueltas durante esta ejecución. Nunca salen del
   * motor: solo sirven para redactarlos de cualquier traza (DYP-348).
   */
  private credentialValues = new Set<string>();
  private env: nunjucks.Environment;
  private nodeResultsProxy?: Record<string, any>;
  private varsProxy?: Record<string, any>;

  constructor(initialData: any, currentUser: any, options: WorkflowContextOptions = {}) {
    this.initialData = initialData || {};
    this.currentUser = currentUser || { id: "anonymous", role: "anon" };
    this.abortSignal = options.abortSignal;
    this.debug = options.debug === true;
    this.readOnlyDatabase = options.readOnlyDatabase === true;
    this.learnedEffect = options.learnedEffect;
    this.learnedBinding = options.learnedBinding;
    this.learnedEndpointId = options.learnedEndpointId;
    
    // Configurar Nunjucks (equivalente a Jinja2)
    this.env = new nunjucks.Environment(null, {
      autoescape: false,
      tags: {
        variableStart: "${",
        variableEnd: "}",
      }
    });

    // Registrar filtros comunes
    this.env.addFilter("to_json", (val) => JSON.stringify(val));
    this.env.addFilter("from_json", (val) => (typeof val === "string" ? JSON.parse(val) : val));
  }

  public isAborted(): boolean {
    return this.abortSignal?.aborted === true;
  }

  public throwIfAborted(): void {
    if (!this.abortSignal?.aborted) return;
    if (this.abortSignal.reason instanceof Error) {
      throw this.abortSignal.reason;
    }
    throw new Error("Workflow execution was aborted.");
  }

  public resolvePlaceholders(data: any): any {
    this.throwIfAborted();

    if (typeof data === "string") {
      if (!data.includes("${")) return data;
      
      try {
        const context = this.getRenderContext();
        // Si la cadena es SOLO un placeholder, intentamos retornar el objeto real
        const exactMatch = data.match(/^\$\{([^}]+)\}$/);
        if (exactMatch) {
          const path = exactMatch[1].trim();
          // Si contiene filtro (|), dejar que Nunjucks lo resuelva completo
          if (!path.includes("|") && SIMPLE_RUNTIME_PATH_RE.test(path)) {
            return this.getValueByPath(path);
          }
        }

        // Fails closed: without the sandbox hooks a template is arbitrary code
        // running next to the platform secrets (see template-sandbox.ts).
        assertTemplateSandbox();
        return this.env.renderString(data, context);
      } catch (error) {
        if (isTemplateSecurityError(error)) {
          // Never echo the template: it is attacker-controlled and may be long.
          const reason = /Template (?:contains a name|access to|call to|sandbox is not active)[^\n]*/.exec(
            String((error as Error)?.message ?? ""),
          )?.[0] ?? "security violation";
          // Logging must never turn a blocked template into a thrown step error.
          try {
            logger.warn(`[template-sandbox] blocked template (length=${data.length}): ${reason}`);
          } catch { /* nothing to do */ }
          return data;
        }
        logger.error(`Template render error: ${data}`, error);
        return data;
      }
    }

    if (Array.isArray(data)) return data.map(item => this.resolvePlaceholders(item));
    
    if (typeof data === "object" && data !== null) {
      const resolved: any = {};
      for (const [key, value] of Object.entries(data)) {
        resolved[key] = this.resolvePlaceholders(value);
      }
      return resolved;
    }

    return data;
  }

  /**
   * Resuelve placeholders para contextos de EXPRESIÓN JavaScript (condiciones de
   * `if` / `branch`, que el sandbox evalúa con scope vacío).
   *
   * A diferencia de `resolvePlaceholders`, el valor entra como LITERAL JS y no
   * como texto plano: `"library-docs/x.png"` en vez de `library-docs/x.png`.
   * Sin esto, cualquier valor de texto (rutas, uuids, ids de Stripe) convertía la
   * condición en JavaScript inválido; el evaluador falla cerrado y la trataba como
   * falsa, así que los guards denegaban en silencio y las ramas nunca entraban.
   *
   * Si el autor ya rodeó el placeholder de comillas (`"${vars.x}" === "abc"`), se
   * consumen esas comillas para no acabar con `""abc""`.
   */
  public resolveExpressionPlaceholders(expr: any): any {
    if (typeof expr !== "string" || !expr.includes("${")) return expr;
    this.throwIfAborted();
    return expr.replace(/(["'])?\$\{([^}]+)\}(?:\1)?/g, (_match, _quote, path) => {
      try {
        return toJsLiteral(this.resolvePlaceholders(`\${${String(path).trim()}}`));
      } catch {
        return "undefined";
      }
    });
  }

  private getRenderContext() {
    const nodes = this.getOutputMapProxy("nodes");
    const vars = this.getOutputMapProxy("vars");
    return {
      input: this.initialData,
      // Contrato estricto y único de placeholders:
      // - input.*             -> datos de entrada del endpoint
      // - nodes.<node_id>.*   -> resultado de un nodo por id técnico
      // - <variable_name>.*   -> resultado de un nodo por nombre de variable
      user: this.currentUser,
      current_user: this.currentUser,
      current_user_id: this.currentUser?.id,
      record_id: this.initialData?.record_id,
      nodes,
      vars,
      // `secrets.<NOMBRE>` -> valor de un secreto de proyecto (type='custom').
      // Va ANTES del spread de variables de nodo a propósito: si un flow antiguo
      // tuviera un nodo llamado `secrets`, ese nodo GANA (compat hacia atrás).
      secrets: this.projectSecrets,
      ...this.getVariableRenderValues(),
    };
  }

  private getVariableRenderValues(): Record<string, any> {
    const out: Record<string, any> = {};
    for (const variableName of Object.keys(this.nodesByVar)) {
      out[variableName] = this.wrapNodeOutput(
        this.nodesByVar[variableName],
        this.varsOutputMetadata[variableName],
      );
    }
    return out;
  }

  private getOutputMapProxy(kind: "nodes" | "vars"): Record<string, any> {
    if (kind === "nodes" && this.nodeResultsProxy) return this.nodeResultsProxy;
    if (kind === "vars" && this.varsProxy) return this.varsProxy;

    const source = kind === "nodes" ? this.nodesResults : this.nodesByVar;
    const metadata = kind === "nodes" ? this.nodesOutputMetadata : this.varsOutputMetadata;
    const proxy = new Proxy(source, {
      get: (target, prop, receiver) => {
        if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
        const value = Reflect.get(target, prop, receiver);
        return this.wrapNodeOutput(value, metadata[String(prop)]);
      },
    });

    if (kind === "nodes") this.nodeResultsProxy = proxy;
    else this.varsProxy = proxy;
    return proxy;
  }

  private wrapNodeOutput(value: any, metadata?: WorkflowNodeOutputMetadata): any {
    if (
      !Array.isArray(value) ||
      (metadata?.cardinality !== "single" && metadata?.cardinality !== "zero_or_one")
    ) {
      return value;
    }

    return new Proxy(value, {
      get: (target, prop, receiver) => {
        if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
        if (prop in target) {
          const arrayValue = Reflect.get(target, prop, receiver);
          return typeof arrayValue === "function" ? arrayValue.bind(target) : arrayValue;
        }

        if (target.length !== 1) return undefined;
        const first = target[0];
        if (!first || typeof first !== "object") return undefined;
        return first[prop as keyof typeof first];
      },
    });
  }

  /**
   * Resolve a runtime context path ("vars.cliente.id", "nodes.x[0].y",
   * "current_user.email") with the same semantics as `${...}` template
   * placeholders, including cardinality-aware unwrapping of single-row step
   * results. Used by the SQL placeholder layer so cross-step references inside
   * SQL resolve instead of silently becoming NULL.
   */
  public getRuntimeValue(path: string): any {
    return this.getValueByPath(path);
  }

  private getValueByPath(path: string): any {
    const ctx = this.getRenderContext();
    // Split by "." but also handle bracket notation like [0]
    const parts = path.split(".");
    let current: any = ctx;
    for (const part of parts) {
      if (current == null) return undefined;
      // Handle bracket notation: e.g. "tx_info[0]" -> key="tx_info", index=0
      const bracketMatch = part.match(/^([^[]+)\[(\d+)\]$/);
      // Same rules as the template engine: no reflective keys, no functions, no
      // intrinsics. This fast path returns the REAL value (not text), so
      // `${input.__proto__}` would otherwise hand Object.prototype to a node.
      if (bracketMatch) {
        const key = bracketMatch[1];
        const index = parseInt(bracketMatch[2], 10);
        if (isForbiddenTemplateKey(key)) return undefined;
        current = safeTemplateMember(current, key);
        if (Array.isArray(current)) {
          current = safeTemplateMember(current, index);
        } else {
          return undefined;
        }
      } else {
        current = safeTemplateMember(current, part);
      }
    }
    return current;
  }

  public addStepInput(stepId: string, resolvedParams: any) {
    this.nodesInputs[stepId] = resolvedParams;
  }

  public addStepResult(
    stepId: string,
    result: any,
    variableName?: string,
    outputMetadata?: WorkflowNodeOutputMetadata,
  ) {
    this.nodesResults[stepId] = result;
    if (outputMetadata) this.nodesOutputMetadata[stepId] = outputMetadata;

    // `nodes.<id>` is the strict reference, but workflow templates and YAML
    // endpoint authors have historically used `vars.<node_id>` as the simple
    // alias. Expose the node id in vars as well so both forms are stable.
    if (!(stepId in this.nodesByVar)) {
      this.nodesByVar[stepId] = result;
      if (outputMetadata) this.varsOutputMetadata[stepId] = outputMetadata;
    }

    if (variableName) {
      this.nodesByVar[variableName] = result;
      if (outputMetadata) this.varsOutputMetadata[variableName] = outputMetadata;
    }
  }

  /** Registra los valores de una credencial resuelta para redactarlos de las trazas. */
  public trackCredentialValues(credentials: unknown): void {
    collectCredentialValues(credentials, this.credentialValues);
  }

  /** Todo lo que hay que tapar en una traza: secretos del proyecto por nombre y credenciales por valor. */
  public secretSources(): SecretSource[] {
    const sources: SecretSource[] = [];
    for (const [name, value] of Object.entries(this.projectSecrets)) sources.push({ name, value });
    for (const value of this.credentialValues) sources.push({ name: "credential", value });
    return sources;
  }

  /**
   * Foto de la ejecución para depuración (`trace_mode: "full"`, panel). Es una
   * COPIA redactada: los nodos siguen leyendo `nodesResults` reales, pero lo
   * que sale del motor no lleva ni un secreto del proyecto ni una credencial
   * resuelta (DYP-348).
   */
  public getExecutionSnapshot() {
    const secrets = this.secretSources();
    return {
      nodes_results: redactSecrets(this.nodesResults, secrets),
      nodes_inputs: redactSecrets(this.nodesInputs, secrets),
      variables: redactSecrets(this.nodesByVar, secrets),
      initial_data: redactSecrets(this.initialData, secrets),
      current_user: { id: this.currentUser?.id, role: this.currentUser?.role, email: this.currentUser?.email },
    };
  }
}
