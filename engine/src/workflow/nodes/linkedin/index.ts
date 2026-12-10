import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const LinkedInCredentials = defineCredentials({
  name: "linkedin",
  display_name: "LinkedIn",
  description: "Connect a LinkedIn account to publish posts.",
  logo_url: "https://static.dypai.es/icons/linkedin.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    // LinkedIn requires the app's own client ID/secret; there is no shared app.
    client_mode: "user",
    auth_url: "https://www.linkedin.com/oauth/v2/authorization",
    token_url: "https://www.linkedin.com/oauth/v2/accessToken",
    scopes: ["openid", "profile", "email", "w_member_social"],
  },
  schema_json: {
    properties: [
      {
        name: "organization_id",
        displayName: "Default Organization ID",
        type: "string",
        required: false,
        description: "Numeric company page ID, for posting as an organization instead of a person.",
        placeholder: "12345678",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const LINKEDIN_SPEC: ConnectorSpec = {
  name: "LinkedIn",
  baseUrl: "https://api.linkedin.com",
  auth: { type: "bearer", field: "access_token" },
  defaultHeaders: {
    "Content-Type": "application/json",
    // Without these the REST endpoints reject the request outright.
    "X-Restli-Protocol-Version": "2.0.0",
    "LinkedIn-Version": "202411",
  },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    const detail = b && typeof b === "object" ? (b.message || b.error_description || JSON.stringify(b)) : b;
    return `LinkedIn API error (${res.status}): ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

/** LinkedIn addresses authors as URNs: urn:li:person:ID or urn:li:organization:ID. */
export function toAuthorUrn(value: string, kind: "person" | "organization"): string {
  const v = String(value || "").trim();
  if (!v) throw new Error(`A ${kind} ID is required.`);
  return v.startsWith("urn:li:") ? v : `urn:li:${kind}:${v}`;
}

// ─── Node Definition ─────────────────────────────────────────────

export const LinkedInNode = defineNode({
  type: "linkedin",
  displayName: "LinkedIn",
  description: "Publish posts on LinkedIn as a person or a company page.",
  icon: "https://static.dypai.es/icons/linkedin.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/linkedin.png?v=20260812",
  color: "#0A66C2",
  version: "1.0.0",
  category: "Business",
  callableByAgent: true,

  credentials: { type: "linkedin", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Post", value: "post_create" },
        { name: "Delete Post", value: "post_delete" },
        { name: "Get My Profile", value: "profile_get" },
      ],
      default: "post_create",
      required: true,
    },
    {
      name: "post_as",
      displayName: "Post As",
      type: "options",
      options: [
        { name: "Me", value: "person" },
        { name: "Organization", value: "organization" },
      ],
      default: "person",
      required: true,
      displayOptions: { show: { operation: ["post_create"] } },
    },
    {
      name: "organization_id",
      displayName: "Organization ID",
      type: "string",
      required: false,
      description: "Numeric company page ID. Defaults to the one on the credential.",
      displayOptions: { show: { operation: ["post_create"], post_as: ["organization"] } },
    },
    {
      name: "text",
      displayName: "Text",
      type: "string",
      required: true,
      typeOptions: { rows: 6 },
      description: "Post body. LinkedIn allows up to 3000 characters.",
      displayOptions: { show: { operation: ["post_create"] } },
    },
    {
      name: "link",
      displayName: "Link",
      type: "string",
      required: false,
      validateType: "url",
      description: "URL to attach as an article card.",
      displayOptions: { show: { operation: ["post_create"] } },
    },
    {
      name: "link_title",
      displayName: "Link Title",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["post_create"] } },
    },
    {
      name: "visibility",
      displayName: "Visibility",
      type: "options",
      options: [
        { name: "Public", value: "PUBLIC" },
        { name: "Connections Only", value: "CONNECTIONS" },
      ],
      default: "PUBLIC",
      displayOptions: { show: { operation: ["post_create"] } },
    },
    {
      name: "post_urn",
      displayName: "Post URN",
      type: "string",
      required: true,
      placeholder: "urn:li:share:7123456789",
      displayOptions: { show: { operation: ["post_delete"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};
    if (!creds.access_token) {
      throw new Error("LinkedIn access token is missing. Reconnect the account.");
    }

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(LINKEDIN_SPEC, { method, path, body, query }, creds);

    switch (operation) {
      case "profile_get":
        // OpenID userinfo is the only profile endpoint available with the
        // basic scopes; the old /v2/me needs r_liteprofile, now restricted.
        return api("GET", "/v2/userinfo");

      case "post_create": {
        let author: string;
        if (i.post_as === "organization") {
          const orgId = i.organization_id || creds.organization_id;
          if (!orgId) {
            throw new Error("An organization ID is required to post as a company page.");
          }
          author = toAuthorUrn(orgId, "organization");
        } else {
          // The person URN is not in the credential, so it comes from userinfo.
          const me = await api("GET", "/v2/userinfo");
          if (!me?.sub) throw new Error("Could not resolve the LinkedIn member ID. Reconnect the account.");
          author = toAuthorUrn(me.sub, "person");
        }

        const body: any = {
          author,
          commentary: i.text,
          visibility: i.visibility || "PUBLIC",
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        };
        if (i.link) {
          body.content = {
            article: {
              source: i.link,
              ...(i.link_title ? { title: i.link_title } : {}),
            },
          };
        }

        const res = await api("POST", "/rest/posts", body);
        // The created URN comes back in a header, and the body is often empty.
        return { ok: true, id: res?.id, author };
      }

      case "post_delete":
        await api("DELETE", `/rest/posts/${encodeURIComponent(i.post_urn)}`);
        return { ok: true, urn: i.post_urn };

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "post_create" && typeof params.text === "string" && params.text.length > 3000) {
      issues.push({
        error: "invalid_parameter",
        detail: `LinkedIn posts are capped at 3000 characters; this one has ${params.text.length}.`,
      });
    }

    if (params.operation === "post_delete" && typeof params.post_urn === "string"
      && params.post_urn.trim() && !params.post_urn.startsWith("urn:li:")) {
      issues.push({
        error: "invalid_parameter",
        detail: "'post_urn' must be a full URN, e.g. urn:li:share:7123456789.",
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "LinkedIn rejected the token. Reconnect the account — LinkedIn tokens expire after 60 days.";
    if (msg.includes("403")) return "Missing permissions. Posting needs the w_member_social scope, and company posts need an admin role on the page.";
    if (msg.includes("422")) return "LinkedIn rejected the post content. Check the text and any attached link.";
    if (msg.includes("429")) return "LinkedIn rate limit reached. Retry later.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    post_as: input.post_as,
    text_length: typeof input.text === "string" ? input.text.length : undefined,
  }),
});
