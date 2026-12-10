/**
 * DYPAI Node Type System v1.0
 * 
 * Este archivo define el contrato raíz que TODOS los nodos deben implementar.
 * Es la interfaz pública para contribuidores internos y externos.
 */

import type { WorkflowContext } from "../context";
import type { Sql } from "postgres";
import type { ClientSqlRoute } from "../../core/project-sql-role";

// ─── Parameter Types ───────────────────────────────────────────────

export type ParameterType =
  | "string"
  | "number"
  | "boolean"
  | "options"
  | "multiOptions"
  | "collection"
  | "filter_list"
  | "json"
  | "credentialsSelect";

/**
 * Widgets que el frontend sabe renderizar.
 * Cada parámetro puede declarar su widget en typeOptions.widget.
 * Si no se declara, el frontend usa el widget por defecto para el type.
 * 
 * Para añadir un widget nuevo: agregar aquí + crear el componente en el frontend.
 */
export type ParameterWidget =
  | "default"          // Input estándar según el type
  | "table_selector"   // Selector de tablas de la DB del proyecto
  | "column_mapper"    // Mapeo visual columna → valor
  | "filter_builder"   // Constructor visual de filtros WHERE
  | "code_editor"      // Editor Monaco (SQL, Python, JS, etc.)
  | "prompt_editor"    // Editor de prompts con variable picker
  | "color_picker"     // Selector de color
  | "condition_builder" // Constructor de condiciones if/else
  | "json_editor"      // Editor JSON con validación
  | "file_picker"      // Selector de archivos del storage
  | "variable_picker"  // Selector de variables de nodos anteriores
  | "ai_model_select"    // Selector dinámico de modelos IA por provider
  | "agent_tool_select"; // Selector de endpoints marcados como tool para el nodo agent

export interface ParameterTypeOptions {
  /** Widget del frontend para renderizar este parámetro */
  widget?: ParameterWidget;
  /** Lenguaje para code_editor (sql, python, javascript, json) */
  language?: string;
  /** Número de filas para editores de texto multi-línea */
  rows?: number;
  /** Nombre del parámetro del que depende este (ej: column_mapper depende de table_name) */
  dependsOn?: string;
  /** Extensiones permitidas para file_picker */
  allowedExtensions?: string[];
  /** Cualquier opción adicional específica del widget */
  [key: string]: any;
}

export type InputVisibility =
  | "both"      // Visible para el usuario y el agente IA
  | "user"      // Solo visible para configuración manual del usuario
  | "agent"     // Solo visible/utilizable por el agente IA
  | "internal"; // Campo oculto de uso técnico interno

export type ParameterRenderMode =
  | "template"  // Resolve workflow placeholders like ${input.email}
  | "raw";      // Pass through unchanged; used for executable code/SQL/expressions

export interface DypaiParameterOption {
  name: string;
  value: string;
  description?: string;
  /** URL a SVG/imagen que el frontend muestra cuando esta opción está seleccionada */
  icon?: string;
  /** Variante oscura del icono (opcional) */
  icon_dark?: string;
}

export interface DypaiParameter {
  name: string;
  displayName: string;
  type: ParameterType;
  required?: boolean;
  default?: any;
  description?: string;
  placeholder?: string;
  options?: DypaiParameterOption[];
  displayOptions?: {
    show?: Record<string, any[]>;
    hide?: Record<string, any[]>;
  };
  typeOptions?: ParameterTypeOptions;
  visibility?: InputVisibility;
  /**
   * Runtime placeholder policy for this field.
   *
   * - template: resolve ${input.*}, ${nodes.*}, etc. before the node runs.
   * - raw: pass the value through unchanged. Required for code/SQL/expression
   *   fields because languages like JavaScript also use ${...} syntax.
   *
   * If omitted, the engine uses a conservative default:
   * code_editor fields with language javascript/sql are raw; everything else
   * remains template-rendered.
   */
  renderMode?: ParameterRenderMode;
  /** Para type "credentialsSelect": tipo de credencial referenciada (ej: "stripe", "telegram") */
  credentialType?: string;

  /**
   * Tipo de validación a aplicar en compile-time (opcional).
   * Si no se especifica, se infiere del campo `type`.
   * Útil para casos donde type="string" pero el valor debe cumplir un formato concreto.
   * Inspirado en el patrón de n8n (INodeProperties.validateType).
   */
  validateType?: "string" | "number" | "boolean" | "url" | "email";

