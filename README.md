# readonly-mcp-starter

A TypeScript starter for MCP servers that give an AI assistant access to a
business system, read-only by default. It comes with a worked example that
connects to a made-up multi-tenant helpdesk. Five tools read from it, and one
changes a ticket only after a person confirms the exact change.

It runs on Cloudflare Workers over Streamable HTTP, and locally over stdio for
Claude Code and Claude Desktop. It's built on the official MCP TypeScript SDK
v2 and the 2026-07-28 revision of the protocol, and it still serves 2025-era
clients.

The reusable part is `src/core/`. The helpdesk tools in `src/example/` are
what you replace to connect another system.

- [The rules, and where each one is enforced](#the-rules-and-where-each-one-is-enforced)
- [Try it in Claude Code or Claude Desktop](#try-it-in-claude-code-or-claude-desktop)
- [Run it on Cloudflare Workers](#run-it-on-cloudflare-workers)
- [Keys and revoking access](#keys-and-revoking-access)
- [Connect your own system](#connect-your-own-system)
- [Layout](#layout)
- [Tests](#tests)
- [Limitations](#limitations)
- [License](#license)

## The rules, and where each one is enforced

| Rule | How it's enforced | Tests |
|---|---|---|
| Tools are read-only unless they're defined as write tools. | `defineReadTool` refuses a write method in a tool's allowlist. The upstream client refuses anything but GET and HEAD from a read tool, before the request is sent. | `test/example/outbound.test.ts`, `test/core/upstream.test.ts` |
| Reads use the upstream system's read-only key. | Read tools get a client that holds the tenant's read key. Only the confirmed step of a write tool gets the write key, and only for the `editor` role. | `test/example/tenant-isolation.test.ts`, `test/example/confirmation.test.ts` |
| No catch-all tools. | Every input schema is checked when the tool is defined. Fields like `url`, `sql`, `path`, `method` or `tenant_id` are refused, strings need an enum, a pattern or a length limit, and numbers need bounds. | `test/core/schema-guard.test.ts`, `test/core/server.test.ts` |
| Each tool calls only what it declares. | The upstream client checks the method, the path template and every path parameter. It keeps requests on one origin, doesn't follow redirects, and stops at 1 MiB or 10 seconds. | `test/core/upstream.test.ts`, `test/example/outbound.test.ts` |
| Each key sees one tenant. | An MCP key maps to one tenant and one role, and no tool takes a tenant as input. Every record that comes back is checked against the caller's tenant, and one mismatch fails the whole call. | `test/example/tenant-isolation.test.ts` |
| A person confirms before data changes. | A write tool first returns a confirmation request (MCP elicitation) that states the change. The change runs only on a retry that carries a yes and a signed record of the same input, from the same key, within 10 minutes. | `test/example/confirmation.test.ts`, `test/example/stdio.test.ts` |
| Errors and extra fields don't leak. | The model gets a short message with a reference id, and the details go to the audit log. Tools return only the fields in their output schema. | `test/core/server.test.ts`, `test/example/http.test.ts` |
| Keys stay out of logs. | The server stores SHA-256 hashes of MCP keys. Audit lines carry the tool, tenant, role, key id, outcome and upstream paths, never keys or returned data. | `test/example/http.test.ts`, `test/core/server.test.ts` |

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

[docs/handoff-template.md](docs/handoff-template.md) is the handoff document
for a deployment. It covers what was built, where each key lives, and how to
revoke access.

## Connect your own system

1. Write your tools in `src/example/tools.ts` with `defineReadTool` or
   `defineWriteTool`, one job each, and list the upstream calls each one makes.
2. Set the base URL and the roles in `src/example/server.ts`.
3. Delete the fake helpdesk (`src/example/fake-helpdesk/`) and the
   `upstreamFetch` lines in `worker.ts` and `stdio.ts`.
4. Put each tenant's upstream keys in `UPSTREAM_KEYS`.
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
  http.ts                 Streamable HTTP entry with the key check and the Host check
  stdio.ts                stdio entry (Node only)
src/example/              the helpdesk example
  tools.ts                the six tools
  server.ts, app.ts       wiring and settings
  worker.ts, stdio.ts     Workers and stdio entries
  fake-helpdesk/          the made-up helpdesk API the example talks to
test/                     tests for the core and the example
scripts/                  new-key, smoke
docs/handoff-template.md  handoff document for a deployment
```

## Tests

```bash
npm test
```

This builds the stdio bundle, then runs the tests for the core and the
example. They include the stdio entry in a child process, with both a
2025-era and a 2026-era client. `npm run typecheck` checks the types.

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
5. Totals such as `ticket_stats` have no per-record owner to check, so their
   isolation rests on the tenant's own upstream key.
6. These are API keys, not per-user login. Everyone using a key acts as its
   tenant and role, and the audit log names the key, not the person.
7. Ticket text is untrusted input. A ticket can carry instructions aimed at
   the model, as T-1004 does. Reads can't change anything and the write needs
   a yes, but the model still reads that text.

## License

Apache-2.0. Copyright 2026 Wenchao Gou. See [LICENSE](LICENSE) and
[NOTICE](NOTICE).
