import { defineCredentials } from "./types";
import { TelegramCredentials } from "./telegram/credentials";
import { OpenAICredentials, AnthropicCredentials, GeminiCredentials } from "./ai/credentials";
import { HttpRequestCredentials } from "./http-request";
import { SmtpCredentials } from "./email-smtp";
import { ResendCredentials } from "./resend";
import { WhatsAppCredentials } from "./whatsapp";
import { SlackCredentials } from "./slack";
import { GoogleSheetsCredentials } from "./google-sheets";
import { GoogleDriveCredentials } from "./google-drive";
import { GmailCredentials } from "./gmail";
import { GoogleCalendarCredentials } from "./google-calendar";
import { GoogleDocsCredentials } from "./google-docs";
import { SupabaseCredentials } from "./supabase";
import { MicrosoftOutlookCredentials } from "./microsoft-outlook";
import { MicrosoftExcelCredentials } from "./microsoft-excel";
import { PostgresCredentials } from "./postgresql";
import { TrelloCredentials } from "./trello";
import { ImapCredentials } from "./email-imap";
import { NotionCredentials } from "./notion";
import { TwilioCredentials } from "./twilio";
import { ElevenLabsCredentials } from "./elevenlabs/credentials";
import { MicrosoftOneDriveCredentials } from "./microsoft-onedrive";
import { MicrosoftTeamsCredentials } from "./microsoft-teams";
import { MicrosoftSharePointCredentials } from "./microsoft-sharepoint";
import { GoogleChatCredentials } from "./google-chat";
import { GoogleBigQueryCredentials } from "./google-bigquery";
import { YouTubeCredentials } from "./youtube";
import { MySqlCredentials } from "./mysql";
import { RedisCredentials } from "./redis";
import { NocoDbCredentials } from "./nocodb";
import { BaserowCredentials } from "./baserow";
import { JiraCredentials } from "./jira";
import { PipedriveCredentials } from "./pipedrive";
import { MondayCredentials } from "./monday";
import { SalesforceCredentials } from "./salesforce";
import { OdooCredentials } from "./odoo";
import { LinkedInCredentials } from "./linkedin";
import { WordPressCredentials } from "./wordpress";
import { MsSqlCredentials } from "./microsoft-sql";
import { MongoDbCredentials } from "./mongodb";

export const StripeCredentials = defineCredentials({
  name: "stripe",
  display_name: "Stripe API",
  description: "API secret key for making Stripe API calls.",
  logo_url: "https://static.dypai.es/icons/stripe.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "Secret Key",
        type: "string",
        required: true,
        description: "Your Stripe secret key (sk_...)",
        placeholder: "sk_test_...",
      }
    ]
  }
});

export const StripeWebhookCredentials = defineCredentials({
  name: "stripe_webhook",
  display_name: "Stripe Webhook",
  description: "Signing secret for verifying Stripe webhook signatures.",
  logo_url: "https://static.dypai.es/icons/stripe.svg",
  schema_json: {
    properties: [
      {
        name: "signingSecret",
        displayName: "Webhook Signing Secret",
        type: "string",
        required: true,
        description: "Your Stripe webhook signing secret (whsec_...)",
        placeholder: "whsec_...",
      }
    ]
  }
});

// ── Discord ──────────────────────────────────────────────────────
export const DiscordCredentials = defineCredentials({
  name: "discord",
  display_name: "Discord Bot Token",
  description: "Bot token for the Discord API.",
  logo_url: "https://static.dypai.es/icons/discord.svg",
  schema_json: {
    properties: [
      { name: "botToken", displayName: "Bot Token", type: "string", required: true, description: "Your Discord bot token.", placeholder: "MTIz..." },
    ],
  },
});

// ── SendGrid ─────────────────────────────────────────────────────
export const SendGridCredentials = defineCredentials({
  name: "sendgrid",
  display_name: "SendGrid (Twilio) API Key",
  description: "API key for SendGrid by Twilio — email and marketing services.",
  logo_url: "https://static.dypai.es/icons/sendgrid.svg",
  schema_json: {
    properties: [
      { name: "apiKey", displayName: "API Key", type: "string", required: true, description: "Your SendGrid API key.", placeholder: "SG...." },
    ],
  },
});

// ── GitHub ────────────────────────────────────────────────────────
export const GitHubCredentials = defineCredentials({
  name: "github",
  display_name: "GitHub Token",
  description: "Personal access token or fine-grained token for GitHub API.",
  logo_url: "https://static.dypai.es/icons/github_light.svg",
  schema_json: {
    properties: [
      { name: "token", displayName: "Personal Access Token", type: "string", required: true, description: "GitHub PAT (ghp_... or github_pat_...).", placeholder: "ghp_..." },
    ],
  },
});

// ── Linear ────────────────────────────────────────────────────────
export const LinearCredentials = defineCredentials({
  name: "linear",
  display_name: "Linear API Key",
  description: "API key for Linear project management.",
  logo_url: "https://static.dypai.es/icons/linear.svg",
  schema_json: {
    properties: [
      { name: "apiKey", displayName: "API Key", type: "string", required: true, description: "Your Linear API key.", placeholder: "lin_api_..." },
    ],
  },
});

