import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';
import type { AuditEvent, FetchFn, HttpEntry } from '../src/core';
import { createApp, type AppEnv } from '../src/example/app';
import { DEMO_UPSTREAM_KEYS, createFakeHelpdesk, type FakeHelpdesk } from '../src/example/fake-helpdesk/api';

/** MCP API keys used by the tests. Only their hashes go into the config. */
export const KEYS = {
  alphaViewer: 'mcp_test_alpha_viewer',
  alphaEditor: 'mcp_test_alpha_editor',
  alphaEditor2: 'mcp_test_alpha_editor_two',
  betaViewer: 'mcp_test_beta_viewer',
  betaEditor: 'mcp_test_beta_editor',
} as const;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function testEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    MCP_API_KEYS: JSON.stringify([
      { id: 'alpha-viewer', sha256: sha256(KEYS.alphaViewer), tenant: 'alpha', role: 'viewer' },
      { id: 'alpha-editor', sha256: sha256(KEYS.alphaEditor), tenant: 'alpha', role: 'editor' },
      { id: 'alpha-editor-2', sha256: sha256(KEYS.alphaEditor2), tenant: 'alpha', role: 'editor' },
      { id: 'beta-viewer', sha256: sha256(KEYS.betaViewer), tenant: 'beta', role: 'viewer' },
      { id: 'beta-editor', sha256: sha256(KEYS.betaEditor), tenant: 'beta', role: 'editor' },
    ]),
    UPSTREAM_KEYS: JSON.stringify(DEMO_UPSTREAM_KEYS),
    CONFIRMATION_KEY: 'test-confirmation-key-0123456789abcdef',
    ALLOWED_HOSTS: 'mcp.test',
    ...overrides,
  };
}

export interface Harness {
  helpdesk: FakeHelpdesk;
  audit: AuditEvent[];
  app: HttpEntry;
}

export function harness(options: { env?: Partial<AppEnv>; upstreamFetch?: FetchFn } = {}): Harness {
  const helpdesk = createFakeHelpdesk();
  const audit: AuditEvent[] = [];
  const app = createApp(testEnv(options.env), {
    upstreamFetch: options.upstreamFetch ?? helpdesk.fetch,
    audit: (event) => audit.push(event),
  });
  return { helpdesk, audit, app };
}

export type Answer =
  | { action: 'accept'; content?: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' };

export const YES: Answer = { action: 'accept', content: { confirm: true } };

export interface ConnectOptions {
  /** 2026-07-28 (modern, default) or 2025-era (legacy) client. */
  era?: 'modern' | 'legacy';
  /** How the "person" answers confirmation prompts. Leave out for a client that can't show them. */
  answer?: Answer;
}

/** An MCP client talking to the app over Streamable HTTP, without a network. */
export async function connect(
  app: HttpEntry,
  key: string,
  options: ConnectOptions = {},
): Promise<{ client: Client; prompts: string[] }> {
  const prompts: string[] = [];
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    {
      ...(options.answer ? { capabilities: { elicitation: { form: {} } } } : {}),
      ...(options.era === 'legacy' ? {} : { versionNegotiation: { mode: 'auto' as const } }),
    },
  );
  const answer = options.answer;
  if (answer) {
    client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      return answer;
    });
  }
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://mcp.test/mcp'), {
      fetch: (url, init) => app.fetch(asReceived(new Request(url, init))),
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  return { client, prompts };
}

/** A Request as a server receives it: with the Host header that fetch adds on the wire. */
export function asReceived(request: Request): Request {
  if (!request.headers.has('host')) request.headers.set('host', new URL(request.url).host);
  return request;
}

/** Upstream requests that could have changed data. */
export function writes(helpdesk: FakeHelpdesk) {
  return helpdesk.log.filter((entry) => entry.method !== 'GET' && entry.method !== 'HEAD');
}

export function text(result: CallToolResult): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

export const REF = /\(ref [0-9a-f]{8}\)$/;