  /**
   * Si true, el validador de parámetros omite la validación de tipo para este campo.
   * Útil para parámetros que aceptan valores libres (ej: `data` en insert acepta cualquier objeto).
   */
  skipValidation?: boolean;

  /**
   * Si true, para valores "collection" o arrays exige que no estén vacíos.
   * Esta regla es genérica y evita configuraciones que pasan required pero fallan en runtime.
   */
  validateNonEmpty?: boolean;

  /**
   * Permite excepciones para validateNonEmpty según otros parámetros del nodo.
   * Ejemplo: { input_mode: ["passthrough"] }.
   */
  allowEmptyWhen?: Record<string, any[]>;
}

// ─── Credential Types ──────────────────────────────────────────────

export interface DypaiCredentialProperty {
  name: string;
  displayName: string;
  type: string;
  required: boolean;
  description?: string;
  placeholder?: string;
}

/**
 * Configuración OAuth2 para credenciales que soportan flujo de autorización.
 * El Control Plane usa estos datos para manejar redirect → callback → token exchange.
 */
export interface OAuth2Config {
  /** URL de autorización del proveedor (ej: https://accounts.google.com/o/oauth2/v2/auth) */
  auth_url: string;
  /** URL para intercambiar code por token (ej: https://oauth2.googleapis.com/token) */
  token_url: string;
  /** Scopes requeridos por la integración */
  scopes: string[];
  /** Query params adicionales para la URL de autorización (ej: access_type=offline) */
  auth_query_params?: Record<string, string>;
  /**
   * Who owns the OAuth client used for authorize + refresh.
   * - "platform" (default): DYPAI's Client ID/Secret (managed Connect button)
   * - "user": builder supplies their own Client ID/Secret (BYO OAuth)
   */
  client_mode?: "platform" | "user";
}

export interface DypaiCredentialDefinition {
  name: string;
  display_name: string;
  description: string;
  /** Método de autenticación: manual (API keys), oauth2 (flujo redirect), o ambos */
  auth_method?: "manual" | "oauth2" | "both";
  /** Configuración OAuth2 (requerida si auth_method incluye oauth2) */
  oauth2_config?: OAuth2Config;
  /** Icono Lucide (`lucide:…`) cuando no hay URL de imagen */
  icon?: string;
  /** URL del logo (misma convención que los nodos del canvas) */
  logo_url?: string;
  logo_url_dark?: string;
  schema_json: {
    properties: DypaiCredentialProperty[];
  };
}

// ─── Node Execution Context ────────────────────────────────────────

export interface NodeExecutionContext {
  /** Parámetros del nodo ya resueltos (placeholders expandidos) */
  input: Record<string, any>;
  /** Contexto del workflow (variables, user, initial data) */
  context: WorkflowContext;
  /** Señal de cancelación compartida por toda la ejecución del workflow */
  abortSignal?: AbortSignal;
  /** Conexión a la base de datos del proyecto */
  sql: Sql;
  /**
   * dypai_database only: the platform connection when `sql` was routed to the
   * project's SQL role (core/project-sql-role.ts). Platform bookkeeping only —
   * never customer-written SQL.
   */
  platformSql?: Sql;
  /** dypai_database only: where `sql` points, and the shadow probe in shadow mode. */
  sqlRole?: ClientSqlRoute;
  /** Credenciales ya desencriptadas por el engine (si el nodo las requiere) */
  credentials: Record<string, any>;
  /**
   * Secretos de proyecto resueltos POR NOMBRE (system.credentials, type='custom').
   * Mapa nombre→valor descifrado. A diferencia de `credentials` (por id), estos son
   * variables genéricas que el usuario define y referencia por nombre.
   */
  secrets?: Record<string, string>;
  /** Metadata del step actual para nodos que necesiten observabilidad extra */
  step?: NodeExecutionRef;
}

export interface NodeExecutionRef {
  id?: string;
  label?: string;
  node_type: string;
  variable?: string;
}

export interface NodeSafeLogContextArgs {
  step: NodeExecutionRef;
  input: Record<string, any>;
  context: WorkflowContext;
  result?: any;
  error?: Error;
}

