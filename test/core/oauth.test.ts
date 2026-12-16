import { describe, expect, it } from 'vitest';
import {
  KvOAuthStore,
  UpstreamGrantError,
  UpstreamTokenError,
  clientFromMetadataDocument,
  createClientRegistry,
  createKeyring,
  createMemoryOAuthStore,
  createMemoryStorage,
  durableObjectOAuthStore,
  exchangeUpstreamCode,
  isDefaultRedirectUri,
  isMetadataDocumentUrl,
  isPkceValue,
  matchesRegisteredRedirect,
  parseRedirectUri,
  parseRedirectUriList,
  parseRegisteredClients,
  refreshUpstreamTokens,
  serveOAuthStoreRequest,
  upstreamAuthorizeUrl,
  verifyPkce,
  type FetchFn,
  type UpstreamOAuthConfig,
} from '../../src/core';

const SECRET = 'unit-test-secret-0123456789abcdef0123';

describe('keyring', () => {
  it('opens what it sealed, for the same purpose only', async () => {
    const keyring = createKeyring(SECRET);
    const sealed = await keyring.seal('access_token', { sub: 'u_1' });
    expect(await keyring.open('access_token', sealed)).toEqual({ sub: 'u_1' });
    expect(await keyring.open('consent', sealed)).toBeUndefined();
    expect(await createKeyring(`${SECRET}x`).open('access_token', sealed)).toBeUndefined();
  });

  it('refuses tampered or malformed text', async () => {
    const keyring = createKeyring(SECRET);
    const sealed = await keyring.seal('stored', 'hello');
    const flipped = sealed.slice(0, 20) + (sealed[20] === 'A' ? 'B' : 'A') + sealed.slice(21);
    expect(await keyring.open('stored', flipped)).toBeUndefined();
    expect(await keyring.open('stored', 'not sealed!')).toBeUndefined();
    expect(await keyring.open('stored', '')).toBeUndefined();
  });

  it('needs a secret of 32 bytes or more', () => {
    expect(() => createKeyring('too short')).toThrow(/32 bytes/);
  });
});

