/**
 * Genera metadata del catálogo de nodos para el frontend.
 *
 * Totalmente genérico: lee category, icon, color, etc. directamente del nodo.
 * No hay hardcoding de tipos de nodo. Cualquier nodo nuevo que declare su
 * `category` y `displayName` aparecerá automáticamente en el catálogo.
 */

import { getNodeDocumentation } from "./node-docs";
import { parametersToJsonSchema } from "./jsonSchema";
import { resolveNodeOutputSchema } from "./outputSchemas";
import { getNodeAgentHints } from "../agentNodeHints";

const toSlug = (str: string) => str.toLowerCase().replace(/\s+/g, "_");

export interface CatalogUiGroup {
  id: string;
  label: string;
  order: number;
  collapsed_by_default?: boolean;
  icon?: string;
  color?: string;
}

const CATALOG_UI_GROUPS: CatalogUiGroup[] = [
  { id: "dypai", label: "DYPAI", order: 10, collapsed_by_default: false, icon: "lucide:database", color: "text-emerald-500" },
  { id: "ai", label: "AI", order: 20, collapsed_by_default: false, icon: "lucide:bot", color: "text-violet-500" },
  { id: "triggers", label: "Triggers", order: 30, collapsed_by_default: false, icon: "lucide:zap", color: "text-amber-500" },
  { id: "communication", label: "Communication", order: 40, collapsed_by_default: false, icon: "lucide:mail", color: "text-pink-500" },
  { id: "data", label: "Data", order: 50, collapsed_by_default: false, icon: "lucide:table", color: "text-sky-500" },
  { id: "payments", label: "Payments", order: 60, collapsed_by_default: false, icon: "lucide:credit-card", color: "text-indigo-500" },
  { id: "business", label: "Business", order: 70, collapsed_by_default: false, icon: "lucide:globe", color: "text-blue-500" },
  { id: "developer_tools", label: "Developer Tools", order: 80, collapsed_by_default: false, icon: "lucide:code-2", color: "text-cyan-500" },
  { id: "core", label: "Core", order: 90, collapsed_by_default: true, icon: "lucide:cpu", color: "text-slate-500" },
  { id: "general", label: "General", order: 100, collapsed_by_default: true, icon: "lucide:cpu", color: "text-zinc-500" },
];

const NODE_UI_GROUP_MAP: Record<string, string> = {
  webhook_trigger: "triggers",
  schedule_trigger: "triggers",
  telegram_trigger: "triggers",
  twilio_trigger: "triggers",
  whatsapp_trigger: "triggers",

  dypai_database: "dypai",
  dypai_storage: "dypai",
  dypai_auth: "dypai",

  agent: "ai",
  image_generation: "ai",
  elevenlabs: "ai",
  audio_transcription: "ai",

  telegram: "communication",
  twilio: "communication",
  whatsapp: "communication",
  slack: "communication",
  discord: "communication",
  email_smtp: "communication",
  email_imap: "communication",
  resend: "communication",
  sendgrid: "communication",
  microsoft_outlook: "communication",

  google_sheets: "data",
  google_drive: "data",
  gmail: "communication",
  notion: "data",
  airtable: "data",
  supabase: "data",
  microsoft_excel: "data",
  postgresql: "data",

  stripe: "payments",
  polar: "payments",

  hubspot: "business",
  shopify: "business",
  calendly: "business",
  clickup: "business",
  google_calendar: "business",
  google_docs: "data",
  trello: "business",

  github: "developer_tools",
  linear: "developer_tools",

  logic: "core",
  wait_delay: "core",
  set_fields: "core",
  filter: "core",
  foreach: "core",
  merge: "core",
  http_request: "core",
  javascript_code: "core",
  crypto: "core",
  datetime: "core",
  microsoft_onedrive: "data",
  microsoft_teams: "communication",
  microsoft_sharepoint: "data",
  google_chat: "communication",
  google_bigquery: "data",
  youtube: "business",
  mysql: "data",
  redis: "data",
  nocodb: "data",
  baserow: "data",
  jira: "business",
  pipedrive: "business",
  monday: "business",
  salesforce: "business",
  odoo: "business",
  linkedin: "business",
  wordpress: "business",
  microsoft_sql: "data",
  mongodb: "data",
};

const VALID_GROUP_IDS = new Set(CATALOG_UI_GROUPS.map((g) => g.id));

const resolveNodeUiGroup = (nodeType: string): string => {
  const raw = NODE_UI_GROUP_MAP[nodeType] || "general";
  if (!VALID_GROUP_IDS.has(raw)) return "general";
  return raw;
};

/**
 * V1 scope control at engine catalog level.
 * These nodes remain available in runtime/engine, but are hidden from catalog UI.
 * Uncomment/remove lines to re-enable progressively.
 */
const HIDDEN_NODE_TYPES_V1 = new Set<string>([
  "webhook_trigger",
  "schedule_trigger",
  "telegram_trigger",
  "whatsapp_trigger",
  "merge",
  "foreach",
  "wait_delay",
  "crypto",
  // "google_sheets",
  // "slack",
  // "whatsapp",
]);

const formatParameters = (parameters: any[] = []) =>
  parameters.map((p: any) => ({
    ...p,
    label: p.displayName || p.name,
    title: p.displayName || p.name,
  }));