export interface NodeNormalizeErrorArgs {
  error: Error;
  step: NodeExecutionRef;
  input: Record<string, any>;
  context: WorkflowContext;
}

// ─── Action Types (para nodos con sub-operaciones) ─────────────────

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD";

export interface DypaiActionApi<P = any> {
  url: string | ((params: P) => string);
  method: HttpMethod | ((params: P) => HttpMethod);
  headers: (params: P) => Record<string, string>;
  body?: (params: P) => any;
}

export interface DypaiAction<P = any, R = any> {
  /** Identificador único de la acción (ej: "stripe_create_customer", "find") */
  key: string;
  /** Nombre visual en el frontend */
  label: string;
  description?: string;
  version?: string;

  /** Schema de inputs para inyección dinámica de parámetros en el catálogo */
  inputs?: Record<string, {
    type: string;
    required?: boolean;
    visibility?: InputVisibility;
    default?: any;
    description?: string;
    items?: {
      type: string;
      description?: string;
      properties?: Record<string, { type: string; description?: string }>;
    };
  }>;

  /** Definición de la API HTTP (para integraciones externas) */
  api?: DypaiActionApi<P>;
  /** Transformación de la respuesta HTTP */
  mapResponse?: (response: Response, params?: P) => Promise<R>;

  /** Ejecución directa (para acciones que no son HTTP, ej: database, logic) */
  run?: (ctx: NodeExecutionContext) => Promise<any>;

  /** Schema de outputs para el frontend */
  outputs?: Record<string, {
    type: "string" | "number" | "boolean" | "json" | "file" | "file[]" | "array" | "object";
    description?: string;
    optional?: boolean;
  }>;
}

// ─── Response Types ──────────────────────────────────────────────────

export interface DypaiResponse {
  success: boolean;
  output: Record<string, any>;
  error?: string;
  timing?: {
    start: string;
    end: string;
    ms: number;
  };
}

// ─── Node Documentation ─────────────────────────────────────────────

export interface NodeDocEntry {
  /** One-line summary for sidebar/tooltips */
  summary: string;
  /** When should the user pick this node? */
  when_to_use: string[];
  /** What data does the node output? */
  output: string;
  /** Concrete usage example */
  example?: {
    title: string;
    description: string;
  };
  /** Pro tips and gotchas */
  tips?: string[];
  /** Related node types the user might also need */
  related?: string[];
}

// ─── Node Validation ────────────────────────────────────────────────

/**
 * Error semántico devuelto por la función validate() de un nodo.
 * No incluye node_id/node_type — el nodeValidator los inyecta.
 */
export interface NodeValidationIssue {
  error: "parameter_missing" | "invalid_parameter" | "invalid_operation";
  detail: string;
}

// ─── Node Definition (el contrato raíz) ────────────────────────────

export interface DypaiNodeDefinition {
  /** Identificador único del nodo en el registry (ej: "stripe", "dypai_database") */
  type: string;
  /** Nombre visual en el frontend */
  displayName: string;
  /** Descripción corta del nodo */
  description: string;
  /** Versión semver del nodo */
  version: string;

  // ─── Visual (para catálogo y frontend) ───
  /** Icono del nodo: "lucide:database" o URL a SVG */
  icon?: string;
  /** URL del logo del nodo */
  logo_url?: string;
  /** URL del logo para tema oscuro (p. ej. variante en blanco del SVG) */
  logo_url_dark?: string;
  /** Color principal del nodo en hex */
  color?: string;
  /** Categoría para agrupar en el catálogo */
  category: string;
  /** Marca nodos trigger para que el frontend los trate como nodos de entrada. */
  is_trigger?: boolean;
  /**
   * True para triggers que deben registrarse de nuevo en un proveedor externo
   * al arrancar el engine (ej: setWebhook en Telegram/Twilio).
   */
  requires_registration?: boolean;
  /**
   * Si es false, el nodo no puede exponerse como tool del nodo agent.
   * Si no se define, el engine aplica heurísticas conservadoras.
   */
  callableByAgent?: boolean;

  // ─── Parámetros (formato único para todos los nodos) ───
  parameters: DypaiParameter[];

  /**
   * Override opcional del JSON Schema de entrada del nodo.
   * Si no se declara, se auto-deriva de `parameters` en tiempo de catálogo
   * (ver `parametersToJsonSchema` en `jsonSchema.ts`).
   * Útil cuando hay validaciones cruzadas entre parámetros o formatos no
   * expresables con el schema por defecto.
   */
  input_schema?: import("./jsonSchema").JsonSchemaObject;

