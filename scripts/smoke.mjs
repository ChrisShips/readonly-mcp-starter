#!/usr/bin/env node
// Calls a running server the way an MCP client would.
//
//   MCP_URL=http://127.0.0.1:8787/mcp MCP_KEY=mcp_demo_alpha_editor npm run smoke
//
// MCP_SIGN_IN=u_sam signs in as a demo helpdesk person instead of sending a
// key (u_sam, u_lee or u_kim). It needs the demo Worker with per-user sign-in
// on, and MCP_URL on the host that PUBLIC_URL names, such as
// http://localhost:8787/mcp. It clicks through the consent and demo sign-in
// pages itself, so it can't sign in to a real helpdesk.
//
// MCP_ERA=legacy connects as a 2025-era client instead. Confirmation prompts
// are answered "yes" automatically and printed.
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';

const signIn = process.env.MCP_SIGN_IN;
const url = new URL(process.env.MCP_URL ?? (signIn ? 'http://localhost:8787/mcp' : 'http://127.0.0.1:8787/mcp'));
const key = process.env.MCP_KEY ?? 'mcp_demo_alpha_editor';
const modern = (process.env.MCP_ERA ?? 'modern') === 'modern';

function newClient() {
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
  return client;
}

const client = newClient();
if (signIn) {
  const provider = memoryProvider('http://127.0.0.1:8976/callback');
  const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
  try {
    await newClient().connect(first);
    throw new Error('The server let the client in without signing in');
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  console.log(`401 as expected; signing in as ${signIn}`);
  const callback = await clickThrough(provider.authorizationUrl, signIn);
  await first.finishAuth(callback.searchParams);
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  console.log(`connected to ${url} as ${signIn}, scope "${provider.tokens().scope}"`);
} else {
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${key}` } } }),
  );
  console.log(`connected to ${url} as a ${modern ? '2026' : '2025'}-era client`);
}

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((tool) => tool.name).join(', ')}`);

const list = await client.callTool({ name: 'list_tickets', arguments: { status: 'open', limit: 3 } });
console.log('list_tickets:', JSON.stringify(list.structuredContent ?? list.content));

if (tools.some((tool) => tool.name === 'update_ticket_status')) {
  const id = signIn === 'u_kim' ? 'T-2002' : 'T-1004';
  const ticket = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: id } });
  const next = ticket.structuredContent?.status === 'open' ? 'pending' : 'open';
  const result = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: id, status: next } });
  console.log(`update_ticket_status (${result.isError ? 'error' : 'ok'}):`, JSON.stringify(result.structuredContent ?? result.content));
}

await client.close();

/** Keeps the OAuth client state in memory. Registers itself through dynamic registration. */
function memoryProvider(redirectUrl) {
  const saved = {};
  return {
    redirectUrl,
    clientMetadata: {
      client_name: 'Smoke test',
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    authorizationUrl: undefined,
    clientInformation: () => saved.client,
    saveClientInformation: (info) => (saved.client = info),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => (saved.tokens = tokens),
    redirectToAuthorization(authorizationUrl) {
      this.authorizationUrl = authorizationUrl;
    },
    saveCodeVerifier: (verifier) => (saved.verifier = verifier),
    codeVerifier: () => saved.verifier,
    saveDiscoveryState: (state) => (saved.discovery = state),
    discoveryState: () => saved.discovery,
  };
}

/** Plays the browser: allows on the consent page, picks the demo person, and returns the final redirect. */
async function clickThrough(authorizationUrl, userId) {
  const cookies = new Map();
  const go = async (target, init = {}) => {
    const headers = new Headers(init.headers);
    if (new URL(target).origin === url.origin && cookies.size > 0) {
      headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await fetch(target, { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };

  const consent = await go(authorizationUrl);
  const html = await consent.text();
  const sealed = /name="request" value="([^"]+)"/.exec(html)?.[1];
  if (!sealed) throw new Error(`No consent page (HTTP ${consent.status})`);
  console.log(`  consent page: ${/<h1>(.*?)<\/h1>/.exec(html)?.[1]}  -> Allow`);
  let response = await go(new URL('/oauth/authorize', url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: url.origin },
    body: new URLSearchParams({ request: sealed, action: 'allow' }),
  });
  for (let hop = 0; hop < 5; hop++) {
    if (response.status !== 302 && response.status !== 303) {
      throw new Error(`Sign-in stopped at HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const next = new URL(response.headers.get('location'), url);
    if (next.origin !== url.origin) return next;
    if (next.pathname.endsWith('/demo-helpdesk/oauth/authorize')) next.searchParams.set('user', userId);
    response = await go(next);
  }
  throw new Error('Too many redirects');
}