const normalizeCatalogParameters = (parameters: any[] = []) => {
  const selectorOptions = new Map<string, Set<string>>();
  for (const param of parameters) {
    if (param?.type !== "options" || !param?.name || !Array.isArray(param.options)) continue;
    selectorOptions.set(
      param.name,
      new Set(
        param.options
          .map((option: any) => option?.value)
          .filter((value: unknown): value is string => typeof value === "string" && value.length > 0),
      ),
    );
  }

  return parameters.flatMap((param) => {
    const show = param?.displayOptions?.show;
    if (!show || typeof show !== "object" || Array.isArray(show)) return [param];

    const nextShow: Record<string, unknown[]> = {};
    for (const [selectorName, rawValues] of Object.entries(show)) {
      const values = Array.isArray(rawValues) ? rawValues.map(String) : [String(rawValues)];
      const visibleValues = selectorOptions.get(selectorName);
      if (!visibleValues) {
        nextShow[selectorName] = values;
        continue;
      }

      const reachable = values.filter((value) => visibleValues.has(value));
      if (values.length > 0 && reachable.length === 0) return [];
      nextShow[selectorName] = reachable;
    }

    return [{
      ...param,
      displayOptions: {
        ...param.displayOptions,
        show: nextShow,
      },
    }];
  });
};

const buildPropertiesMap = (parameters: any[] = []) =>
  parameters.reduce((acc: any, param: any) => {
    acc[param.name] = {
      ...param,
      label: param.displayName || param.name,
      title: param.displayName || param.name,
    };
    return acc;
  }, {});

export const getCatalogUiGroups = (): CatalogUiGroup[] =>
  [...CATALOG_UI_GROUPS].sort((a, b) => a.order - b.order);

export const generateCatalog = (registry: Map<string, any>) => {
  const categories: Record<string, any> = {};

  for (const [nodeType, nodeImpl] of registry.entries()) {
    // Ignorar aliases duplicados (solo procesar los nombres principales sin prefijo)
    if (nodeType.includes(".")) continue;
    if (HIDDEN_NODE_TYPES_V1.has(String(nodeType).trim().toLowerCase())) continue;

    // Leer categoría y provider directamente del nodo
    const categoryName = nodeImpl.category || "General";
    const providerName = nodeImpl.displayName || nodeType;
    const categorySlug = toSlug(categoryName);
    const providerSlug = toSlug(providerName);

    // Inicializar categoría si no existe
    if (!categories[categoryName]) {
      categories[categoryName] = {
        id: categorySlug,
        name: categoryName,
        providers: {},
      };
    }

    // Inicializar provider si no existe
    if (!categories[categoryName].providers[providerName]) {
      categories[categoryName].providers[providerName] = {
        id: `${categorySlug}.${providerSlug}`,
        display_name: providerName,
        description: nodeImpl.description || `${providerName} operations`,
        icon: nodeImpl.icon || null,
        logo_url: nodeImpl.logo_url || null,
        logo_url_dark: nodeImpl.logo_url_dark || null,
        provider: providerSlug,
        is_direct: true,
        actions: [],
      };
    }

    const catalogParameters = normalizeCatalogParameters(nodeImpl.parameters);
    const params = formatParameters(catalogParameters);

    // Crear la acción del catálogo
    const outputSchema = resolveNodeOutputSchema(nodeType, nodeImpl.output_schema);
    const docs = getNodeDocumentation(nodeType, nodeImpl, outputSchema);

    const agentHints = getNodeAgentHints(nodeType, {
      displayName: nodeImpl.displayName,
      description: nodeImpl.description,
      parameters: nodeImpl.parameters,
      output_schema: outputSchema,
    });

    const action = {
      id: nodeType,
      name: nodeType,
      display_name: nodeImpl.displayName || nodeType,
      description: nodeImpl.description || `${nodeType} operation`,
      node_type: nodeType,
      category: categoryName,
      agent_hints: agentHints ?? null,
      // input_schema: se respeta si el nodo lo declara; si no, se auto-deriva
      // de `parameters`. Los nodos NO tienen que duplicar información ya presente
      // en su array de parámetros — declaran input_schema solo si el schema auto-derivado
      // no es suficiente (validaciones cruzadas, formatos no cubiertos, etc.).
      input_schema: nodeImpl.input_schema || parametersToJsonSchema(catalogParameters),
      // output_schema: prefiere el declarado en el nodo; si no, usa el
      // centralizado en `outputSchemas.ts` para poblar public.node_catalog.
      output_schema: outputSchema || {},
      properties: buildPropertiesMap(catalogParameters),
      parameters: params,
      icon: nodeImpl.icon || null,
      logo_url: nodeImpl.logo_url || null,
      logo_url_dark: nodeImpl.logo_url_dark || null,
      is_direct: true,
      is_trigger: Boolean(nodeImpl.is_trigger),
      ui_group: resolveNodeUiGroup(nodeType),
      node_metadata: {
        icon: nodeImpl.icon || null,
        logo_url: nodeImpl.logo_url || null,
        logo_url_dark: nodeImpl.logo_url_dark || null,
        color: nodeImpl.color || null,
      },
      documentation: docs,
    };

    categories[categoryName].providers[providerName].actions.push(action);
  }

  // Convertir a array
  return Object.values(categories).map((cat: any) => ({
    ...cat,
    providers: Object.values(cat.providers),
  }));
};
