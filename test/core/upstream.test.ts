import { describe, expect, it } from 'vitest';
import {
  UpstreamBlockedError,
  UpstreamHttpError,
  UpstreamTimeoutError,
  createUpstreamClient,
  type UpstreamClientOptions,
  type UpstreamEvent,
} from '../../src/core';

const BASE = 'https://api.example.com';

function stub(respond: (request: Request) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const seen: Request[] = [];
  return {
    seen,
    fetch: async (request: Request) => {
      seen.push(request);
      return respond(request);
    },
  };
}

function client(overrides: Partial<UpstreamClientOptions> = {}) {
  const upstream = stub();
  const events: UpstreamEvent[] = [];
  const c = createUpstreamClient({
    baseUrl: BASE,
    rules: [
      { method: 'GET', path: '/v1/items' },
      { method: 'GET', path: '/v1/items/:id' },
    ],
    credential: 'read-key-123',
    readOnly: true,
    fetch: upstream.fetch,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return { c, seen: upstream.seen, events };
}

describe('upstream client: what it sends', () => {
  it('sends an allowlisted read with the credential in the Authorization header only', async () => {
    const { c, seen } = client();
    await expect(c.get('/v1/items/:id', { params: { id: 'A-1' }, query: { expand: 'owner', skip: undefined } })).resolves.toEqual({
      ok: true,
    });
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.method).toBe('GET');
    expect(request.url).toBe('https://api.example.com/v1/items/A-1?expand=owner');
    expect(request.headers.get('authorization')).toBe('Bearer read-key-123');
    expect(request.redirect).toBe('manual');
  });

  it('keeps a path prefix in the base URL', async () => {
    const upstream = stub();
    const c = createUpstreamClient({
      baseUrl: 'https://example.com/api/',
      rules: [{ method: 'GET', path: '/v1/items' }],
      credential: 'k',
      readOnly: true,
      fetch: upstream.fetch,
    });
    await c.get('/v1/items');
    expect(upstream.seen[0]!.url).toBe('https://example.com/api/v1/items');
  });

  it('records each call for the audit log without the credential', async () => {
    const { c, events } = client();
    await c.get('/v1/items');
    expect(events).toEqual([expect.objectContaining({ method: 'GET', path: '/v1/items', status: 200 })]);
    expect(JSON.stringify(events)).not.toContain('read-key-123');
  });
});

describe('upstream client: what it blocks before anything is sent', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('blocks %s from a read-only client', async (method) => {
    const { c, seen, events } = client();
    await expect(c.request(method, '/v1/items/:id', { params: { id: 'A-1' }, body: { status: 'closed' } })).rejects.toBeInstanceOf(
      UpstreamBlockedError,
    );
    expect(seen).toHaveLength(0);
    expect(events[0]!.blocked).toMatch(/read-only/);
  });

  it('refuses to build a read-only client whose rules allow a write', () => {
    expect(() => client({ rules: [{ method: 'DELETE', path: '/v1/items/:id' }] })).toThrow(/read-only/);
  });

  it('blocks paths that are not on the allowlist', async () => {
    const { c, seen } = client();
    await expect(c.get('/v1/admin/export')).rejects.toThrow(/not on this tool's allowlist/);
    await expect(c.request('HEAD', '/v1/items')).rejects.toThrow(/not on this tool's allowlist/);
    expect(seen).toHaveLength(0);
  });

  it.each(['..', '.', '../admin', 'a/b', '%2e%2e', 'a?b=c', 'a#b', '', 'x'.repeat(129)])(
    'blocks the path parameter %j',
    async (id) => {
      const { c, seen } = client();
      await expect(c.get('/v1/items/:id', { params: { id } })).rejects.toBeInstanceOf(UpstreamBlockedError);
      expect(seen).toHaveLength(0);
    },
  );

  it('blocks missing and unknown path parameters', async () => {
    const { c, seen } = client();
    await expect(c.get('/v1/items/:id', { params: {} })).rejects.toThrow(/path parameter "id"/);
    await expect(c.get('/v1/items/:id', { params: { id: 'A-1', owner: 'x' } })).rejects.toThrow(/unknown path parameter "owner"/);
    expect(seen).toHaveLength(0);
  });

  it('blocks a body on a read', async () => {
    const { c, seen } = client();
    await expect(c.request('GET', '/v1/items', { body: { q: 1 } })).rejects.toThrow(/can't carry a body/);
    expect(seen).toHaveLength(0);
  });

  it('only accepts https base URLs (plain http only on loopback) without credentials', () => {
    expect(() => client({ baseUrl: 'http://api.example.com' })).toThrow(/https/);
    expect(() => client({ baseUrl: 'https://user:pw@api.example.com' })).toThrow(/credentials/);
    expect(() => client({ baseUrl: 'https://api.example.com/?token=x' })).toThrow(/query/);
    expect(() => client({ baseUrl: 'http://127.0.0.1:9000' })).not.toThrow();
  });
});

describe('upstream client: what it does with the answer', () => {
  it('does not follow redirects', async () => {
    const upstream = stub(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }));
    const { c } = client({ fetch: upstream.fetch });
    await expect(c.get('/v1/items')).rejects.toMatchObject({ name: 'UpstreamHttpError', status: 302 });
    expect(upstream.seen).toHaveLength(1);
  });

  it('caps the response size', async () => {
    const upstream = stub(() => new Response('x'.repeat(2048)));
    const { c } = client({ fetch: upstream.fetch, maxResponseBytes: 1024 });
    await expect(c.get('/v1/items')).rejects.toThrow(/larger than 1024 bytes/);
  });

  it('gives up after the timeout', async () => {
    const hang = (request: Request) =>
      new Promise<Response>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)));
    const { c, events } = client({ fetch: hang, timeoutMs: 20 });
    await expect(c.get('/v1/items')).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(events[0]!.failure).toBe('timeout');
  });

  it('rejects a body that is not JSON', async () => {
    const upstream = stub(() => new Response('<html>oops</html>'));
    const { c } = client({ fetch: upstream.fetch });
    await expect(c.get('/v1/items')).rejects.toBeInstanceOf(UpstreamHttpError);
  });
});
