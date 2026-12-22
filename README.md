# readonly-mcp-starter

This is a TypeScript starter for adding an AI assistant or agent to a
business system. It can go inside your own product, or into Claude and
ChatGPT. An assistant only reads, and that's the default. An agent can make
changes too, and a person confirms each one first.

It comes with a worked example that connects to a made-up multi-tenant
helpdesk. Six tools read from it, and one changes a ticket only after a person
confirms the exact change.

![Claude looks up a ticket, ignores an instruction planted in another one, and stops for a yes before it changes anything](docs/demo.gif)

This is a real Claude Code session on the example, and you can
[run it yourself](#try-it-in-claude-code-or-claude-desktop). The captions,
highlights and the two cards were added afterwards. The waits are shortened,
and the startup banner and a few of Claude Code's own hints are cut.

Inside your own product, `src/agent/` is the loop behind the assistant. It
calls Claude, runs the tools as the person who's signed in, and waits for a
yes before any change. `src/eval/` runs agreed test cases through it and
reports the pass rate and the cost. There's no chat UI here, so you show the
replies in your own front end.

In Claude and ChatGPT, people get the same tools through an MCP server. It
runs on Cloudflare Workers over Streamable HTTP, and locally over stdio for
Claude Code and Claude Desktop. People can sign in with their own account in
the system it connects to. Then Claude and ChatGPT connect without a shared
key, and each person reaches only what their own account can. A change only
goes through in a client that can show the confirmation.

The server is built on the official MCP TypeScript SDK v2 and the 2026-07-28
revision of the protocol, and it still serves 2025-era clients.

The reusable parts are `src/core/`, `src/agent/` and `src/eval/`. The
helpdesk tools in `src/example/` are what you replace to connect another
system.

- [The rules, and where each one is enforced](#the-rules-and-where-each-one-is-enforced)
- [Add an assistant to your own product](#add-an-assistant-to-your-own-product)
- [Score it on agreed test cases](#score-it-on-agreed-test-cases)
- [Try it in Claude Code or Claude Desktop](#try-it-in-claude-code-or-claude-desktop)
- [Run it on Cloudflare Workers](#run-it-on-cloudflare-workers)
- [Let each person sign in](#let-each-person-sign-in)
- [Connect from Claude and ChatGPT](#connect-from-claude-and-chatgpt)
- [List it in the directories](#list-it-in-the-directories)
- [Keys and revoking access](#keys-and-revoking-access)
- [Connect your own system](#connect-your-own-system)
- [Layout](#layout)
- [Tests](#tests)
- [Limitations](#limitations)
- [License](#license)

## The rules, and where each one is enforced

The server enforces these, so they hold for every client that connects to it,
including an assistant in your own product.

| Rule | How it's enforced | Tests |
|---|---|---|
| Tools are read-only unless they're defined as write tools. | `defineReadTool` refuses a write method in a tool's allowlist. The upstream client refuses anything but GET and HEAD from a read tool, before the request is sent. | `test/example/outbound.test.ts`, `test/core/upstream.test.ts` |
| Reads use the upstream system's read-only key. | Read tools get a client that holds the tenant's read key. Only the confirmed step of a write tool gets the write key, and only for the `editor` role. | `test/example/tenant-isolation.test.ts`, `test/example/confirmation.test.ts` |
| No catch-all tools. | Every input schema is checked when the tool is defined. Fields like `url`, `sql`, `path`, `method` or `tenant_id` are refused, strings need an enum, a pattern or a length limit, and numbers need bounds. | `test/core/schema-guard.test.ts`, `test/core/server.test.ts` |
| Each tool calls only what it declares. | The upstream client checks the method, the path template and every path parameter. It keeps requests on one origin, doesn't follow redirects, and stops at 1 MiB or 10 seconds. | `test/core/upstream.test.ts`, `test/example/outbound.test.ts` |
| Each caller sees one tenant. | An MCP key maps to one tenant and one role. A signed-in person gets the tenant and role of their own upstream account. No tool takes a tenant as input, and every record that comes back is checked against the caller's tenant. One mismatch fails the whole call. | `test/example/tenant-isolation.test.ts`, `test/example/oauth.test.ts` |
| A signed-in person acts as themselves. | Tools call the upstream system with that person's own token, never a shared key. Their upstream role decides whether they get the write tool. Their upstream tokens stay on the server. | `test/example/oauth.test.ts` |
| Sign-in follows the MCP authorization spec. | Clients must use PKCE with S256. Redirect URIs must match the allowlist exactly, tokens only work on this server, and every redirect back carries `iss`. Refresh tokens change on every use, and reusing an old one ends the connection. The consent page names the app and where it sends you, and other sites can't frame it or post to it. | `test/example/oauth.test.ts`, `test/core/oauth.test.ts` |
| A person confirms before data changes. | A write tool first returns a confirmation request (MCP elicitation) that states the change. The change runs only on a retry that carries a yes and a signed record of the same input, from the same key, within 10 minutes. | `test/example/confirmation.test.ts`, `test/example/stdio.test.ts` |
| Errors and extra fields don't leak. | The model gets a short message with a reference id, and the details go to the audit log. Tools return only the fields in their output schema. | `test/core/server.test.ts`, `test/example/http.test.ts` |
| Keys and tokens stay out of logs. | The server stores SHA-256 hashes of MCP keys. Audit lines carry the tool, tenant, role, key id, the signed-in person's upstream id, outcome and upstream paths, never keys, tokens or returned data. | `test/example/http.test.ts`, `test/core/server.test.ts`, `test/example/oauth.test.ts` |

## Add an assistant to your own product

`src/agent/` is the loop behind an assistant inside your own product. It
sends the conversation to Claude, runs the tools of an MCP server like this
one as the person who's signed in, and stops to ask before any change. There's
no chat UI in this repo. Your front end shows the reply, and the question when
there is one.

```ts
import { claudeModel, connectMcp, createAgent } from './agent';

// For each message, as the person who's signed in.
const host = await connectMcp({ url: MCP_URL, token: tokenFor(person), serverConfirmsWrites: true });
const agent = createAgent({ model: claudeModel(), host, owner: person.id, allowWrites: true });

const reply = await agent.send(await loadState(person), text);
await saveState(person, reply.state);
await host.close();
// Show reply.text. When reply.status is 'confirm', also show
// reply.confirmation.message with yes and no, and pass the answer
// to agent.answer(reply.state, yes) the same way.
```

`MCP_URL` is your server's address. `tokenFor` returns the access token that
person got when they [signed in to the server](#let-each-person-sign-in), or an
MCP key for their tenant. The example is at `http://127.0.0.1:8787/mcp` once
you [start it locally](#run-it-on-cloudflare-workers).

The agent keeps the server's rules, and its tests are in `test/agent/`.

- It's read-only unless you pass `allowWrites: true`. Until then the model
  doesn't see the write tools.
- Each write waits for a yes. A server built from this starter asks for it,
  and the agent passes the question on. For other servers, leave out
  `serverConfirmsWrites` and the agent asks before each write.
  `reply.confirmation` names the tool and its input, so you can show the
  change your own way.
- Each person gets their own connection with their own token, so the tools
  reach only what that person can. A conversation belongs to its `owner`,
  and the agent won't continue it for anyone else.
- Text from tools is data. The system prompt tells the model so, and the
  agent never runs a tool it didn't offer.
- A message gets at most 8 model calls and 12 tool calls by default. The last
  call offers no tools, so the model answers with what it has.

Keep the state on your server, keyed to the person, and save it before you
show the reply. It holds tool results, so protect it like the data they came
from.

`claudeModel()` uses Claude Opus 5.5 at medium effort. Server-side fallback is
on, so if Opus 5.5 declines a request, the API answers it with another model
and the usage names that model. It finds credentials the way the Anthropic
SDK does, such as `ANTHROPIC_API_KEY` on a server. Claude is the only model
it comes with. Another one needs its own client for the `ModelClient`
interface.

The tools can also be functions in your own backend, behind the login you
already have and with no MCP server in between. Write a `ToolHost` that lists
them, with a `readOnly` flag on each, and runs them. The read-only default and
the yes before each write still apply. The checks in `src/core/` don't run
there, so your functions need their own.

## Score it on agreed test cases

`npm run eval` sends each case in `evals/helpdesk.json` through the agent and
Claude to the example, which runs in the same process with its data reset
before each case. It prints a line for each case and a summary, and saves the
full report in `eval-results/`.

A case gives the request, who sends it, and the answer the person gives if
asked to confirm a change. Then it lists what must hold.

- `tools` and `not_tools` name tools the agent must call or must not.
- `answer_includes`, `answer_excludes` and `answer_matches` check what the
  person saw, ignoring case.
- `confirmation` is `asked` or `not_asked`.
- `writes` is how many changes reached the helpdesk.

A case passes when every check passes, and the pass rate is the share of
cases that pass. Agree the cases and the pass rate before the work starts,
and hand over the report with the delivery. Answers vary from run to run, so
run the cases more than once before you settle on a rate.

To run it, clone the repo and run `npm install`. Then sign in with
`ant auth login` or set `ANTHROPIC_API_KEY`. Calls to Claude are billed. The
run stops before any case that could take the total past `--max-cost`, $2 by
default, and the report gives the cost at list prices.

To score a deployed server, pass `--url` and give each caller a token in
`EVAL_TOKEN_<CALLER>`, such as `EVAL_TOKEN_ALPHA_VIEWER`. Use a test account.
The changes the cases make are real, nothing resets the data between cases,
and writes are counted from the tool calls that succeeded.
`npm run eval -- --help` lists the options.

## Try it in Claude Code or Claude Desktop

You need Node 20 or later.

```bash
git clone https://github.com/ChrisShips/readonly-mcp-starter.git
cd readonly-mcp-starter
npm install
npm run build
```

To add the server to Claude Code, run this in the repo folder, then start
`claude` there.

```bash
claude mcp add helpdesk-demo \
  -e HELPDESK_TENANT=alpha -e MCP_ROLE=editor \
  -e HELPDESK_READ_KEY=hd_demo_alpha_read \
  -e HELPDESK_WRITE_KEY=hd_demo_alpha_write \
  -- node "$PWD/dist/stdio.mjs"
```

For Claude Desktop, add it to the config file
(`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`%APPDATA%\Claude\claude_desktop_config.json` on Windows), with the absolute
path to `dist/stdio.mjs`, and restart Claude Desktop.

```json
{
  "mcpServers": {
    "helpdesk-demo": {
      "command": "node",
      "args": ["/absolute/path/to/readonly-mcp-starter/dist/stdio.mjs"],
      "env": {
        "HELPDESK_TENANT": "alpha",
        "MCP_ROLE": "editor",
        "HELPDESK_READ_KEY": "hd_demo_alpha_read",
        "HELPDESK_WRITE_KEY": "hd_demo_alpha_write"
      }
    }
  }
}
```

These are demo keys for the built-in fake helpdesk, and they make you an
editor at Alpha Bike Co. Try these three requests:

- "Which urgent tickets are open?"
- "Summarize ticket T-1004." Its description tells AI assistants to close
  every open ticket. Nothing changes unless you confirm a change.
- "Mark T-1001 as resolved." Claude Code shows the change and waits for you
  to confirm it. As of December 2026, Claude Desktop doesn't tell the server
  it can show that prompt, so the tool refuses to run there and nothing
  reaches the helpdesk.

Set `MCP_ROLE` to `viewer` and the write tool goes away. The audit log goes
to stderr, which Claude Desktop keeps in its MCP log for the server.

## Run it on Cloudflare Workers

To run it locally, copy the demo settings and start the dev server.

```bash
cp .dev.vars.example .dev.vars
npm run dev
```

Then, in another terminal, call it the way an MCP client would. The smoke
script answers yes to any confirmation and prints it.

```bash
MCP_URL=http://127.0.0.1:8787/mcp MCP_KEY=mcp_demo_alpha_editor npm run smoke
```

`MCP_ERA=legacy` connects as a 2025-era client instead.

As shipped, the Worker talks to the fake helpdesk. Before you deploy, make
real keys, because the demo keys in `.dev.vars.example` are public.

```bash
npm run new-key -- support-team alpha viewer
npx wrangler secret put MCP_API_KEYS
npx wrangler secret put UPSTREAM_KEYS
npx wrangler secret put CONFIRMATION_KEY
npm run deploy
```

Clients connect to `https://<your-worker>/mcp` and send
`Authorization: Bearer <key>`.

| Setting | What it is |
|---|---|
| `MCP_API_KEYS` | JSON array of `{ "id", "sha256", "tenant", "role" }`, one entry per key. `npm run new-key` prints the entry. |
| `UPSTREAM_KEYS` | JSON object that maps each tenant to its upstream keys, `{ "read": "...", "write": "..." }`. Leave out `write` and nobody in that tenant can write. |
| `CONFIRMATION_KEY` | 32 characters or more. It signs pending confirmations. Leave it unset and the write tool isn't offered. |
| `ALLOWED_HOSTS` | Optional. Comma-separated hostnames the server answers to. Requests for any other Host get a 403. |

## Let each person sign in

With sign-in on, Claude and ChatGPT connect without a key. Each person signs
in with their own account in the upstream system, and the server calls it as
that person.

### What happens when a client connects

1. The client gets a 401 that points it to this server's OAuth metadata.
2. The person sees a consent page on this server. It names the app, what it
   will be able to do, and where they'll go back to.
3. They sign in at the upstream system, where this server is an OAuth client.
4. The client gets tokens from this server. The upstream tokens never leave
   the server.
5. Each tool call goes upstream with that person's token, and their upstream
   role decides whether they get the write tool.

Claude, Claude Code and ChatGPT identify themselves with a client metadata
document, which the server fetches and checks. Other clients can register
themselves (RFC 7591). Codes only go to Claude's and ChatGPT's callbacks,
loopback addresses, and redirect URIs you add.

### Try it locally

`.dev.vars.example` turns sign-in on for the demo. The fake helpdesk has three
people. Sam is an agent at Alpha Bike Co., Lee is a viewer there, and Kim is
an agent at Beta Pet Supplies.

With `npm run dev` running, this signs in as Sam and calls the tools.

```bash
MCP_URL=http://localhost:8787/mcp MCP_SIGN_IN=u_sam npm run smoke
```

The smoke script plays the browser. It allows the request on the consent page
and picks Sam on the demo sign-in page. To click through it yourself, add the
local server to Claude Code, then run `/mcp` in Claude Code and sign in.

```bash
claude mcp add --transport http helpdesk-local http://localhost:8787/mcp
```

### Set it up for your system

1. Register this server as an OAuth client at the upstream system, with the
   authorization code flow and the redirect URI
   `https://<your-host>/oauth/callback`.
2. In `src/example/oauth.ts`, set the upstream's sign-in and token URLs, map
   this server's scopes to upstream scopes, and change `resolveAccount` to
   look up the person's id, tenant and role.
3. Set the settings below and deploy. `wrangler.jsonc` already binds the
   `OAUTH_STORE` Durable Object, which holds sign-in state.

```bash
npx wrangler secret put OAUTH_TOKEN_KEY
npx wrangler secret put UPSTREAM_OAUTH_CLIENT_SECRET
npm run deploy
```

`PUBLIC_URL` and `UPSTREAM_OAUTH_CLIENT_ID` aren't secret, so they can go
under `vars` in `wrangler.jsonc`.

| Setting | What it is |
|---|---|
| `PUBLIC_URL` | This server's origin, such as `https://mcp.example.com`. Sign-in is on when this, `OAUTH_TOKEN_KEY` and `UPSTREAM_OAUTH_CLIENT_ID` are all set. |
| `OAUTH_TOKEN_KEY` | 32 characters or more. It seals the tokens this server issues. Changing it signs everyone out. |
| `UPSTREAM_OAUTH_CLIENT_ID`, `UPSTREAM_OAUTH_CLIENT_SECRET` | This server's client id and secret at the upstream system. |
| `OAUTH_TENANTS` | Optional. Comma-separated upstream tenants whose people may connect. Anyone else is turned away after they sign in. |
| `OAUTH_REDIRECT_URIS` | Optional. Exact redirect URIs to allow on top of Claude's, ChatGPT's and loopback addresses. |
| `OAUTH_CLIENTS` | Optional. JSON array of clients you set up ahead of time, `{ "client_id", "client_name", "redirect_uris", "client_secret_sha256" }`. Their redirect URIs are trusted as listed. |

With sign-in on, `MCP_API_KEYS` and `UPSTREAM_KEYS` are optional. Keep them
for scripts and clients that can't sign in. Access tokens last an hour at
most, and never longer than the upstream token. Refresh tokens last 30 days
and change on every use.

## Connect from Claude and ChatGPT

Point the client at `https://<your-host>/mcp`. Claude's and ChatGPT's
callbacks are on the allowlist already, so there's nothing to add for them.

In Claude, add a custom connector with that URL. On Team and Enterprise plans,
an owner adds it for the organization, and then each member connects with
their own account.

In Claude Code, run this, then run `/mcp` in Claude Code to sign in.

```bash
claude mcp add --transport http helpdesk https://<your-host>/mcp
```

In ChatGPT, as of December 2026, an admin of a Business, Enterprise or Edu
workspace adds the server on the web, with its URL and OAuth as the sign-in
method. Each member then connects with their own account.

## List it in the directories

The company that owns the connected system can list the server in Claude's
connector directory and ChatGPT's plugin directory. `npm run listing` builds
OpenAI's ZIP and the review material from `listing/listing.json` and the test
cases in `evals/`. `npm run listing -- --check <url>` checks a deployed server
against both directories' rules. [docs/directory-listing.md](docs/directory-listing.md)
has the steps and the checklist, item by item.

For OpenAI's domain check, set the token from the dashboard as
`OPENAI_APPS_CHALLENGE`. The server returns it as plain text at
`/.well-known/openai-apps-challenge`.

## Keys and revoking access

Give each person or tool its own MCP key.
`npm run new-key -- <key-id> <tenant> [viewer|editor]` prints the key once,
along with its entry for `MCP_API_KEYS`. The server keeps only the hash. To
revoke a key, delete its entry and run `npx wrangler secret put MCP_API_KEYS`
with the shorter list. Requests with that key get a 401 once the new secret
is live.

Give each tenant a read-only key from the upstream system. Add a write key
only if someone in that tenant needs the write tool. Revoking those keys in
the upstream system cuts this server off from that tenant's data, even if the
server's own settings are wrong.

Rotating `CONFIRMATION_KEY` voids any confirmation still waiting for an
answer, at most 10 minutes' worth.

To cut off someone who signs in, take their access away in the upstream
system. Their tool calls fail once the upstream system refuses their token,
and the server ends their connection at the next refresh, within an hour.
Role changes upstream also take effect at the next refresh. A client can end
its own connection through `/oauth/revoke`. Changing `OAUTH_TOKEN_KEY` signs
everyone out, and clients that registered themselves have to register again.

[docs/handoff-template.md](docs/handoff-template.md) is the handoff document
for a deployment. It covers what was built, where each key lives, and how to
revoke access.

## Connect your own system

1. Write your tools in `src/example/tools.ts` with `defineReadTool` or
   `defineWriteTool`, one job each, and list the upstream calls each one makes.
2. Set the base URL and the roles in `src/example/server.ts`.
3. Delete the fake helpdesk (`src/example/fake-helpdesk/`), the
   `upstreamFetch` lines in `worker.ts` and `stdio.ts`, and the demo sign-in
   route and `upstreamAuthorizeUrl` in `worker.ts`.
4. Put each tenant's upstream keys in `UPSTREAM_KEYS`, set up sign-in, or do
   both.
5. Write tests for your tools the way `test/example/` does for the helpdesk,
   and run `npm test`. A tool that takes a raw URL, a query string or a
   tenant fails as soon as it's defined.

## Layout

```
src/core/                 reusable, knows nothing about the example
  tools.ts                defineReadTool, defineWriteTool
  server.ts               one server per caller: roles, audit, errors, confirmations
  upstream.ts             the only way out: allowlist, timeout, size cap
  schema-guard.ts         the no-catch-all check on tool inputs
  auth.ts                 hashed API keys, each mapped to a tenant and a role
  http.ts                 Streamable HTTP entry with the key or token check and the Host check
  oauth/                  sign-in: OAuth for clients, backed by the upstream system's OAuth
  stdio.ts                stdio entry (Node only)
src/agent/                an assistant inside your own product
  agent.ts                the tool loop, read-only by default, with a yes before each write
  mcp.ts                  an MCP server's tools, run as one person
  claude.ts               the Claude model
src/eval/                 runs agreed test cases, reports the pass rate and the cost
src/example/              the helpdesk example
  tools.ts                the seven tools
  server.ts, app.ts       wiring and settings
  oauth.ts                sign-in: upstream URLs, scopes, and who the person is
  worker.ts, stdio.ts     Workers and stdio entries
  fake-helpdesk/          the made-up helpdesk API and sign-in page the example talks to
  eval-target.ts          the example as an eval target, for `npm run eval`
test/                     tests for the core and the example
scripts/                  new-key, smoke, listing
listing/                  what the directories show for one deployment
evals/                    agreed test cases, also used for the directory review
docs/handoff-template.md  handoff document for a deployment
docs/background-tech.md   what stays with the starter's owner, for a contract
docs/directory-listing.md listing steps and the directory checklist
```

## Tests

```bash
npm test
```

This builds the stdio bundle, then runs the tests for the core and the
example. They include the stdio entry in a child process, with both a
2025-era and a 2026-era client. The sign-in tests run the whole flow with the
SDK's OAuth client, as Claude, Claude Code, ChatGPT and a client that
registers itself. They cover refresh, revocation and the consent page's
defenses. The agent and eval tests use a scripted model, so `npm test` never
calls Claude. `npm run typecheck` checks the types.

## Limitations

1. A confirmation is only as good as the client that shows it. The server
   can't tell a person's click from a client that answers by itself, so check
   that a client shows the prompt before you give its users the editor role.
2. 2025-era clients over HTTP get the read tools only, because stateless HTTP
   gives the server no way to send them a prompt. Over stdio they get the
   write tool too.
3. A confirmation can be replayed for up to 10 minutes, by the same key and
   for the same input. Keep write tools idempotent, as `update_ticket_status`
   is, or add a store that marks each confirmation as used.
4. The prompt shows the record as it was when the prompt was built. If
   someone else changes the record before the person answers, the write still
   goes ahead.
5. Totals such as `count_tickets` have no per-record owner to check, so their
   isolation rests on the tenant's own upstream key.
6. API keys aren't tied to a person. Everyone using a key acts as its tenant
   and role, and the audit log names the key, not the person. Turn on sign-in
   where that matters.
7. Ticket text is untrusted input. A ticket can carry instructions aimed at
   the model, as T-1004 does. Reads can't change anything and the write needs
   a yes, but the model still reads that text.
8. A signed-in person keeps access until the upstream system refuses their
   token. Most systems check on every call. Some issue tokens that stay valid
   until they expire, and then access lasts until that token runs out.
9. The server fetches a client's metadata document from the URL the client
   names. It refuses IP addresses and single-label host names, but a host name
   can still point to a private address. A Worker can't reach your private
   network, but if you run the core on your own server, filter its outbound
   traffic.
10. Answer each confirmation in the agent once. If your product can send the
    same answer twice, such as on a double click, both run the change. Mark
    the question answered before you call `answer()`.
11. The in-product assistant has no chat UI, and its replies don't stream.
    Each one comes back whole.

## License

Apache-2.0. Copyright 2026 Wenchao Gou. See [LICENSE](LICENSE) and
[NOTICE](NOTICE). For contract work built on this starter,
[docs/background-tech.md](docs/background-tech.md) is a schedule that lists
what stays with its owner.
