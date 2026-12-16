# Listing in the Claude and ChatGPT directories

What a server built from this starter needs for the Claude connector
directory and the ChatGPT plugin directory, what the repo already does, and
what's left for each deployment. Rules as checked on 2026-12-16 against
OpenAI's [submission guide](https://developers.openai.com/plugins/deploy/submission)
and [plugin build guide](https://developers.openai.com/plugins/build/plugins),
and Anthropic's [submission guide](https://claude.com/docs/connectors/building/submission)
and [pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria).
Both change often, so check them again before you submit.

The company that owns the connected system submits the listing under its own
name. OpenAI doesn't accept unofficial connectors to someone else's service,
and a Claude listing belongs to the organization that submits it.

## For each deployment

1. Copy `listing/listing.json` and fill it in: names, descriptions, the four
   URLs, the logo, contacts. Replace `listing/assets/logo.svg`.
2. Write the test cases in `evals/<system>.json`. Mark 5 as
   `"listing": { "kind": "positive", ... }` and 3 as `"kind": "negative"`.
   They are the same cases the eval runs, so you can check them before a
   reviewer does.
3. Deploy, then check the server:

   ```bash
   MCP_KEY=<an MCP API key> npm run listing -- --check https://mcp.example.com/mcp
   ```

   It checks the 401 challenge, both OAuth metadata documents, the token
   endpoint, the OpenAI domain token, and each tool's name, title and hints.
   It writes `dist/listing/tools.md` with one sentence on each hint.
4. Build the package:

   ```bash
   npm run listing -- --strict --url https://mcp.example.com/mcp
   ```

   It writes `dist/listing/<name>.zip` for OpenAI and `dist/listing/review.md`
   with the test cases, the fields for Claude's form, and a demo video script.
   `--strict` stops on anything still pointing at `example.com`.
5. ChatGPT: in OpenAI's dashboard, verify the organization, upload the ZIP,
   and connect the server. When it asks for domain verification, set the
   token it shows as `OPENAI_APPS_CHALLENGE` and deploy. Put the reviewer's
   test account under Review details, never in the ZIP.
6. Claude: submit at claude.ai/directory/manage with the fields from
   `review.md`. Choose OAuth, always required.

The ZIP's `mcp.json` uses client ID metadata documents (`"client": { "mode": "cimd" }`).
Set `"client_mode": "dcr"` in `listing.json` to use dynamic client
registration instead. The server supports both, so either works.

OpenAI's example puts `extensions` inside the server entry of `mcp.json`, but
the published Agent Plugins schema doesn't allow extra keys there. The script
follows OpenAI's example, since OpenAI is the one reading the file.

## The checklist, item by item

Status for the helpdesk example. "Deploy to check" means the code is done,
and the item can only be confirmed against a public deployment with
`npm run listing -- --check`.

### Server

| Rule | Status | Where |
|---|---|---|
| Streamable HTTP on public HTTPS, port 443. Claude connects from `160.79.104.0/21`. | Deploy to check | `src/core/http.ts`. A Worker is public on 443. The check fails on plain http. |
| Every tool has a title, and `readOnlyHint`, `destructiveHint` and `openWorldHint` set to true or false. Read-only tools are true, false, false. | Done | `src/core/server.ts` sets all four hints. `test/listing.test.ts` checks each tool. |
| Tool names are at most 64 characters, unique, and start with a verb. A tool reads or writes, not both. | Done | `src/core/tools.ts` caps names at 64 characters and keeps read and write tools apart. The check tests the verb. |
| Descriptions match what the tool does and don't tell the model to call other tools. Errors are useful and carry a reference. Only output-schema fields come back. | Done | Descriptions in `src/example/tools.ts`. Errors: `test/core/server.test.ts`, `test/example/http.test.ts`. Output parsing: `src/core/server.ts`. |
| The server's instructions make sense within their first 512 characters. | Done | 154 characters, in `src/example/server.ts`. |
| The API key path stays for Claude Code, Codex and personal Claude plans, in a header named `authorization` or `x-api-key`. | Done, `authorization` only | `Authorization: Bearer <key>`. The server doesn't read `x-api-key`. |

### Sign-in

| Rule | Status | Where |
|---|---|---|
| No token: 401 with `WWW-Authenticate: Bearer resource_metadata="..."`. | Done | `src/core/http.ts`, `test/example/oauth.test.ts` |
| Protected resource metadata (RFC 9728): `resource` is the server URL with its path, and one authorization server. | Done | `src/core/oauth/server.ts` |
| Authorization server metadata (RFC 8414): S256, `client_id_metadata_document_supported: true`, token auth method `none`, a registration endpoint, `offline_access`. | Done | `src/core/oauth/server.ts` |
| Client ID metadata documents, dynamic registration, and clients set up ahead of time. | Done | `test/example/oauth.test.ts`, `OAUTH_CLIENTS` |
| Callbacks allowed: ChatGPT's two, Claude's, and loopback on any port. | Done | `src/core/oauth/clients.ts`, `test/core/oauth.test.ts` |
| Tokens carry the resource as audience. Every request checks issuer, audience, expiry and scope. Upstream tokens never reach the client. | Done | `verifyAccessToken` in `src/core/oauth/server.ts`. Scopes decide the role at sign-in, and the role is in the token. |
| The token endpoint takes a form body, rotates refresh tokens, answers `invalid_grant`, and replies within 10 seconds. | Done | `test/example/oauth.test.ts`. The upstream token call gives up after 8 seconds. |
| The consent page lists what's asked for and names the callback's domain. | Done | `src/core/oauth/pages.ts`, `test/example/oauth.test.ts` |
| No `client_credentials`. | Done | Not offered. |
| Optional: a current-account tool with a stable id. | Done | `get_current_account` returns the person's upstream id. |

### Listing package and templates

| Rule | Status | Where |
|---|---|---|
| `/.well-known/openai-apps-challenge` returns the configured token as plain text. | Done | `OPENAI_APPS_CHALLENGE`, `test/example/http.test.ts` |
| ChatGPT ZIP: `plugin.json` and `mcp.json` with OAuth, the two endpoints and `client.mode`, and no secrets. | Done | `npm run listing`, `test/listing.test.ts` |
| Test cases: 5 positive and 3 negative, at least 3 example prompts for Claude, and a demo video script. | Done | `evals/helpdesk.json`, `dist/listing/review.md` |
| One sentence on each hint of each tool. | Done | `dist/listing/tools.md`, written by `--check` |

## What the customer does

- Verifies their organization on the OpenAI Platform and publishes under
  their own name. They press Publish after the review passes.
- Submits to Claude's directory from their own paid claude.ai organization.
  On Team and Enterprise plans that takes an Owner.
- Registers this server as an OAuth client in their own system, with
  `https://<host>/oauth/callback` as the redirect URI.
- Provides the privacy policy, terms, support address, and a reviewer test
  account with sample data. The test account can't need MFA, a one-time code,
  a magic link, or a private network.
