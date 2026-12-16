# Handoff: {{system}} MCP server

Fill in every `{{...}}`, delete what doesn't apply, and send this with the
final milestone. It says what was built, where each key lives, and how to cut
off access.

## What was built

| | |
|---|---|
| Server | {{name}}, version {{version}} |
| Code | {{repository URL}}, commit {{commit}} |
| Runs on | {{Cloudflare account and Worker name, or "each user's computer, over stdio"}} |
| Endpoint | {{https://.../mcp}} |
| Connected system | {{system}}, API at {{base URL}} |
| Sign-in | {{Each person signs in with their own {{system}} account, or "MCP API keys only"}} |
| Handed over on | {{date}} |

### Tools

| Tool | Reads or writes | What it does | Upstream calls | Roles |
|---|---|---|---|---|
| {{list_tickets}} | Reads | {{Lists tickets, newest first, with filters}} | `GET {{/v1/tickets}}` | All |
| {{update_ticket_status}} | Writes after a person confirms | {{Changes one ticket's status}} | `GET {{/v1/tickets/:id}}`, `PATCH {{/v1/tickets/:id}}` | editor |

The server can't call anything that isn't in this table. Each tool's calls
are fixed in the code and checked before every request.

What it doesn't do:

- {{For example: no deletes, no bulk changes, no attachments.}}
- {{If sign-in is off:}} No per-user login. Each key acts as one tenant and one role.

## Who can use it

| Role | Can use |
|---|---|
| viewer | The read tools |
| editor | The read tools, and the write tools after confirming each change |

| Key id | Given to | Tenant | Role | Issued on |
|---|---|---|---|---|
| {{support-team}} | {{person or tool}} | {{tenant}} | {{viewer}} | {{date}} |

Each key was handed over once, through {{channel}}. The server keeps only a
SHA-256 hash of each key, so a lost key can't be recovered. Revoke it and
issue a new one.

{{If sign-in is on:}} People can also connect by signing in with their own
{{system}} account. Their {{system}} role decides theirs. {{Agents}} get
editor, and everyone else gets viewer. {{Only people in these tenants can
connect: ..., or anyone with a {{system}} account.}}

## Where the keys live

| Secret | What it is | Where it's stored | Who can change it |
|---|---|---|---|
| `MCP_API_KEYS` | Hashes of the MCP keys, with each key's tenant and role | Workers secret, {{account}} | {{admins of the account}} |
| `UPSTREAM_KEYS` | The keys this server uses to call {{system}} | Workers secret, {{account}} | {{admins of the account}} |
| `CONFIRMATION_KEY` | Signs pending confirmations | Workers secret, {{account}} | {{admins of the account}} |
| `OAUTH_TOKEN_KEY` | Seals the tokens this server gives people who sign in. Changing it signs everyone out | Workers secret, {{account}} | {{admins of the account}} |
| `UPSTREAM_OAUTH_CLIENT_SECRET` | This server's client secret at {{system}} | Workers secret, {{account}} | {{admins of the account}} |
| {{system}} OAuth client | Client id {{client id}}, redirect URI `{{https://.../oauth/callback}}` | {{system}} admin, {{where}} | {{who}} |
| {{system}} API keys | {{read key name}}, {{write key name}} | {{system}} admin, {{where}} | {{who}} |

Cloudflare doesn't show a secret's value again after it's set.
{{If a copy of any key is kept elsewhere, such as a password manager, say where.}}

## How to revoke access

One key:

1. Delete its entry from `MCP_API_KEYS`, then run
   `npx wrangler secret put MCP_API_KEYS` with the shorter list.
2. Check that a request with the old key gets a 401.

One person who signs in:

1. Take their access away in {{system}}. Their calls fail once {{system}}
   refuses their token, and the server ends the connection at the next
   refresh, within an hour.
2. Check the logs for an `oauth_token` line with their user id and the reason
   `upstream_refused`.

Everyone, at once:

1. Revoke the {{system}} API keys in {{where}}. After that the server can't
   read or change anything, whatever its own settings say.
2. {{If sign-in is on:}} Delete this server's OAuth client in {{system}}, and
   change `OAUTH_TOKEN_KEY` so every token this server issued stops working.
3. {{Delete the Worker with `npx wrangler delete`, or remove its route.}}

On a computer that uses it over stdio:

1. Remove the server from the client. In Claude Code, run
   `claude mcp remove {{server name}}`. In Claude Desktop, delete its entry
   from `claude_desktop_config.json` and restart the app.
2. Revoke the {{system}} API key that computer used.

## Logs

Logs are in {{Workers Logs for the account, or `npx wrangler tail`}}, kept for
{{retention}}. Each tool call writes one JSON line with the time, tool,
tenant, role, key id, outcome, duration and the upstream paths it called. For
someone who signed in, it also has their {{system}} user id. Keys, tokens,
request bodies and returned data are never logged.

When the AI reports an error with a reference such as `(ref 1a2b3c4d)`, search
the logs for that reference to find the details.

| Outcome | Meaning |
|---|---|
| `ok` | The call worked. For a write, `confirmed` is `true`. |
| `confirmation_requested` | A write was proposed and is waiting for a person. |
| `declined`, `cancelled`, `not_confirmed` | The person said no, closed the prompt, or left the box unchecked. Nothing changed. |
| `confirmation_unavailable` | The client can't show a prompt, so the write was refused. |
| `blocked` | A tool tried a call outside its allowlist. Nothing was sent. |
| `tenant_mismatch` | {{system}} returned another tenant's record. The call failed and returned nothing. Report this. |
| `not_found`, `invalid_input` | The request named something that doesn't exist, or input the tool can't use. |
| `error` | {{system}} failed or timed out, or the server hit a bug. |

Failed logins are logged as `auth_failed`, without the key. Sign-ins write
`oauth_consent`, `oauth_sign_in` and `oauth_token` lines, without tokens or
codes.

## Checking that it still works

```bash
npm test
{{smoke check for this deployment}}
```

## Known limits

{{Copy the limits from the README that apply here, and add any that come from
the connected system itself.}}

## Support

Bugs reported by {{date, 14 days after handoff}} are fixed at no charge. New
tools, writes{{, per-user login}} and other systems are quoted separately.
Contact: {{where}}.

## Code ownership

`src/core/`, `src/agent/`, `src/eval/` and `scripts/` come from
readonly-mcp-starter (Apache-2.0, copyright Wenchao Gou), listed in the
contract as background technology. You can use, change and share them under
that license. The rest of the code is covered by the contract.
