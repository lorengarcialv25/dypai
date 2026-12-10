/**
 * In-app documentation catalog for all DYPAI workflow nodes.
 *
 * Keyed by node `type` (same as registry.ts).
 * metadata.ts merges this into the catalog response so the frontend
 * can render tooltips, help panels, and the node library sidebar.
 */

import type { NodeOutputSchema } from "./jsonSchema";
import type { DypaiNodeDefinition, NodeDocEntry } from "./types";

export const NODE_DOCS: Record<string, NodeDocEntry> = {
  // ═══════════════════════════════════════════════════════════════════
  //  AI
  // ═══════════════════════════════════════════════════════════════════

  image_generation: {
    summary:
      "Generates an image with managed AI (DYPAI) from a text prompt and saves it to your storage.",
    when_to_use: [
      "Create illustrations, backgrounds, hero images, mockups, or visual assets from a description.",
      "Produce images inside a workflow to use in emails, pages, or API responses.",
      "Generate on-brand visuals without managing your own image provider API key.",
    ],
    output:
      "An object with the signed URL of the uploaded image (url), file_id, storage_path, mime_type, size_bytes, the model used, and managed_ai_billing (AI Credits charged).",
    example: {
      title: "Landing page hero background",
      description:
        'prompt: "Minimal abstract gradient background, soft blue and violet, lots of negative space"; aspect_ratio: "16:9"; size: "large". The node returns a URL you can pass to a Set Fields or HTTP Response node.',
    },
    tips: [
      "Use 16:9 for banners/hero images, 1:1 for avatars/thumbnails, 9:16 for mobile/stories.",
      "This node consumes AI Credits from the plan, just like the managed AI Agent node.",
      "The image model is managed by the platform — you don't pick it; just describe what you want.",
    ],
    related: ["dypai_storage", "agent"],
  },

  audio_transcription: {
    summary:
      "Transcribe audio to text with DYPAI Managed AI. No provider API key required; consumes AI Credits.",
    when_to_use: [
      "Turn WhatsApp/Telegram voice notes into text inside a workflow.",
      "Transcribe meeting clips or support call recordings stored in DYPAI Storage.",
      "Need speech-to-text without configuring ElevenLabs or OpenAI credentials.",
    ],
    output:
      "An object with text, optional language_code and duration_seconds, provider/model ids, and managed_ai_billing (AI Credits charged).",
    example: {
      title: "Voice note → ticket",
      description:
        "WhatsApp trigger receives an audio message → Audio Transcription → Agent summarizes → insert row in tickets.",
    },
    tips: [
      "Pass language_code (e.g. es) when you know the language — especially for Spanish mixed with English terms.",
      "Prefer file_path/file_id from Storage over base64 for larger clips. Max size is configured by the platform (default 12 MB).",
      "For diarization, speaker labels or ElevenLabs-only features, use ElevenLabs → Speech to Text with your own API key instead.",
    ],
    related: ["elevenlabs", "dypai_storage", "agent", "whatsapp_trigger", "telegram_trigger"],
  },

  elevenlabs: {
    summary:
      "Generate and transform speech with your ElevenLabs API key. Generated audio is uploaded to DYPAI Storage.",
    when_to_use: [
      "Turn translated or generated text into downloadable voiceovers (TTS).",
      "Transcribe uploaded audio with Speech to Text when you already use ElevenLabs (Scribe).",
      "Change the voice of an existing clip (speech-to-speech) or manage / clone voices.",
    ],
    output:
      "TTS and speech-to-speech return storage metadata (url, file_id, storage_path, mime_type, size_bytes, voice_id, model_id). Speech-to-text returns transcript JSON (text, words, …). Voice ops return voice lists or voice_id.",
    example: {
      title: "Translate then narrate",
      description:
        "Agent translates text → ElevenLabs text_to_speech with voice_id from list_voices → store signed URL in your DB for the client to download.",
    },
    tips: [
      "BYO API key: configure voices (and clones) in the ElevenLabs dashboard, then use voice_id here. Run list_voices to discover IDs.",
      "Generated audio always goes to Storage (not returned as base64). Keep clips under 10 MB per request.",
      "delete_voice requires confirm:true and is irreversible. Only clone voices you have rights and consent to use.",
      "Prefer Multilingual v2 for quality narration; Flash/Turbo for lower latency. Character limits depend on the model.",
      "For zero-credential managed transcription with AI Credits, use Audio Transcription instead.",
    ],
    related: ["audio_transcription", "agent", "dypai_storage", "file_extract"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  TRIGGERS
  // ═══════════════════════════════════════════════════════════════════

  webhook_trigger: {
    summary:
      "Starts a workflow when an external service sends an HTTP POST request.",
    when_to_use: [
      "Receive data from any external service (Stripe events, GitHub pushes, custom apps).",
      "Expose a URL that third-party platforms can call to trigger your workflow.",
      "Accept form submissions or IoT device payloads.",
    ],
    output:
      "The HTTP request body (body_only mode) or the full request including headers, method, and webhook name (full mode).",
    example: {
      title: "Stripe payment webhook",
      description:
        'Configure auth_mode = "hmac" with your Stripe webhook secret. When Stripe sends a payment.completed event, the node validates the signature and passes the event body to the next node.',
    },
    tips: [
      "Use HMAC authentication for production webhooks — it verifies the sender is legitimate.",
      'Use "Full Request" output mode when you need to inspect headers (e.g., to check X-Request-ID).',
      "Your webhook URL is: /api/v0/webhooks/<name> — register it in Settings → Webhooks.",
    ],
    related: ["telegram_trigger", "schedule_trigger", "http_request"],
  },

  telegram_trigger: {
    summary:
      "Starts a workflow when a Telegram bot receives a message or event.",
    when_to_use: [
      "Build a Telegram chatbot that responds to user messages.",
      "Automate actions when users send commands to your bot.",
      "Process media (photos, documents) sent via Telegram.",
    ],
    output:
      "The full Telegram update object including message text, sender info, chat ID, and any media metadata.",
    example: {
      title: "Customer support bot",
      description:
        "Set up a Telegram trigger that listens for messages, routes them through an AI Agent node for processing, and replies via the Telegram node.",
    },
    tips: [
      "You need a Telegram Bot Token from @BotFather before using this trigger.",
      "The trigger automatically registers/unregisters the webhook with Telegram when you activate/deactivate the workflow.",
      "Use the chat ID from the trigger output to send replies in the Telegram action node.",
    ],
    related: ["telegram", "agent", "webhook_trigger"],
  },

  schedule_trigger: {
    summary: "Starts a workflow on a time-based schedule (cron, interval, or daily).",
    when_to_use: [
      "Run a cleanup job every hour or at midnight.",
      "Send a daily report email at 9:00 AM.",
      "Poll an external API every 5 minutes for new data.",
    ],
    output:
      'An object with trigger metadata: fired_at timestamp, schedule type, generated cron expression, and timezone.',
    example: {
      title: "Daily sales report",
      description:
        'Set schedule_type = "daily", hour = 9, minute = 0, timezone = "Europe/Madrid". The workflow runs every morning and can query your database, format a report, and send it via email.',
    },
    tips: [
      "Use interval mode for frequent tasks (every N minutes) and daily mode for once-a-day jobs.",
      "Cron mode accepts standard cron expressions — use crontab.guru to build them.",
      "All times are in the timezone you specify (default: UTC).",
    ],
    related: ["email_smtp", "resend", "dypai_database"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  INTEGRATIONS — Communication
  // ═══════════════════════════════════════════════════════════════════

  telegram: {
    summary:
      "Send messages, photos, videos, documents, and locations through a Telegram bot.",
    when_to_use: [
      "Reply to users in a Telegram chatbot workflow.",
      "Send notifications or alerts to a Telegram group or channel.",
      "Deliver files, images, or location data via Telegram.",
    ],
    output:
      "The Telegram API response with message_id, chat info, and delivery status.",
    example: {
      title: "Send order confirmation",
      description:
        'After processing an order, use send_text_message with parse_mode = "HTML" to send a formatted confirmation with order details to the customer\'s chat.',
    },
    tips: [
      "Use the chat_id from a Telegram Trigger to reply to the same conversation.",
      "For rich formatting, set parse_mode to HTML and use <b>, <i>, <code> tags.",
      "To send to a channel, use the channel's @username or numeric ID as chat_id.",
    ],
    related: ["telegram_trigger", "whatsapp", "slack"],
  },

  dypai_mail: {
    summary:
      "Send email straight from DYPAI — no API keys, accounts, or domain setup required.",
    when_to_use: [
      "The default way to send any email (welcome, notifications, confirmations, alerts).",
      "When the user just wants emails to work without configuring an email provider.",
      "Prefer this over the Resend or Email (SMTP) nodes unless the user explicitly wants to send from their own email account.",
    ],
    output:
      "A response with the sent email's ID. Sending is subject to the plan's monthly email allowance.",
    example: {
      title: "Confirmation email after signup",
      description:
        "After a signup endpoint runs, send an HTML email to the new user. No credentials needed — just set To, Subject and the body.",
    },
    tips: [
      "Zero setup: the sender address is managed for you. You can set a display name (Sender Name) and a Reply-To.",
      "Use ${input.*} / ${nodes.*} placeholders in subject/HTML for dynamic values — no code step needed.",
      "For documents of record (invoices, receipts, contracts), attach the file via `attachments` so it travels with the email: either { storage: { bucket, path }, filename? } for a file in this project's storage (the output of a PDF step can be passed as `storage` directly) or { filename, content } with content base64. Remote URLs are not accepted. Max 10 attachments and 35 MB in total; for larger files, link to them in the body instead.",
      "Retries of the same run never send the same email twice.",
      "Counts against your plan's monthly email allowance. If you reach the limit, upgrade your plan or use the Resend node with your own account for unlimited sending.",
    ],
    related: ["resend", "email_smtp", "dypai_database", "dypai_storage"],
  },

  pdf_render: {
    summary:
      "Generate a PDF (invoice, receipt, certificate) from an HTML template and data, stored in a private bucket.",
    when_to_use: [
      "Documents of record built on the server: invoices, receipts, appointment certificates, reports.",
      "When the PDF must be identical for every client and not depend on the browser.",
      "Before emailing a document: pass the node output to the email attachments as { storage: { bucket, path } }.",
    ],
    output:
      "{ ok, bucket, path, filename, size_bytes, pages, sha256, reused } and signed_url (15 min) when signed_url=true.",
    example: {
      title: "Invoice PDF attached to an email",
      description:
        "Load the invoice rows, render them with an HTML template ({{cliente.nombre}}, {{#each lineas}}, {{money total}}) into the private bucket 'facturas', then send it with the managed email using the returned bucket/path.",
    },
    tips: [
      "The template is NOT a workflow template: ${...} is not resolved there. Put dynamic values in `data` (refs allowed) and read them with Handlebars {{...}}.",
      "Only {{a.b}}, #if, #unless, #each (arrays), #with and the helpers money, number, date, upper, eq are allowed; {{{ }}} and partials are rejected.",
      "Images must be listed in `assets` (bucket/path of this project) and referenced by name (src=\"logo.png\"); external URLs are rejected.",
      "Use `required` for fields that must exist (e.g. ['factura.numero']); use `document_key` (e.g. the invoice number) to get the same PDF back instead of a new one.",
      "The endpoint must authorize the caller before generating or sending a document.",
    ],
    related: ["dypai_mail", "dypai_storage", "dypai_database"],
  },

  resend: {
    summary:
      "Send transactional emails through the Resend API with tracking and tags.",
    when_to_use: [
      "Send welcome emails, password resets, or order confirmations.",
      "Deliver batch emails (up to 100 per request) for notifications.",
      "Track email delivery with tags and retrieve email status.",
    ],
    output:
      "The Resend API response with email ID and creation timestamp. For batch sends, an array of results.",
    example: {
      title: "Welcome email on signup",
      description:
        'After a webhook receives a user signup event, use send_email with an HTML body containing the user\'s name and a "Get Started" button.',
    },
    tips: [
      "Resend requires a verified domain — set up DNS records in your Resend dashboard first.",
      "Use tags like {name: 'campaign', value: 'welcome'} to track email performance.",
      "For transactional emails, Resend is simpler than SMTP. Use Email (SMTP) only if you need a self-hosted mail server.",
    ],
    related: ["email_smtp", "whatsapp", "slack"],
  },

  email_smtp: {
    summary:
      "Send emails via any SMTP server (Gmail, Outlook, self-hosted).",
    when_to_use: [
      "Send emails through your own mail server or Gmail/Outlook.",
      "When you need full control over SMTP settings and don't want a third-party API.",
      "Send internal emails within an organization's mail infrastructure.",
    ],
    output:
      "Success status with a generated message ID, sender, recipients, and subject.",
    example: {
      title: "Alert email via Gmail",
      description:
        'Configure SMTP credentials with host = "smtp.gmail.com", port = 587, and an App Password. Then send HTML alert emails when a workflow detects an anomaly.',
    },
    tips: [
      "For Gmail, you need an App Password (not your regular password) — enable 2FA first.",
      "Use port 587 for STARTTLS (most common) or port 465 for direct SSL.",
      'The "from" field supports display names: "DYPAI Alerts <alerts@yoursite.com>".',
      "Consider using Resend instead — it's easier to set up and has better deliverability.",
    ],
    related: ["resend", "slack", "whatsapp"],
  },

  gmail: {
    summary:
      "Search, read, and send messages from a Gmail mailbox through Google OAuth and the Gmail API.",
    when_to_use: [
      "Search a Gmail inbox with Gmail query syntax such as is:unread or from:user@example.com.",
      "Read the complete text/HTML body and attachment metadata of a Gmail message.",
      "Send mail from a connected Gmail account without configuring generic SMTP credentials.",
    ],
    output:
      "search_messages returns {messages, total, result_size_estimate, next_page_token}; get_message returns message fields including text, html and attachments; send_email returns {id, thread_id, label_ids}.",
    example: {
      title: "Find an unread email and read it",
      description:
        'Run search_messages with query = "is:unread". Pass ${nodes.search_inbox.messages[0].id} to get_message.message_id, then read ${nodes.read_message.text}.',
    },
    tips: [
      "Use Gmail search syntax in query; label_ids accepts comma-separated Gmail label IDs such as INBOX,UNREAD.",
      "search_messages returns messages[]; it does not return the first message directly at the root.",
      "Use Email (SMTP) for a generic mail server and Gmail when Gmail OAuth search/read access is required.",
    ],
    related: ["email_smtp", "email_imap", "dypai_mail", "google_drive"],
  },

  whatsapp: {
    summary:
      "Send messages, templates, media, and locations via WhatsApp Business API.",
    when_to_use: [
      "Send transactional notifications (order updates, appointment reminders) via WhatsApp.",
      "Deliver template messages for marketing or customer engagement.",
      "Send images, documents, or location pins to customers on WhatsApp.",
    ],
    output:
      "Message ID, delivery status, and the WhatsApp API response.",
    example: {
      title: "Order shipping notification",
      description:
        'Use send_template with template_name = "order_shipped" and pass tracking number and delivery date as template components.',
    },
    tips: [
      "WhatsApp requires pre-approved templates for business-initiated messages. Free-form text only works within 24h of user's last message.",
      "Phone numbers must include country code without + (e.g., 34612345678 for Spain).",
      "You need a Meta Business account and a WhatsApp Business API phone number ID.",
      "Media URLs must be publicly accessible for WhatsApp to download them.",
    ],
    related: ["telegram", "resend", "slack"],
  },

  whatsapp_trigger: {
    summary:
      "Receive WhatsApp Cloud API webhook events and normalize inbound messages/statuses.",
    when_to_use: [
      "Start a workflow when a customer sends a WhatsApp message.",
      "Normalize Meta WhatsApp webhook payloads before routing them to business logic or an agent.",
      "React to delivery/read status webhooks from Meta.",
    ],
    output:
      "Normalized event fields such as from, body, message_id, phone_number_id, statuses, and raw Meta payload.",
    example: {
      title: "Inbound WhatsApp echo",
      description:
        "Use whatsapp_trigger to read the inbound message, then call whatsapp.send_text to reply inside the open customer-service window.",
    },
    tips: [
      "MVP setup is manual: configure the DYPAI webhook URL in Meta Developers.",
      "Use the endpoint webhook secret as Meta's Verify Token.",
      "Free-form replies are intended for conversations opened by a customer message; use templates for business-initiated outbound messages.",
    ],
    related: ["whatsapp", "telegram_trigger", "twilio_trigger"],
  },

  slack: {
    summary:
      "Send messages, manage channels, look up users, and add reactions in Slack.",
    when_to_use: [
      "Post automated notifications to a Slack channel (deploys, alerts, reports).",
      "Build Slack-based approval workflows with threaded replies.",
      "Look up channel or user info, search messages, or manage reactions.",
    ],
    output:
      "Varies by operation — message timestamps, channel info, user profiles, or confirmation.",
    example: {
      title: "Deploy notification",
      description:
        'Use send_message to post to #deployments with Block Kit formatting. Include build version, environment, and a link to the PR. Add a checkmark reaction to the message when the deploy succeeds.',
    },
    tips: [
      "Use the channel ID (C01ABC...) instead of #name for reliability — channel names can change.",
      "Thread replies by passing the parent message's timestamp (ts) in thread_ts.",
      "Your Slack bot needs the right scopes: chat:write, channels:read, users:read, reactions:write, etc.",
      "Block Kit (blocks parameter) allows rich layouts — use Slack's Block Kit Builder to design them.",
    ],
    related: ["telegram", "resend", "whatsapp"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  INTEGRATIONS — Data & APIs
  // ═══════════════════════════════════════════════════════════════════

  stripe: {
    summary:
      "Manage Stripe payments: create customers, charges, subscriptions, and more.",
    when_to_use: [
      "Create or retrieve Stripe customers in a signup workflow.",
      "Process payment intents for checkout flows.",
      "Manage subscriptions, refunds, or payment methods programmatically.",
    ],
    output:
      "The Stripe API response object (customer, payment intent, charge, etc.) with all standard Stripe fields.",
    example: {
      title: "Checkout flow",
      description:
        "Create a customer with email and name, then create a payment intent with amount, currency, and the customer ID. Return the client_secret for frontend Stripe.js confirmation.",
    },
    tips: [
      "Use test mode keys (sk_test_...) during development — switch to live keys for production.",
      "All amounts are in the smallest currency unit (e.g., cents for USD, so $10.00 = 1000).",
      "Pair with a Webhook Trigger node to receive Stripe events (payment_intent.succeeded, etc.).",
    ],
    related: ["webhook_trigger", "http_request", "dypai_database"],
  },

  trello: {
    summary:
      "Manage Trello boards, lists, cards, labels, checklists, comments, and attachments.",
    when_to_use: [
      "Create cards from form submissions or webhook data.",
      "Sync tasks between your app and Trello boards.",
      "Add comments, labels, or checklists to cards programmatically.",
      "List boards and cards for dashboards or integrations.",
    ],
    output:
      "Depends on operation: created/updated object, list of items (boards, cards, lists, etc.), or confirmation.",
    example: {
      title: "Create card from webhook",
      description:
        "A Webhook Trigger receives form data. Use resource=card, operation=card_create with list_id and card_name from the input. Add labels and description from the payload.",
    },
    tips: [
      "Get API Key and Token from https://trello.com/power-ups/admin — authorize once to get the token.",
      "Board/List IDs can be extracted from Trello URLs: trello.com/b/{boardId}/... or from the API responses.",
      "For card_create, you can pass idLabels as comma-separated label IDs from the board.",
      "Attachments by URL only — Trello does not support file upload via API for basic plans.",
    ],
    related: ["webhook_trigger", "set_fields", "slack", "google_sheets"],
  },

  google_sheets: {
    summary:
      "Read, write, update, and manage Google Sheets spreadsheets.",
    when_to_use: [
      "Use a Google Sheet as a simple database for form submissions or logs.",
      "Read configuration data stored in a spreadsheet.",
      "Export or sync data between your database and Google Sheets.",
    ],
    output:
      "Read: array of row objects (with headers as keys). Write: updated range and cell count. Info: spreadsheet metadata with sheet names.",
    example: {
      title: "Form submissions to spreadsheet",
      description:
        "A Webhook Trigger receives form data, Set Fields maps it to columns, then append_rows adds a new row to your Google Sheet with name, email, and message.",
    },
    tips: [
      "The spreadsheet_id is in the URL: docs.google.com/spreadsheets/d/<THIS_PART>/edit",
      "Enable 'Use header row' to get objects with column names as keys instead of raw arrays.",
      "For Service Account auth, share the spreadsheet with the service account email.",
      "Range uses A1 notation: 'Sheet1!A1:Z1000' or just 'A1:C50' for the active sheet.",
    ],
    related: ["dypai_database", "set_fields", "http_request"],
  },

  google_drive: {
    summary:
      "List, upload, download, and export files from Google Drive through Google OAuth.",
    when_to_use: [
      "Search or list files in My Drive, a folder, or a shared drive.",
      "Upload generated or received base64 file content to Google Drive.",
      "Download regular files or export Google Docs, Sheets, and Slides to Office formats.",
    ],
    output:
      "list_files returns {files, total, next_page_token}; upload_file returns file metadata; download_file returns metadata plus content_base64 and the downloaded/exported MIME type.",
    example: {
      title: "Find and download a Drive document",
      description:
        'Run list_files with query = "name contains \'invoice\'". Pass ${nodes.list_drive_files.files[0].id} to download_file.file_id and use ${nodes.download_file.content_base64}.',
    },
    tips: [
      "upload_file accepts base64 content (optionally with a data:...;base64, prefix), with a 10 MB limit.",
      "Google Workspace files are exported automatically to DOCX/XLSX/PPTX unless export_mime_type is provided.",
      "list_files returns files[]; use files[0].id or iterate the array before downloading.",
    ],
    related: ["google_docs", "google_sheets", "dypai_storage", "gmail"],
  },

  // postgresql: deshabilitado temporalmente (ver registry.ts)

  dypai_database: {
    summary:
      "Query and modify your project's built-in database with two canonical operations: query for SQL reads/custom statements, and mutation for structured insert/update/delete/upsert writes.",
    when_to_use: [
      "Read or write data to your project's own database tables.",
      "Build CRUD API endpoints backed by your project database.",
      "Run joins, filters, aggregations, and reports with SQL queries.",
      "Use structured mutations when the endpoint should insert, update, delete, or upsert rows.",
    ],
    output:
      "Query returns the SQL result rows. Mutation returns the affected rows from the configured insert/update/delete/upsert.",
    example: {
      title: "User list endpoint",
      description:
        'Use operation = "query" with query = "SELECT * FROM public.users WHERE active = true ORDER BY created_at DESC LIMIT 50" to return the 50 most recent active users.',
    },
    tips: [
      "For reads and reports, use operation='query' and write explicit SQL in the query field.",
      "For writes, use operation='mutation', set table, and provide exactly one of insert, update, or delete.",
      "Use insert plus on_conflict for upsert-style create-or-update flows.",
      "Always include where for update and delete mutations.",
      "Map mutation payloads explicitly from input, previous nodes, or vars, for example ${input}, ${nodes.normalize_user}, ${vars.payload}, or field-by-field objects.",
      "Use params with query when user-provided values should be bound safely instead of interpolated into SQL.",
    ],
    related: ["http_request", "filter", "set_fields"],
  },

  dypai_auth: {
    summary:
      "Manage project Better Auth accounts. create_user creates a password login atomically without public signup or internal HTTP calls.",
    when_to_use: [
      "Create an account from an admin-only Flow with create_user; requires the caller's current manage_users permission.",
      "Read the current user or another account, change metadata/roles, or ban/unban accounts.",
    ],
    output:
      "create_user returns { id, user_id, email, name, role, created, replayed }. Other operations return the user profile and metadata. IDs are TEXT, not necessarily UUIDs.",
    example: {
      title: "Administrative account creation for a private app",
      description:
        "Use create_user with email, password, name, role='viewer' fixed by the backend, and a stable idempotency_key. Restrict the endpoint to authenticated admins. Reuse the key on retry; no existing account is adopted by email.",
    },
    tips: [
      "Requires the deployed create_user capability and the project auth_provisioning_requests migration. Check the runtime catalog first.",
      "Keep passwords transient, pass them as input references, and never put them in source or recovery records.",
      "create_user commits Auth user and credential together. Business profile/link steps need their own server-side reconciliation; do not delete arbitrary users in a browser catch handler.",
      "A replay returns created=false and replayed=true with the original ID. Neither flag alone authorizes deleting an account as compensation.",
      "update_app_metadata supports role only. Store business plans/limits in dedicated tables or user_metadata as appropriate.",
      "user_metadata merges keys; assign_role updates auth.user.role. Operational roles and record assignments are separate business data.",
      "Use current_user_id as TEXT. Apply record-level permissions in every backend read and mutation.",
    ],
    related: ["dypai_database"],
  },

  dypai_storage: {
    summary:
      "Upload, download, read, list, and delete files in your project's storage bucket. Prefer storage.* helpers in Flow over raw dypai_storage.",
    when_to_use: [
      "Store user-uploaded files (images, PDFs, documents) from an API endpoint.",
      "Generate signed URLs for private file access.",
      "Read file content (base64) to use in the same workflow — e.g. attach to an email.",
      "Delete files after a db lookup confirms ownership.",
    ],
    output:
      "Upload with content or confirm=true: { status, file_id, filename, file_path, storage_path, size, mime_type, entity_id }. Upload prepare/client_upload=true without content: { response: { status:'pending', upload_url, method, headers, filename, file_path, storage_path, expires_in } }. Download: { signed_url, expires_in, expires_minutes }. Read: { content (base64), content_type, size, filename }. List/Delete: storage object rows from storage.objects.",
    example: {
      title: "Upload with storage.upload + metadata insert",
      description:
        "Declare .input({ file_path: s.string() }) and use storage.upload({ bucket, path: ref.input(\"file_path\") }) in Flow, then db.insert for your metadata table. Upload requires an explicit path (the endpoint is rejected when saved without it). SDK upload protocol fields (content_type, size_bytes, confirm, client_upload, storage_path) are merged from the HTTP body when not wired in the flow.",
    },
    tips: [
      "Prefer storage.upload / storage.download / storage.signedUrl / storage.delete / storage.read from @dypai-ai/flow — they map to dypai.storage.* capabilities with correct operation and field names.",
      "Upload: storage.upload({ bucket, path: ref.input(\"file_path\") }) + db.insert for metadata. List attachments via db.query on your table, not storage.list.",
      "Download/delete: db.query with user_id filter first, then storage.download or storage.delete with path from lookup.",
      "Delete order: lookup (ownership) → storage.delete (R2) → db DELETE. If R2 fails, the DB row may remain until retry (v2: compensation).",
      "A minimal upload flow needs bucket + an explicit path (file_path); the other upload metadata is inherited from endpoint input when params are unset.",
      "For signed client uploads, omit content; the node returns response.upload_url. Call again with confirm=true and storage_path after the browser upload.",
      "In frontend code, dypai.api.upload defaults operation:'upload' in params. Store data.storage_path (fallback data.file_path for legacy).",
      "Use storage.read (not download) when you need file bytes in the workflow, e.g. email attachments.",
      "Multiplex endpoints: operation = ref.input('operation') still works; SDK sets operation per call.",
      "File paths use slash folders: 'invoices/2026/inv-001.pdf'. Match bucket name in endpoint slug when helpful: storage_{bucket}.",
    ],
    related: ["dypai_database", "resend", "http_request"],
  },

  http_request: {
    summary:
      "Make HTTP requests to any external API with full control over method, headers, body, auth, and pagination.",
    when_to_use: [
      "Call any REST API that doesn't have a dedicated node (e.g., GitHub, Notion, Airtable).",
      "Download JSON data from a public API.",
      "Send webhooks or POST data to external services.",
      "Paginate through large API responses automatically.",
    ],
    output:
      'Simple: response body (JSON or text). Full response mode: {status_code, status_text, ok, headers, body}. Paginated: {items, total_items, pages_fetched}.',
    example: {
      title: "Fetch GitHub repos",
      description:
        'Set method = "GET", url = "https://api.github.com/users/{username}/repos", auth_type = "bearer" with a GitHub token. Enable pagination with next_url mode for users with many repos.',
    },
    tips: [
      'Enable "Never Error" to handle non-2xx responses in your workflow instead of stopping execution.',
      "Use pagination_mode = 'next_url' for APIs with cursor-based pagination and 'offset' for page-number APIs.",
      "Set timeout_ms higher (60000+) for slow APIs. Default is 30 seconds.",
      "For recurring API calls with the same token, store credentials and use auth_type = 'credential'.",
    ],
    related: ["webhook_trigger", "set_fields", "filter"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  AI
  // ═══════════════════════════════════════════════════════════════════

  agent: {
    summary:
      "Process text with an AI model (OpenAI GPT, Anthropic Claude, or Google Gemini).",
    when_to_use: [
      "Classify, summarize, or extract data from text input.",
      "Generate natural language responses for chatbot workflows.",
      "Analyze incoming data and make decisions (e.g., sentiment analysis, intent detection).",
      "Transform unstructured data into structured JSON.",
    ],
    output:
      "An object with: content (the AI response text), messages (full conversation array), and usage (token counts: prompt, completion, total).",
    example: {
      title: "Classify support tickets",
      description:
        'Set system_prompt = "You are a support ticket classifier. Respond with JSON: {category, priority, summary}." Pass the ticket text as prompt. Use temperature = 0 for consistent classification.',
    },
    tips: [
      "Use temperature = 0 for deterministic tasks (classification, extraction) and 0.7+ for creative tasks.",
      "Include output format instructions in the system_prompt for structured responses.",
      "Temporal context is injected automatically by default (inject_temporal_context=true) so agents know today's date without frontend changes.",
      "OpenRouter server tools (web_search, datetime, web_fetch, image_generation) are available only on DYPAI Managed via the server_tools parameter.",
      "For web_search you can pick the engine (web_search_engine: auto/native/exa/firecrawl/parallel/perplexity) — use exa or perplexity for market/competitor research — and cap results with web_search_max_results (1-25).",
      "GPT-4o is best for complex reasoning, Claude for long documents, Gemini for multimodal tasks.",
      "Monitor token usage in the output to track costs — each provider charges per token.",
    ],
    related: ["set_fields", "logic", "http_request"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  LOGIC & TRANSFORM
  // ═══════════════════════════════════════════════════════════════════

  logic: {
    summary:
      "Add conditional branching (if/else, switch) or return a custom response from the workflow.",
    when_to_use: [
      "Route data to different paths based on conditions (e.g., if amount > 100, apply discount).",
      "Build switch/case logic for multi-path workflows.",
      "Return a custom JSON response from your API endpoint.",
    ],
    output:
      "The branch result: which path was taken and the evaluated condition. For return_response: the custom JSON response.",
    example: {
      title: "Route by user role",
      description:
        'Use mode = "switch", switch_on = "${role}". Add cases for "admin" → full access path, "user" → limited path, default → reject path.',
    },
    tips: [
      "Expressions support JavaScript: ${amount} > 100 && ${status} === 'active'.",
      "Use the visual builder for simple conditions — switch to expression mode for complex logic.",
      "return_response ends the workflow and sends your custom JSON as the API response.",
      "Combine with Filter node: Logic routes between paths, Filter removes items from arrays.",
    ],
    related: ["filter", "set_fields", "merge"],
  },

  set_fields: {
    summary:
      "Add, rename, remove, or keep specific fields in your data. Transform objects before passing them to the next node.",
    when_to_use: [
      "Map incoming webhook fields to the format your database expects.",
      "Remove sensitive fields (passwords, tokens) before returning an API response.",
      "Rename API response keys to match your schema.",
      "Extract only the fields you need from a large object.",
    ],
    output:
      "The modified object with fields added, renamed, removed, or filtered.",
    example: {
      title: "Map webhook to database columns",
      description:
        'Use operation = "set" to map: first_name → name, email_address → email, and add a created_at timestamp field.',
    },
    tips: [
      "operation is required. Use operation='compose' to build a fresh response object such as { appointments: [...] }; use operation='set' to add fields to upstream input.",
      "Dot notation creates nested objects: setting 'user.address.city' = 'Madrid' creates {user: {address: {city: 'Madrid'}}}.",
      "Use 'keep' to whitelist fields — easier than removing many fields individually.",
      "The 'merge' operation does a deep merge — useful for combining partial updates.",
      "When input is an array, the operation applies to every item automatically.",
    ],
    related: ["filter", "merge", "logic"],
  },

  filter: {
    summary:
      "Filter an array of items by conditions or a JavaScript expression.",
    when_to_use: [
      "Remove inactive users from a list before sending emails.",
      "Keep only orders above a certain amount.",
      "Search through results using contains, starts_with, or regex-like matching.",
    ],
    output:
      "The filtered array. Enable return_discarded to also get the items that were removed.",
    example: {
      title: "Filter active premium users",
      description:
        'Use conditions mode with combine = "all": status equals "active" AND plan equals "premium". Set limit = 100 to cap results.',
    },
    tips: [
      "Expression mode is powerful: 'item.age >= 18 && item.country === \"ES\"' — you have full JavaScript.",
      'Enable "Return Discarded" to get both matching and non-matching items — useful for split processing.',
      "Available operators: eq, neq, gt, gte, lt, lte, contains, not_contains, starts_with, ends_with, is_empty, exists.",
      "Filter works on arrays. For conditional routing (if/else), use the Logic node instead.",
    ],
    related: ["logic", "set_fields", "foreach"],
  },

  merge: {
    summary:
      "Combine data from two sources: append arrays, join by key, zip by index, or deep merge objects.",
    when_to_use: [
      "Combine results from two parallel API calls.",
      "Join users with their orders by user_id (like a SQL JOIN).",
      "Merge partial configuration objects into one.",
    ],
    output:
      "Append: concatenated array. Join: matched items merged. Zip: paired items by index. Object merge: deep-merged object.",
    example: {
      title: "Enrich users with order data",
      description:
        'Use operation = "join", join_key_a = "id" (users), join_key_b = "user_id" (orders), join_type = "left" to get all users with their orders attached.',
    },
    tips: [
      "Use 'left' join to keep all items from source A even if there's no match in B.",
      "Append is simple concatenation — great for combining paginated results.",
      "Object merge with merge_priority = 'b_wins' means source B values overwrite A on conflict.",
      "Zip pairs items by position — useful when two APIs return related data in the same order.",
    ],
    related: ["set_fields", "filter", "foreach"],
  },

  foreach: {
    summary:
      "Loop over an array: iterate with metadata, transform items, generate number ranges, or split into batches.",
    when_to_use: [
      "Process each item in a list (e.g., send an email to each user).",
      "Transform every item in an array (map operation).",
      "Generate a sequence of numbers for pagination or IDs.",
      "Split a large array into smaller batches for rate-limited APIs.",
    ],
    output:
      "ForEach: items with index/is_first/is_last metadata. Map: transformed items. Range: number array. Batch: array of chunked arrays.",
    example: {
      title: "Send personalized emails",
      description:
        'Use operation = "foreach" on your users array. Each iteration outputs {item, index, is_first, is_last}. Feed item.email and item.name into a Resend node to send personalized emails.',
    },
    tips: [
      "The safety limit defaults to 1000 items — increase it for bulk operations (max 10,000).",
      'Map expressions support "item" and "index": e.g., \'{ ...item, rank: index + 1 }\'.',
      "Use batch operation before calling rate-limited APIs — process one batch at a time with a Wait node between batches.",
      "Range with step = 0 throws an error (infinite loop protection). Use step = 1 for incrementing.",
    ],
    related: ["filter", "merge", "set_fields"],
  },

  javascript_code: {
    summary:
      "Execute custom JavaScript code with full access to workflow context, previous node outputs, and user data.",
    when_to_use: [
      "Apply complex business logic that visual nodes can't express — pricing rules, scoring, aggregation.",
      "Transform data structures in ways that Set Fields or Filter can't handle.",
      "Run calculations across multiple node outputs (access all previous results via ctx.nodes).",
      "Prototype or test logic quickly before building it as a dedicated workflow.",
    ],
    output:
      "Whatever your main() function returns — any JSON-serializable value (object, array, string, number, null).",
    example: {
      title: "Calculate order totals with tax",
      description:
        'Define main(data, { nodes, user, env }) that reads items from data, applies a tax rate from env.tax_rate, and returns { items, subtotal, tax, total }.',
    },
    tips: [
      "Recommended: main({ input, nodes, user, env }) — input is always the original HTTP request.",
      "Use input.field for request data (e.g. input.date). Use nodes.step_id for previous step outputs.",
      "Legacy data arg: explicit input_data OR previous node output — NOT the request when earlier steps ran.",
      "In .flow.ts prefer code((ctx) => ...) from @dypai-ai/flow — TypeScript validates ctx.input fields.",
      "Define a main(data, ctx) or main(ctx) function — ctx provides { input, nodes, user, env, db, http, dypai, storage, compress, now }.",
      "Access previous node outputs via ctx.nodes.node_id (e.g., ctx.nodes.get_orders).",
      "Use ctx.db.query('SELECT * FROM users WHERE id = $1', [id]) for database access — always use parameterized queries.",
      "For JSON/JSONB SQL parameters, pass objects or arrays directly (e.g., [payload, user.id]); the engine also accepts pre-stringified JSON containers.",
      "Use ctx.http.get('https://api.example.com/data') for external API calls — internal IPs are blocked for security.",
      "Use ctx.dypai.run('endpoint-name', { data }) to call other workflows in your project.",
      "For binary downloads pass { responseType: 'bytes' }: ctx.http.get(url, { responseType: 'bytes' }) returns the body as base64. Without it the body is decoded as text, which corrupts gzip, PDFs and images beyond recovery.",
      "Use await ctx.compress.gunzip(base64) to decompress gzip — returns text, or base64 with { as: 'bytes' }. Needed for reports that arrive compressed as content (Amazon SP-API sends them with compressionAlgorithm GZIP and no Content-Encoding header, so no HTTP client decompresses them for you).",
      "Decompression limits: 16 MB of output by default, up to 32 with { maxBytes }. Nested gzip is rejected. A response from ctx.http is capped before that, so plan for reports of a few MB, not hundreds.",
      "Use console.log() for debugging — output appears in workflow logs.",
      "Async/await is supported: your main() can be async.",
      "No access to process, fetch, Bun, require, or import — the sandbox is fully isolated for security.",
    ],
    related: ["set_fields", "filter", "logic", "foreach", "dypai_database"],
  },

  crypto: {
    summary:
      "Hash data, create HMAC signatures, encode/decode Base64, or generate random strings and UUIDs.",
    when_to_use: [
      "Hash passwords or sensitive data before storing.",
      "Generate HMAC signatures to sign API requests or verify webhooks.",
      "Encode/decode data to/from Base64.",
      "Generate unique IDs (UUID) or random tokens.",
    ],
    output:
      "Hash: {hash, algorithm}. HMAC: {hmac, algorithm}. Base64: {encoded} or {decoded}. Random: {random}. UUID: {uuid}.",
    example: {
      title: "Sign an API request",
      description:
        'Use operation = "hmac", algorithm = "sha256", value = request body string, secret = your API secret. Pass the resulting HMAC in the X-Signature header of an HTTP Request node.',
    },
    tips: [
      "SHA-256 is the recommended algorithm for most use cases. SHA-1 is legacy (used by some older APIs).",
      "MD5 should only be used for checksums — never for security purposes.",
      "Use 'hex' encoding for API signatures and 'base64' when the API expects Base64-encoded HMACs.",
      "The random generator is cryptographically secure — safe for tokens and secrets.",
    ],
    related: ["http_request", "webhook_trigger", "set_fields"],
  },

  // ═══════════════════════════════════════════════════════════════════
  //  UTILITY
  // ═══════════════════════════════════════════════════════════════════

  wait_delay: {
    summary:
      "Pause the workflow for a fixed duration or until a specific time.",
    when_to_use: [
      "Add a delay between API calls to respect rate limits.",
      "Wait before retrying a failed operation.",
      "Schedule a follow-up action at a specific time.",
    ],
    output:
      "The passthrough_data you provided (or previous node output) plus the actual waited time in milliseconds.",
    example: {
      title: "Rate-limited API calls",
      description:
        'Between batch API calls, use operation = "delay", duration = 2, unit = "s" to wait 2 seconds and avoid hitting rate limits.',
    },
    tips: [
      "Maximum wait is 5 minutes — for longer delays, use the Schedule Trigger node instead.",
      "Use 'until' mode to wait for a specific ISO timestamp (e.g., an appointment time).",
      "Data flows through unchanged — the wait just adds a pause between nodes.",
    ],
    related: ["foreach", "http_request", "schedule_trigger"],
  },

  datetime: {
    summary:
      "Format, parse, compare, and manipulate dates and times across timezones.",
    when_to_use: [
      "Get the current date/time in a specific timezone.",
      "Calculate deadlines: 'add 7 days to signup date'.",
      "Format dates for display: ISO → 'January 15, 2026'.",
      "Compare dates to check if a subscription has expired.",
    ],
    output:
      "Depends on operation: ISO string, formatted date, time difference, date components, or comparison booleans.",
    example: {
      title: "Check subscription expiry",
      description:
        'Use operation = "compare" with date = subscription_end and date_b = now. Check is_before to determine if the subscription has expired.',
    },
    tips: [
      "Always specify timezone for user-facing dates — 'UTC' is the default but rarely what users expect.",
      "The 'boundary' operation is great for reports: start_of_month / end_of_month for date ranges.",
      "Custom format tokens: YYYY (year), MM (month), DD (day), HH (hour), mm (minute), ss (second).",
      "Adding months handles overflow correctly: Jan 31 + 1 month = Feb 28 (not March 3).",
    ],
    related: ["wait_delay", "schedule_trigger", "set_fields"],
  },
};

function outputDescription(schema: NodeOutputSchema | undefined): string {
  if (!schema) return "The operation response documented by the node runtime.";
  if (schema.description) return schema.description;
  if (schema.type === "array") {
    const fields = Object.keys(schema.items?.properties ?? {});
    return fields.length > 0
      ? `An array of result objects. Known fields include: ${fields.join(", ")}.`
      : "An array of result rows; each row may contain provider-specific fields.";
  }
  const fields = Object.keys(schema.properties ?? {});
  return fields.length > 0
    ? `An operation-dependent result object. Known fields include: ${fields.join(", ")}.`
    : "An operation-dependent result object.";
}

function operationOptions(node: DypaiNodeDefinition): Array<{ value: string; label: string }> {
  const options = new Map<string, string>();
  for (const parameter of node.parameters ?? []) {
    if (parameter.name !== "operation" || parameter.type !== "options") continue;
    for (const option of parameter.options ?? []) {
      if (option.value == null) continue;
      const value = String(option.value);
      if (!options.has(value)) options.set(value, String(option.name || option.value));
    }
  }
  return [...options].map(([value, label]) => ({ value, label }));
}

/**
 * Explicit docs above carry product-specific guidance. This fallback guarantees
 * that every catalog node still ships useful, schema-backed documentation while
 * a richer entry is being written, instead of publishing a null help contract.
 */
export function getNodeDocumentation(
  nodeType: string,
  node: DypaiNodeDefinition,
  outputSchema: NodeOutputSchema | undefined,
): NodeDocEntry {
  const explicit = NODE_DOCS[nodeType];
  if (explicit) return explicit;

  const operations = operationOptions(node);
  const operationLabels = operations.slice(0, 12).map((operation) => operation.label);
  const first = operations[0];
  const credential = node.credentials?.type;
  const operationSummary = operationLabels.length > 0
    ? operationLabels.join(", ")
    : "the action described by its input schema";

  return {
    summary: node.description || `Run ${node.displayName || nodeType} operations in a workflow.`,
    when_to_use: [
      `Use ${node.displayName || nodeType} when a workflow needs this provider or service.`,
      `Choose it for one of its published operations: ${operationSummary}.`,
    ],
    output: outputDescription(outputSchema),
    example: {
      title: first
        ? `${node.displayName || nodeType}: ${first.label}`
        : `${node.displayName || nodeType} workflow step`,
      description: first
        ? `Set operation = "${first.value}" and provide the fields marked required by input_schema. Reuse only fields published in output_schema.`
        : "Provide the fields marked required by input_schema and reuse only fields published in output_schema.",
    },
    tips: [
      credential
        ? `Connect a ${credential} credential and pass its credential_id; never place the secret itself in workflow parameters.`
        : "Follow input_schema for required parameters and accepted values.",
      "Inspect the selected operation's schema before adding operation-specific fields.",
      "Use the published output_schema and agent_hints when referencing this step from a later node.",
    ],
  };
}
