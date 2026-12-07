#!/usr/bin/env node
// Calls a running server the way an MCP client would.
//
//   MCP_URL=http://127.0.0.1:8787/mcp MCP_KEY=mcp_demo_alpha_editor npm run smoke
//
// MCP_ERA=legacy connects as a 2025-era client instead. Confirmation prompts
// are answered "yes" automatically and printed.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = new URL(process.env.MCP_URL ?? 'http://127.0.0.1:8787/mcp');
const key = process.env.MCP_KEY ?? 'mcp_demo_alpha_editor';
const modern = (process.env.MCP_ERA ?? 'modern') === 'modern';

const client = new Client(
  { name: 'smoke-test', version: '0.1.0' },
  {
    capabilities: { elicitation: { form: {} } },
    ...(modern ? { versionNegotiation: { mode: 'auto' } } : {}),
  },
);
client.setRequestHandler('elicitation/create', async (request) => {
  console.log(`  confirmation shown: ${request.params.message}  -> yes`);
  return { action: 'accept', content: { confirm: true } };
});

await client.connect(
  new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${key}` } } }),
);
console.log(`connected to ${url} as a ${modern ? '2026' : '2025'}-era client`);

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((tool) => tool.name).join(', ')}`);

const list = await client.callTool({ name: 'list_tickets', arguments: { status: 'open', limit: 3 } });
console.log('list_tickets:', JSON.stringify(list.structuredContent ?? list.content));

if (tools.some((tool) => tool.name === 'update_ticket_status')) {
  const ticket = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'T-1004' } });
  const next = ticket.structuredContent?.status === 'open' ? 'pending' : 'open';
  const result = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1004', status: next } });
  console.log(`update_ticket_status (${result.isError ? 'error' : 'ok'}):`, JSON.stringify(result.structuredContent ?? result.content));
}

await client.close();
