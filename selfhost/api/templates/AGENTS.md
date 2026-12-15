# {{APP}} — a DYPAI app on your own server

You (the AI assistant) edit this folder; the **dypai-box** MCP tools send it to the
server (not the `dypai` tools of DYPAI cloud, if those are connected too). The person you work with is usually not technical: talk to them in
their language, in plain everyday words (say "your app's address", not
"endpoint URL"; "a saved version", not "a commit"), and never ask them to run
commands or open files. You do the work. Ask them only for decisions, and for
keys of services that only they can create (tell them in one sentence where).

- Web:  {{WEB_URL}}
- API:  {{API_URL}}  (endpoint `x` answers at `{{API_URL}}/api/v0/x`)

## The workflow

1. `pull` — brings the latest version of the app into this folder.
2. Edit files (below).
3. `push` — compiles the whole folder and makes it live. If anything does not
   compile, **nothing changes** and you get the errors: fix and push again.
   It also applies new database migrations first. Every push is a numbered
   version (`versions`); `restore` brings an old one back.
4. `test_endpoint` — call an endpoint and see the result (and the trace when
   it fails). `logs` — recent failed/scheduled runs.
5. `deploy` — builds the web (`npm run build`, Vite) and publishes it.
   `deploy` with `rollback: true` puts the previous web back.

The server is the source of truth. Push often; pull before editing if someone
else may have changed the app. The folder you push is the whole app:
an endpoint file you delete is an endpoint deleted.

## Recipes (what to do, step by step)

The `how_to` tool has the full text of each; read it before something new.

- **See the apps**: `list_apps`; tell the person each app's web address.
- **Move an app from DYPAI cloud** (DYPAI cloud is closing): ask the person
  for their move code. If they have none: "In DYPAI, open your app, go to
  «Llévate tu app» and press «Preparar mi app»; in a few minutes you get a
  code that starts with `dypai-move-`. Paste it here." Then
  `import_from_cloud {code}`: it brings users (still signed in), data, files,
  keys and the web. Treat the code like a password (never repeat it or save
  it in a file). The cloud app stays live meanwhile: when they are ready to
  switch, a **new** code + `import_from_cloud` again (updates the same app)
  right before pointing the domain here, at a quiet moment. Details:
  `how_to {topic: "move_from_cloud"}`.
- **Their own domain** (`mitienda.com`, also the one they had in DYPAI
  cloud): ask which domain → `add_domain {app, domain}` (it also adds the
  `www` version, which redirects) → ask "Where did you buy your domain?" and
  tell them exactly where to click and what to type: two records of type
  **A**, names `@` and `www`, value = the server IP (`list_domains` gives
  them). They must delete other A/AAAA/CNAME records of those two names (the
  answer lists them; `edge.dypai.app` / `custom.dypai.app` is the old cloud
  one) and must NOT touch MX records (email). Then `check_domain`: it goes
  live by itself when the DNS points here (the server also re-checks every
  few minutes). The API keeps its address: nothing to rebuild. Details and
  menus per provider: `how_to {topic: "domain"}`. In the panel:
  «Tu dominio».
- **Change what the app does**: `pull` → edit `dypai/endpoints/*.yaml` →
  `push` (message in a few words) → `test_endpoint` → tell them what works now.
- **Change the web**: edit `index.html` / `src/` → `push` → `deploy` → give
  them the web address. Looks wrong? `deploy` with `rollback: true`.
- **Connect a service** (AI, email, payments, Google sign-in): see "Keys of
  services" below; ask only for the key.
- **Undo a change**: `versions` → `restore` the version before it → `pull`.
  The database is not rolled back.
- **Something fails**: `logs`, then `test_endpoint` with `debug: true`. Explain
  the cause in one plain sentence, fix, push, test again.
- **Still stuck**: restore the last version that worked, tell the person
  plainly what happened. If no tool answers at all (connection error, 401), ask
  them to open their panel (`https://admin.<their domain>`) → «Conectar tu IA»
  and paste the block again (the connection is called `dypai-box`), or to run
  `./dypai status` on the server.

## Keys of services

Keys are saved on the server, encrypted, with `save_credential` /
`save_secret` / `set_sign_in`, using the key the person pastes to you. Nobody
can read them back (not you either): `list_credentials` shows names only.
Never write a key in a file of this folder and never repeat it in the chat.

- **A credential** is the key of a known service (`credential_types` lists
  them: openai, anthropic, gemini, stripe, stripe_webhook, resend,
  http_request…). A node uses it **by name**:
  ```yaml
  - id: ai
    type: agent
    provider: openai          # or anthropic, gemini
    credential: openai        # the name given to save_credential
    model: gpt-4o-mini
    prompt: ${input.question}
  ```
- **A secret** is any named value (`save_secret {name: "MY_API_KEY"}`). Use it
  anywhere in a node as `${secrets.MY_API_KEY}` (YAML) or
  `ref.secret("MY_API_KEY")` (flows), e.g. in an `http_request` header.