// ── Calendly ──────────────────────────────────────────────────────
export const CalendlyCredentials = defineCredentials({
  name: "calendly",
  display_name: "Calendly Token",
  description: "Personal access token for Calendly API.",
  logo_url: "https://static.dypai.es/icons/calendly.svg",
  schema_json: {
    properties: [
      { name: "token", displayName: "Personal Access Token", type: "string", required: true, description: "Your Calendly personal access token.", placeholder: "eyJra..." },
    ],
  },
});

// ── ClickUp ───────────────────────────────────────────────────────
export const ClickUpCredentials = defineCredentials({
  name: "clickup",
  display_name: "ClickUp API Token",
  description: "Personal API token for ClickUp. Generate it in ClickUp → Settings → Apps.",
  logo_url: "https://static.dypai.es/icons/clickup.png?v=20260812",
  schema_json: {
    properties: [
      { name: "accessToken", displayName: "API Token", type: "string", required: true, description: "Your ClickUp personal API token.", placeholder: "pk_1234567_ABCDEF..." },
    ],
  },
});

// ── HubSpot ───────────────────────────────────────────────────────
export const HubSpotCredentials = defineCredentials({
  name: "hubspot",
  display_name: "HubSpot Access Token",
  description: "Private app access token for HubSpot CRM API.",
  logo_url: "https://static.dypai.es/icons/HubSpot.jpg",
  schema_json: {
    properties: [
      { name: "token", displayName: "Access Token", type: "string", required: true, description: "HubSpot private app access token.", placeholder: "pat-..." },
    ],
  },
});

// ── Shopify ───────────────────────────────────────────────────────
export const ShopifyCredentials = defineCredentials({
  name: "shopify",
  display_name: "Shopify Access Token",
  description: "Admin API access token for your Shopify store.",
  logo_url: "https://static.dypai.es/icons/shopify.svg",
  schema_json: {
    properties: [
      { name: "accessToken", displayName: "Access Token", type: "string", required: true, description: "Shopify Admin API access token.", placeholder: "shpat_..." },
    ],
  },
});

// ── Airtable ──────────────────────────────────────────────────────
export const AirtableCredentials = defineCredentials({
  name: "airtable",
  display_name: "Airtable Token",
  description: "Personal access token for Airtable API.",
  logo_url: "https://static.dypai.es/icons/Airtable.png",
  schema_json: {
    properties: [
      { name: "token", displayName: "Personal Access Token", type: "string", required: true, description: "Your Airtable personal access token.", placeholder: "pat..." },
    ],
  },
});

// ── Polar ─────────────────────────────────────────────────────────
export const PolarWebhookCredentials = defineCredentials({
  name: "polar_webhook",
  display_name: "Polar Webhook Secret",
  description: "Signing secret for validating incoming Polar webhook events (Standard Webhooks).",
  logo_url: "https://static.dypai.es/icons/polar_black.svg",
  schema_json: {
    properties: [
      {
        name: "secret",
        displayName: "Webhook Secret",
        type: "string",
        required: true,
        description: "The signing secret from your Polar webhook endpoint (whsec_... or base64 string).",
        placeholder: "whsec_...",
      },
    ],
  },
});

export const PolarCredentials = defineCredentials({
  name: "polar",
  display_name: "Polar API Token",
  description: "Access token for the Polar.sh API.",
  logo_url: "https://static.dypai.es/icons/polar_black.svg",
  schema_json: {
    properties: [
      {
        name: "apiKey",
        displayName: "Access Token",
        type: "string",
        required: true,
        description: "Your Polar access token.",
        placeholder: "polar_oat_...",
      },
    ],
  },
});

export const CREDENTIAL_REGISTRY = [
  MongoDbCredentials,
  MsSqlCredentials,
  WordPressCredentials,
  LinkedInCredentials,
  OdooCredentials,
  SalesforceCredentials,
  MondayCredentials,
  PipedriveCredentials,
  JiraCredentials,
  BaserowCredentials,
  NocoDbCredentials,
  RedisCredentials,
  MySqlCredentials,
  YouTubeCredentials,
  GoogleBigQueryCredentials,
  GoogleChatCredentials,
  MicrosoftSharePointCredentials,
  MicrosoftTeamsCredentials,
  MicrosoftOneDriveCredentials,
  TelegramCredentials,
  StripeCredentials,
  StripeWebhookCredentials,
  OpenAICredentials,
  AnthropicCredentials,
  GeminiCredentials,
  HttpRequestCredentials,
  SmtpCredentials,
  ResendCredentials,
  WhatsAppCredentials,
  SlackCredentials,
  GoogleSheetsCredentials,
  GoogleDriveCredentials,
  GmailCredentials,
  GoogleCalendarCredentials,
  GoogleDocsCredentials,
  SupabaseCredentials,
  MicrosoftOutlookCredentials,
  MicrosoftExcelCredentials,
  PostgresCredentials,
  TrelloCredentials,
  ImapCredentials,
  NotionCredentials,
  DiscordCredentials,
  SendGridCredentials,
  GitHubCredentials,
  LinearCredentials,
  CalendlyCredentials,
  ClickUpCredentials,
  HubSpotCredentials,
  ShopifyCredentials,
  AirtableCredentials,
  PolarCredentials,
  PolarWebhookCredentials,
  TwilioCredentials,
  ElevenLabsCredentials,
];
