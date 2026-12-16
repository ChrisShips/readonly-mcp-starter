import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/example/app';
import worker from '../../src/example/worker';
import { KEYS, REF, asReceived, connect, harness, testEnv, text } from '../helpers';

const post = (url: string, headers: Record<string, string> = {}) =>
  asReceived(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );

describe('HTTP entry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers 401 without a key, and logs why', async () => {
    const h = harness();
    const response = await h.app.fetch(post('http://mcp.test/mcp'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer /);
    expect(h.audit.at(-1)).toMatchObject({ event: 'auth_failed', reason: 'missing_key' });
  });

  it('answers 401 for an unknown key and never logs the key', async () => {
    const h = harness();
    const response = await h.app.fetch(post('http://mcp.test/mcp', { authorization: 'Bearer mcp_not_a_real_key_123' }));
    expect(response.status).toBe(401);
    expect(h.audit.at(-1)).toMatchObject({ event: 'auth_failed', reason: 'unknown_key' });
    expect(JSON.stringify(h.audit)).not.toContain('mcp_not_a_real_key_123');
  });

  it('answers 403 to a Host outside ALLOWED_HOSTS', async () => {
    const h = harness();
    const response = await h.app.fetch(post('http://rebound.example/mcp', { authorization: `Bearer ${KEYS.alphaViewer}` }));
    expect(response.status).toBe(403);
  });

  it('serves /healthz and 404s everything else', async () => {
    const h = harness();
    expect((await h.app.fetch(new Request('http://mcp.test/healthz'))).status).toBe(200);
    expect((await h.app.fetch(new Request('http://mcp.test/admin'))).status).toBe(404);
  });

  it('serves the OpenAI domain token as plain text, with no key', async () => {
    const h = harness({ env: { OPENAI_APPS_CHALLENGE: 'oa-test-token-123' } });
    const url = 'http://mcp.test/.well-known/openai-apps-challenge';
    const response = await h.app.fetch(asReceived(new Request(url)));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe('oa-test-token-123');
    expect((await h.app.fetch(asReceived(new Request(url, { method: 'POST' })))).status).toBe(405);
    const elsewhere = asReceived(new Request('http://rebound.example/.well-known/openai-apps-challenge'));
    expect((await h.app.fetch(elsewhere)).status).toBe(403);
    expect((await harness().app.fetch(asReceived(new Request(url)))).status).toBe(404);
  });

  it('refuses a domain token pasted with a space in it', () => {
    expect(() => createApp(testEnv({ OPENAI_APPS_CHALLENGE: 'oa test' }), { audit: () => {} })).toThrow(/OPENAI_APPS_CHALLENGE/);
  });

  it('keeps keys out of the audit log over a whole session', async () => {
    const h = harness();
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: { action: 'accept', content: { confirm: true } } });
    await client.callTool({ name: 'list_tickets', arguments: {} });
    await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1001', status: 'pending' } });
    const log = JSON.stringify(h.audit);
    for (const secret of [...Object.values(KEYS), 'hd_demo_alpha_read', 'hd_demo_alpha_write', testEnv().CONFIRMATION_KEY!]) {
      expect(log).not.toContain(secret);
    }
  });

  it('hides upstream failures behind a reference id', async () => {
    const h = harness({ upstreamFetch: async () => new Response('upstream stack trace: token=abc123', { status: 502 }) });
    const { client } = await connect(h.app, KEYS.alphaViewer);
    const result = await client.callTool({ name: 'list_tickets', arguments: {} });
    expect(text(result)).toMatch(/^The upstream system returned an error\. /);
    expect(text(result)).toMatch(REF);
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  it('refuses to start when the settings do not line up', () => {
    const audit = () => {};
    expect(() => createApp(testEnv({ MCP_API_KEYS: undefined }), { audit })).toThrow(/MCP_API_KEYS/);
    expect(() => createApp(testEnv({ UPSTREAM_KEYS: JSON.stringify({ alpha: { read: 'hd_demo_alpha_read' } }) }), { audit })).toThrow(
      /tenant beta/,
    );
    expect(() => createApp(testEnv({ CONFIRMATION_KEY: 'too-short' }), { audit })).toThrow(/32 bytes/);
  });

  it('answers 500 without details when the Worker is misconfigured', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      logged.push(line);
    });
    const response = await worker.fetch(new Request('http://localhost/mcp'), {});
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/MCP_API_KEYS/);
    expect(logged.join('\n')).toMatch(/MCP_API_KEYS is not set/);
  });
});