describe('PKCE', () => {
  it('matches the RFC 7636 example', async () => {
    expect(await verifyPkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(await verifyPkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXl', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
  });

  it('accepts 43 to 128 unreserved characters', () => {
    expect(isPkceValue('a'.repeat(43))).toBe(true);
    expect(isPkceValue('a'.repeat(128))).toBe(true);
    expect(isPkceValue('a'.repeat(42))).toBe(false);
    expect(isPkceValue('a'.repeat(129))).toBe(false);
    expect(isPkceValue(`${'a'.repeat(42)}+`)).toBe(false);
    expect(isPkceValue(null)).toBe(false);
  });
});

describe('OAuth store', () => {
  it('takes a value once, even when asked twice at the same time', async () => {
    const store = createMemoryOAuthStore();
    await store.put('code:1', 'grant', 60);
    const results = await Promise.all([store.take('code:1'), store.take('code:1')]);
    expect(results.filter((value) => value === 'grant')).toHaveLength(1);
    expect(await store.get('code:1')).toBeUndefined();
  });

  it('swaps only from the expected value', async () => {
    const store = createMemoryOAuthStore();
    await store.put('grant:1', 'v1', 60);
    const results = await Promise.all([store.swap('grant:1', 'v1', 'v2a', 60), store.swap('grant:1', 'v1', 'v2b', 60)]);
    expect(results.sort()).toEqual([false, true]);
    expect(['v2a', 'v2b']).toContain(await store.get('grant:1'));
    expect(await store.swap('missing', 'v1', 'v2', 60)).toBe(false);
  });

  it('forgets values once they expire, and sweeps them', async () => {
    let now = 1_000_000;
    const storage = createMemoryStorage();
    const store = new KvOAuthStore(storage, () => now);
    await store.put('short', 'a', 10);
    await store.put('long', 'b', 100);
    now += 11_000;
    expect(await store.get('short')).toBeUndefined();
    expect(await store.take('short')).toBeUndefined();
    await store.put('short2', 'c', 10);
    now += 11_000;
    expect(await store.sweep()).toBe(1);
    expect([...(await storage.list()).keys()]).toEqual(['long']);
  });

  it('works the same through a Durable Object', async () => {
    const backing = createMemoryOAuthStore();
    const calls: string[] = [];
    const store = durableObjectOAuthStore({
      idFromName: (name) => {
        calls.push(name);
        return name;
      },
      get: () => ({ fetch: (request: Request) => serveOAuthStoreRequest(backing, request) }),
    });
    await store.put('k', 'v1', 60);
    expect(await store.get('k')).toBe('v1');
    expect(await store.swap('k', 'nope', 'v2', 60)).toBe(false);
    expect(await store.swap('k', 'v1', 'v2', 60)).toBe(true);
    expect(await store.take('k')).toBe('v2');
    expect(await store.take('k')).toBeUndefined();
    await store.put('gone', 'x', 60);
    await store.delete('gone');
    expect(await store.get('gone')).toBeUndefined();
    expect(new Set(calls)).toEqual(new Set(['oauth']));
  });

  it('refuses malformed store calls', async () => {
    const store = createMemoryOAuthStore();
    const post = (body: string) => serveOAuthStoreRequest(store, new Request('https://oauth-store.internal/', { method: 'POST', body }));
    expect((await post('not json')).status).toBe(400);
    expect((await post(JSON.stringify({ op: 'put', key: 'k', value: 'v' }))).status).toBe(400);
    expect((await post(JSON.stringify({ op: 'drop', key: 'k' }))).status).toBe(400);
    expect((await post(JSON.stringify({ op: 'get', key: 'k'.repeat(600) }))).status).toBe(400);
  });
});

describe('redirect URIs', () => {
  it('takes https, and http on loopback only', () => {
    expect(parseRedirectUri('https://app.example.com/cb')).toBeDefined();
    expect(parseRedirectUri('http://localhost:3000/cb')).toBeDefined();
    expect(parseRedirectUri('http://[::1]:3000/cb')).toBeDefined();
    expect(parseRedirectUri('http://app.example.com/cb')).toBeUndefined();
    expect(parseRedirectUri('https://app.example.com/cb#x')).toBeUndefined();
    expect(parseRedirectUri('https://user:pw@app.example.com/cb')).toBeUndefined();
    expect(parseRedirectUri('javascript:alert(1)')).toBeUndefined();
    expect(parseRedirectUri(`https://app.example.com/${'a'.repeat(600)}`)).toBeUndefined();
  });

  it("allows Claude's and ChatGPT's callbacks and loopback by default", () => {
    expect(isDefaultRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isDefaultRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(true);
    expect(isDefaultRedirectUri('https://chatgpt.com/connector/oauth/abc_123')).toBe(true);
    expect(isDefaultRedirectUri('http://127.0.0.1:9999/anything')).toBe(true);
    expect(isDefaultRedirectUri('https://claude.ai/api/mcp/auth_callback/')).toBe(false);
    expect(isDefaultRedirectUri('https://chatgpt.com/connector/oauth/abc/../x')).toBe(false);
    expect(isDefaultRedirectUri('https://evil.example/cb')).toBe(false);
  });

  it('matches exactly, except for the port of a loopback address', () => {
    const registered = ['http://localhost/callback', 'https://app.example.com/cb'];
    expect(matchesRegisteredRedirect('http://localhost:61234/callback', registered)).toBe(true);
    expect(matchesRegisteredRedirect('http://localhost:61234/other', registered)).toBe(false);
    expect(matchesRegisteredRedirect('http://127.0.0.1:61234/callback', registered)).toBe(false);
    expect(matchesRegisteredRedirect('https://app.example.com/cb', registered)).toBe(true);
    expect(matchesRegisteredRedirect('https://app.example.com:8443/cb', registered)).toBe(false);
    expect(matchesRegisteredRedirect('https://app.example.com/cb?x=1', registered)).toBe(false);
  });

  it('checks the redirect URI settings', () => {
    expect(parseRedirectUriList(' https://a.example/cb , http://localhost/cb ')).toEqual(['https://a.example/cb', 'http://localhost/cb']);
    expect(() => parseRedirectUriList('http://a.example/cb')).toThrow(/OAUTH_REDIRECT_URIS/);
    expect(() => parseRegisteredClients('[{"client_id":"dcr.x","client_name":"X","redirect_uris":["https://a.example/cb"]}]')).toThrow(
      /OAUTH_CLIENTS/,
    );
    expect(() =>
      parseRegisteredClients('[{"client_id":"x","client_name":"X","redirect_uris":["https://a.example/cb"]},{"client_id":"x","client_name":"Y","redirect_uris":["https://a.example/cb"]}]'),
    ).toThrow(/duplicate/);
    expect(() => parseRegisteredClients('{')).toThrow(/OAUTH_CLIENTS/);
  });
});

describe('client metadata documents', () => {
  const doc = (extra: Record<string, unknown> = {}) => ({
    client_id: 'https://app.example.com/oauth/client.json',
    client_name: 'App',
    redirect_uris: ['https://app.example.com/cb'],
    ...extra,
  });

  it('takes only plain https URLs with a path as client ids', () => {
    expect(isMetadataDocumentUrl('https://app.example.com/oauth/client.json')).toBe(true);
    for (const id of [
      'http://app.example.com/client.json',
      'https://app.example.com/',
      'https://app.example.com:8443/client.json',
      'https://app.example.com/client.json?x=1',
      'https://127.0.0.1/client.json',
      'https://localhost/client.json',
      'https://[::1]/client.json',
      'https://intranet/client.json',
      'https://APP.example.com/client.json',
      'https://app.example.com/a/../client.json',
    ]) {
      expect(isMetadataDocumentUrl(id), id).toBe(false);
    }
  });

  it('accepts public clients, including ones that also offer private_key_jwt', () => {
    expect(clientFromMetadataDocument(doc().client_id, doc())).toMatchObject({ kind: 'metadata_document', name: 'App' });
    expect(
      clientFromMetadataDocument(
        doc().client_id,
        doc({ token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }),
      ),
    ).toBeDefined();
  });

  it('refuses documents it cannot use', () => {
    const id = doc().client_id;
    expect(clientFromMetadataDocument(id, doc({ client_id: 'https://other.example.com/client.json' }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, doc({ token_endpoint_auth_method: 'private_key_jwt' }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, doc({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, doc({ grant_types: ['client_credentials'] }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, doc({ client_name: '' }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, doc({ redirect_uris: ['http://app.example.com/cb'] }))).toBeUndefined();
    expect(clientFromMetadataDocument(id, [])).toBeUndefined();
  });

  it('caches documents as their headers allow, and refuses redirects and errors', async () => {
    let now = 0;
    const fetched: string[] = [];
    const responses: Record<string, () => Response> = {
      'https://a.example.com/c.json': () =>
        Response.json(doc({ client_id: 'https://a.example.com/c.json' }), { headers: { 'cache-control': 'max-age=600' } }),
      'https://b.example.com/c.json': () =>
        Response.json(doc({ client_id: 'https://b.example.com/c.json' }), { headers: { 'cache-control': 'no-store' } }),
      'https://c.example.com/c.json': () => new Response(null, { status: 302, headers: { location: 'https://a.example.com/c.json' } }),
      'https://d.example.com/c.json': () => new Response('x'.repeat(40_000)),
    };
    const fetch: FetchFn = async (request) => {
      fetched.push(request.url);
      return responses[request.url]!();
    };
    const registry = createClientRegistry({ keyring: createKeyring(SECRET), fetch, now: () => now });

    await registry.resolve('https://a.example.com/c.json');
    await registry.resolve('https://a.example.com/c.json');
    now += 601_000;
    await registry.resolve('https://a.example.com/c.json');
    await registry.resolve('https://b.example.com/c.json');
    await registry.resolve('https://b.example.com/c.json');
    expect(fetched).toEqual([
      'https://a.example.com/c.json',
      'https://a.example.com/c.json',
      'https://b.example.com/c.json',
      'https://b.example.com/c.json',
    ]);
    expect(await registry.resolve('https://c.example.com/c.json')).toBeUndefined();
    expect(await registry.resolve('https://d.example.com/c.json')).toBeUndefined();
    expect(await registry.resolve('https://e.example.com/c.json')).toBeUndefined();
  });

  it('only sends codes where both the client and the policy allow', async () => {
    const registry = createClientRegistry({
      keyring: createKeyring(SECRET),
      extraRedirectUris: ['https://portal.example.com/cb'],
      fetch: async () =>
        Response.json({
          client_id: 'https://app.example.com/c.json',
          client_name: 'App',
          redirect_uris: ['https://app.example.com/cb', 'https://portal.example.com/cb', 'https://claude.ai/api/mcp/auth_callback'],
        }),
      now: () => 0,
    });
    const client = (await registry.resolve('https://app.example.com/c.json'))!;
    expect(registry.allowsRedirect(client, 'https://app.example.com/cb')).toBe(false);
    expect(registry.allowsRedirect(client, 'https://portal.example.com/cb')).toBe(true);
    expect(registry.allowsRedirect(client, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(registry.allowsRedirect(client, 'https://chatgpt.com/connector_platform_oauth_redirect')).toBe(false);
  });
});

describe('dynamic registration', () => {
  const keyring = createKeyring(SECRET);
  const registry = createClientRegistry({ keyring, now: () => 1_700_000_000_000 });

  it('issues a sealed client id that resolves without storage', async () => {
    const result = await registry.register({ client_name: 'Some IDE', redirect_uris: ['http://localhost:7777/cb'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toMatchObject({ token_endpoint_auth_method: 'none', client_name: 'Some IDE' });
    const client = await registry.resolve(result.body.client_id as string);
    expect(client).toMatchObject({ kind: 'dynamic', name: 'Some IDE', redirectUris: ['http://localhost:7777/cb'] });
    expect(client!.label).toMatch(/^dcr:[A-Za-z0-9_-]{12}$/);
  });

  it('refuses tampered ids, blocked redirect URIs, and other flows', async () => {
    const result = await registry.register({ redirect_uris: ['http://localhost:7777/cb'] });
    if (!result.ok) throw new Error('registration failed');
    const id = result.body.client_id as string;
    expect(result.body.client_name).toBe('localhost:7777');
    expect(await registry.resolve(`${id.slice(0, -2)}AA`)).toBeUndefined();
    expect(await createClientRegistry({ keyring: createKeyring(`${SECRET}2`), now: () => 0 }).resolve(id)).toBeUndefined();

    expect(await registry.register({ redirect_uris: ['https://evil.example/cb'] })).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
    expect(await registry.register({ redirect_uris: [] })).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
    expect(await registry.register({ redirect_uris: ['http://localhost/cb'], grant_types: ['client_credentials'] })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    });
    const off = createClientRegistry({ keyring, dynamicRegistration: false, now: () => 0 });
    expect(await off.register({ redirect_uris: ['http://localhost/cb'] })).toMatchObject({ ok: false });
    expect(await off.resolve(id)).toBeUndefined();
  });
});

describe('upstream OAuth client', () => {
  const sent: Request[] = [];
  const config = (answer: () => Response, extra: Partial<UpstreamOAuthConfig> = {}): UpstreamOAuthConfig => ({
    name: 'Upstream',
    authorizeUrl: 'https://id.example.com/authorize',
    tokenUrl: 'https://id.example.com/token',
    clientId: 'my client',
    clientSecret: 's3cret:+',
    scopes: (granted) => granted.map((scope) => `api.${scope}`),
    fetch: async (request) => {
      sent.push(request);
      return answer();
    },
    ...extra,
  });

  it('builds the sign-in URL with PKCE and mapped scopes', () => {
    const url = new URL(
      upstreamAuthorizeUrl(config(() => new Response()), {
        redirectUri: 'https://mcp.example.com/oauth/callback',
        state: 'st',
        scopes: ['read', 'write'],
        codeChallenge: 'ch',
      }),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'my client',
      redirect_uri: 'https://mcp.example.com/oauth/callback',
      state: 'st',
      scope: 'api.read api.write',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
  });

  it('swaps a code with HTTP Basic client auth', async () => {
    sent.length = 0;
    const tokens = await exchangeUpstreamCode(
      config(() => Response.json({ access_token: 'at', refresh_token: 'rt', token_type: 'bearer', expires_in: 600 })),
      { code: 'c', redirectUri: 'https://mcp.example.com/oauth/callback', codeVerifier: 'v' },
      1_000,
    );
    expect(tokens).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresAt: 601_000 });
    const request = sent[0]!;
    expect(request.headers.get('authorization')).toBe(`Basic ${btoa('my%20client:s3cret%3A%2B')}`);
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      grant_type: 'authorization_code',
      code: 'c',
      redirect_uri: 'https://mcp.example.com/oauth/callback',
      code_verifier: 'v',
    });
  });

  it('can send the secret in the body, and reads form-encoded answers', async () => {
    sent.length = 0;
    const tokens = await refreshUpstreamTokens(
      config(
        () =>
          new Response('access_token=at2&token_type=bearer', {
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
          }),
        { clientAuth: 'post' },
      ),
      'rt-old',
      0,
    );
    expect(tokens).toEqual({ accessToken: 'at2', refreshToken: 'rt-old' });
    const form = Object.fromEntries(new URLSearchParams(await sent[0]!.text()));
    expect(form).toMatchObject({ client_id: 'my client', client_secret: 's3cret:+', grant_type: 'refresh_token' });
    expect(sent[0]!.headers.get('authorization')).toBeNull();
  });

  it('tells a refused grant from other failures', async () => {
    const refuse = config(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refreshUpstreamTokens(refuse, 'rt', 0)).rejects.toBeInstanceOf(UpstreamGrantError);
    for (const answer of [
      () => Response.json({ error: 'invalid_client' }, { status: 401 }),
      () => new Response('down', { status: 503 }),
      () => Response.json({ token_type: 'bearer' }),
      () => Response.json({ access_token: 'x', token_type: 'mac' }),
      () => new Response('x'.repeat(70_000)),
    ]) {
      await expect(refreshUpstreamTokens(config(answer), 'rt', 0)).rejects.toBeInstanceOf(UpstreamTokenError);
    }
    const offline = config(() => {
      throw new TypeError('fetch failed');
    });
    await expect(refreshUpstreamTokens(offline, 'rt', 0)).rejects.toThrow(/network/);
  });
});