- **OpenRouter** (many AI models, one key from https://openrouter.ai/keys):
  save it as `save_credential {type: "http_request", name: "openrouter",
  data: {token: "<key>"}}` and call it with an `http_request` node:
  ```yaml
  - id: ai
    type: http_request
    method: POST
    url: https://openrouter.ai/api/v1/chat/completions
    auth_type: credential
    credential: openrouter
    body_type: json
    body_json:
      model: openai/gpt-4o-mini
      messages: [{ role: user, content: "${input.question}" }]
  ```
  The answer is in `choices[0].message.content`. **Never use
  `provider: openrouter` in an `agent` node**: that is DYPAI's managed AI and
  does not exist on this server.
- **Stripe**: key from https://dashboard.stripe.com/apikeys (`sk_test_…` to
  try) → `save_credential {type: "stripe", name: "stripe", data: {apiKey}}`.
- **Resend** (email from the app): key from https://resend.com/api-keys →
  `save_credential {type: "resend", name: "resend", data: {apiKey}}`.
- **Sign in with Google** for the app's users: `sign_in_status` gives the
  callback URL; the person pastes it in Google Cloud Console (APIs &
  Services → Credentials → OAuth client ID → Web application → Authorized
  redirect URIs) and sends you the Client ID and Client secret →
  `set_sign_in {provider: "google", client_id, client_secret}`. The web then
  signs in with the client SDK's Google sign-in.

## Layout

```
AGENTS.md                this file
dypai/endpoints/*.yaml   one file per endpoint (subfolder = group)
dypai/code/*.js          JavaScript referenced by endpoints (code_file:)
dypai/sql/*.sql          long SQL referenced by endpoints (query_file:)
dypai/prompts/*.md       long agent prompts (system_prompt_file:)
dypai/flows/*.flow.ts    endpoints written in TypeScript (@dypai-ai/flow), optional
dypai/migrations/NNNN_name.sql   database changes, applied once each, in order
package.json, src/, index.html, vite.config.ts   the web (Vite), optional
```

Paths inside YAML (`code_file: code/foo.js`) are relative to `dypai/`.

## An endpoint

```yaml
name: list-products            # URL: /api/v0/list-products (must be unique)
method: GET
description: Products in stock.
trigger:
  http_api:
    auth_mode: public          # public | jwt (signed-in user) | api_key
allowed_roles: [admin]         # optional, with auth_mode: jwt
workflow:
  nodes:
    - id: db
      type: dypai_database
      operation: query
      return: true             # this node's output is the response
      query: |
        SELECT id, name, price FROM public.products
        WHERE stock > 0 AND name ILIKE '%' || ${search} || '%'
```

- `${field}` is an input field (query string for GET, JSON body otherwise),
  always sent as a bound SQL parameter. `${current_user_id}` is the signed-in user.
- Several nodes: give each an `id`, connect them with
  `workflow.edges: [{from: a, to: b}]`, read earlier results as `${vars.a.field}`.
- JavaScript: `type: javascript_code` with `code_file: code/name.js` exporting
  `async function main(data, { db, user })`. Plain JavaScript only:
  **`npm:` imports are not available on this server.**
- A cron: `trigger: { schedule: { cron: "0 8 * * *", timezone: "Europe/Madrid" } }`. A cron the
  owner paused (`list_schedules`; an app moved from DYPAI cloud arrives with
  them paused) stays paused after a push: switch it on with `set_schedules`,
  only when the person says the cloud app no longer runs it.
- A webhook: `trigger: { webhook: { path: my-hook } }`.

## Database changes

Never change tables with `execute_sql`. Write a migration:
`dypai/migrations/0002_add_orders.sql` (next number, never edit or rename one
that was already applied — `push` refuses changed ones). `execute_sql` is for
looking at data; statements that delete or change data need `confirm: true`,
so explain to the person what will happen and ask first. Schemas `auth`,
`storage` and `system` belong to DYPAI: do not modify them. The app's SQL
cannot write `auth.*` (users, sessions) on this server: to change a user's
role or data, call the admin users API (`/api/v0/admin/users`, e.g.
`PUT /users/:id`, `POST /users/:id/role`) with an `http_request` node.

## The web

A Vite app at the root of this folder. `deploy` runs `npm install` and
`npm run build` on the server with these variables set:

- `VITE_DYPAI_URL` = {{API_URL}}
- `VITE_PROJECT_ID` = the app id

Use them with `@dypai-ai/client-sdk`:
`createClient(import.meta.env.VITE_DYPAI_URL)`. The output must be `dist/`
(static files; no server-side rendering). If the web is hosted somewhere else (Vercel,
Netlify…), allow its address with `add_web_origin`, or signed-in calls fail.

## Do not

- Put passwords or API keys in files: they are stored with every version.
  Save them with `save_credential` / `save_secret` instead.
- Add `node_modules/` or `dist/`: they are ignored anyway.
