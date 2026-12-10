import type { DypaiNodeDefinition } from "./types";

type NodeLoader = () => Promise<DypaiNodeDefinition>;

export const NODE_REGISTRY = new Map<string, NodeLoader>([
  ["dypai_database", () => import("./dypai-database").then((m) => m.DypaiDatabaseNode)],
  ["dypai_storage", () => import("./dypai-storage").then((m) => m.DypaiStorageNode)],
  ["dypai_auth", () => import("./dypai-auth").then((m) => m.DypaiAuthNode)],
  ["dypai_mail", () => import("./dypai-mail").then((m) => m.DypaiMailNode)],
  ["logic", () => import("./logic").then((m) => m.LogicNode)],
  ["postgresql", () => import("./postgresql").then((m) => m.PostgresNode)],
  ["mysql", () => import("./mysql").then((m) => m.MySqlNode)],
  ["microsoft_sql", () => import("./microsoft-sql").then((m) => m.MsSqlNode)],
  ["mongodb", () => import("./mongodb").then((m) => m.MongoDbNode)],
  ["redis", () => import("./redis").then((m) => m.RedisNode)],
  ["stripe", () => import("./stripe").then((m) => m.StripeNode)],
  ["telegram", () => import("./telegram").then((m) => m.TelegramNode)],
  ["telegram_trigger", () => import("./telegram/trigger").then((m) => m.TelegramTriggerNode)],
  ["agent", () => import("./ai/agent").then((m) => m.AIAgentNode)],
  ["agent_workspace", () => import("./agent-workspace").then((m) => m.AgentWorkspaceNode)],
  ["image_generation", () => import("./image-generation").then((m) => m.ImageGenerationNode)],
  ["elevenlabs", () => import("./elevenlabs").then((m) => m.ElevenLabsNode)],
  ["audio_transcription", () => import("./audio-transcription").then((m) => m.AudioTranscriptionNode)],
  ["http_request", () => import("./http-request").then((m) => m.HttpRequestNode)],
  ["javascript_code", () => import("./javascript-code").then((m) => m.JavaScriptCodeNode)],
  ["foreach", () => import("./foreach").then((m) => m.ForEachNode)],
  ["set_fields", () => import("./set-fields").then((m) => m.SetFieldsNode)],
  ["filter", () => import("./filter").then((m) => m.FilterNode)],
  ["merge", () => import("./merge").then((m) => m.MergeNode)],
  ["crypto", () => import("./crypto").then((m) => m.CryptoNode)],
  ["wait_delay", () => import("./wait-delay").then((m) => m.WaitDelayNode)],
  ["schedule_trigger", () => import("./schedule-trigger").then((m) => m.ScheduleTriggerNode)],
  ["email_smtp", () => import("./email-smtp").then((m) => m.EmailSmtpNode)],
  ["datetime", () => import("./datetime").then((m) => m.DateTimeNode)],
  ["resend", () => import("./resend").then((m) => m.ResendNode)],
  ["whatsapp", () => import("./whatsapp").then((m) => m.WhatsAppNode)],
  ["whatsapp_trigger", () => import("./whatsapp/trigger").then((m) => m.WhatsAppTriggerNode)],
  ["slack", () => import("./slack").then((m) => m.SlackNode)],
  ["google_sheets", () => import("./google-sheets").then((m) => m.GoogleSheetsNode)],
  ["google_drive", () => import("./google-drive").then((m) => m.GoogleDriveNode)],
  ["gmail", () => import("./gmail").then((m) => m.GmailNode)],
  ["google_calendar", () => import("./google-calendar").then((m) => m.GoogleCalendarNode)],
  ["google_docs", () => import("./google-docs").then((m) => m.GoogleDocsNode)],
  ["google_chat", () => import("./google-chat").then((m) => m.GoogleChatNode)],
  ["google_bigquery", () => import("./google-bigquery").then((m) => m.GoogleBigQueryNode)],
  ["youtube", () => import("./youtube").then((m) => m.YouTubeNode)],
  ["linkedin", () => import("./linkedin").then((m) => m.LinkedInNode)],
  ["wordpress", () => import("./wordpress").then((m) => m.WordPressNode)],
  ["trello", () => import("./trello").then((m) => m.TrelloNode)],
  ["webhook_trigger", () => import("./webhook-trigger").then((m) => m.WebhookTriggerNode)],
  ["email_imap", () => import("./email-imap").then((m) => m.EmailImapNode)],
  ["microsoft_outlook", () => import("./microsoft-outlook").then((m) => m.MicrosoftOutlookNode)],
  ["microsoft_excel", () => import("./microsoft-excel").then((m) => m.MicrosoftExcelNode)],
  ["microsoft_onedrive", () => import("./microsoft-onedrive").then((m) => m.MicrosoftOneDriveNode)],
  ["microsoft_teams", () => import("./microsoft-teams").then((m) => m.MicrosoftTeamsNode)],
  ["microsoft_sharepoint", () => import("./microsoft-sharepoint").then((m) => m.MicrosoftSharePointNode)],
  ["notion", () => import("./notion").then((m) => m.NotionNode)],
  ["discord", () => import("./discord").then((m) => m.DiscordNode)],
  ["sendgrid", () => import("./sendgrid").then((m) => m.SendGridNode)],
  ["github", () => import("./github").then((m) => m.GitHubNode)],
  ["linear", () => import("./linear").then((m) => m.LinearNode)],
  ["calendly", () => import("./calendly").then((m) => m.CalendlyNode)],
  ["clickup", () => import("./clickup").then((m) => m.ClickUpNode)],
  ["jira", () => import("./jira").then((m) => m.JiraNode)],
  ["pipedrive", () => import("./pipedrive").then((m) => m.PipedriveNode)],
  ["monday", () => import("./monday").then((m) => m.MondayNode)],
  ["salesforce", () => import("./salesforce").then((m) => m.SalesforceNode)],
  ["odoo", () => import("./odoo").then((m) => m.OdooNode)],
  ["hubspot", () => import("./hubspot").then((m) => m.HubSpotNode)],
  ["shopify", () => import("./shopify").then((m) => m.ShopifyNode)],
  ["airtable", () => import("./airtable").then((m) => m.AirtableNode)],
  ["supabase", () => import("./supabase").then((m) => m.SupabaseNode)],
  ["nocodb", () => import("./nocodb").then((m) => m.NocoDbNode)],
  ["baserow", () => import("./baserow").then((m) => m.BaserowNode)],
  ["polar", () => import("./polar").then((m) => m.PolarNode)],
  ["twilio", () => import("./twilio").then((m) => m.TwilioNode)],
  ["twilio_trigger", () => import("./twilio/trigger").then((m) => m.TwilioTriggerNode)],
  ["docx_render_template", () => import("./docx-render-template").then((m) => m.DocxRenderTemplateNode)],
  ["pdf_render", () => import("./pdf-render").then((m) => m.PdfRenderNode)],
  ["file_extract", () => import("./file-extract").then((m) => m.FileExtractNode)],
]);

const nodeCache = new Map<string, DypaiNodeDefinition>();

export const resolveNode = async (nodeType: string): Promise<DypaiNodeDefinition | undefined> => {
  if (nodeCache.has(nodeType)) return nodeCache.get(nodeType);
  const loader = NODE_REGISTRY.get(nodeType);
  if (!loader) return undefined;

  const nodeImpl = await loader();
  if (!nodeImpl?.run) {
    throw new Error(`Node "${nodeType}" loaded but has no run() method.`);
  }

  nodeCache.set(nodeType, nodeImpl);
  return nodeImpl;
};

export const clearNodeCache = () => {
  nodeCache.clear();
};

export const getAllResolvedNodes = async (): Promise<Map<string, DypaiNodeDefinition>> => {
  const nodes = new Map<string, DypaiNodeDefinition>();
  for (const [nodeType] of NODE_REGISTRY) {
    const resolved = await resolveNode(nodeType);
    if (resolved) nodes.set(nodeType, resolved);
  }
  return nodes;
};