  /**
   * JSON Schema de la salida del nodo.
   * Se sincroniza a `public.node_catalog.output_schema` para que el
   * validator del MCP pueda resolver refs `${nodes.X.Y}` y avisar si
   * `Y` no existe en el output de `X`.
   * Recomendado: declararlo en todos los nodos que el workflow puede usar
   * como referencia (la mayoría).
   */
  output_schema?: import("./jsonSchema").JsonSchemaObject;

  // ─── Credenciales (opcional) ───
  credentials?: {
    /** Tipo de credencial requerida (debe coincidir con DypaiCredentialDefinition.name) */
    type: string;
    required: boolean;
  };

  // ─── Sub-acciones (para nodos con operation dispatcher) ───
  actions?: DypaiAction[];

  // ─── Lifecycle (trigger nodes) ───
  /** Llamado al activar el trigger (ej: registrar webhook en servicio externo) */
  activate?: (input: any, context: { webhookUrl: string }, sql: Sql) => Promise<any>;
  /** Llamado al desactivar el trigger (ej: eliminar webhook del servicio externo) */
  deactivate?: (input: any, sql: Sql) => Promise<any>;

  // ─── Ejecución ───
  run: (ctx: NodeExecutionContext) => Promise<any>;

  /**
   * Validación estática específica del nodo.
   * Se invoca después de la validación genérica (required, tipos, placeholders).
   * Permite validar combinaciones de parámetros y reglas de negocio propias del nodo.
   *
   * @param params - Parámetros configurados en el nodo (sin expandir placeholders)
   * @returns Array de issues; vacío si todo es válido
   */
  validate?: (params: Record<string, any>) => NodeValidationIssue[];

  /**
   * Retorna contexto seguro y específico del nodo para logs/observabilidad.
   * No debe incluir secretos, headers sensibles, cookies ni payloads completos.
   */
  getSafeLogContext?: (args: NodeSafeLogContextArgs) => Record<string, any>;

  /**
   * Permite traducir un error técnico del nodo a un mensaje más claro y accionable.
   */
  normalizeError?: (args: NodeNormalizeErrorArgs) => string;

  /**
   * Hook opcional para emitir logs de usuario especializados además del log genérico del nodo.
   */
  emitUserErrorLog?: (args: NodeNormalizeErrorArgs & { normalizedMessage: string }) => void;
}

// ─── Helpers para crear nodos ──────────────────────────────────────

/**
 * Helper para definir un nodo con type-safety completo.
 * Uso: export const MyNode = defineNode({ type: "my_node", ... });
 */
export function defineNode(definition: DypaiNodeDefinition): DypaiNodeDefinition {
  const credentialType = definition.credentials?.type;
  const requiresCredential = definition.credentials?.required === true;
  const declaresCredentialSelector = definition.parameters.some(
    (parameter) => parameter.name === "credential_id",
  );

  if (!credentialType || !requiresCredential || declaresCredentialSelector) {
    return definition;
  }

  // A required credential in node metadata is not executable by itself: the
  // runtime resolves credentials from `parameters.credential_id`. Keep that
  // contract automatic so new integrations cannot appear healthy in the
  // catalog while having no way to bind their credential at authoring time.
  return {
    ...definition,
    parameters: [
      {
        name: "credential_id",
        displayName: `${definition.displayName} Credentials`,
        type: "credentialsSelect",
        credentialType,
        required: true,
        description:
          `Credential of type '${credentialType}'. Select an existing credential; never paste secret values into workflow parameters.`,
        visibility: "both",
      },
      ...definition.parameters,
    ],
  };
}

/**
 * Helper para definir una acción de integración HTTP.
 * Uso: export const myAction = defineAction({ key: "my_action", ... });
 */
export function defineAction<P = any, R = any>(action: DypaiAction<P, R>): DypaiAction<P, R> {
  return action;
}

/**
 * Helper para definir credenciales.
 * Uso: export const MyCreds = defineCredentials({ name: "my_service", ... });
 */
export function defineCredentials(cred: DypaiCredentialDefinition): DypaiCredentialDefinition {
  return cred;
}
