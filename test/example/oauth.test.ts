import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/example/app';
import worker from '../../src/example/worker';
import { KEYS, YES, asReceived, connect, sha256, text } from '../helpers';
import {
  Browser,
  CHATGPT_CALLBACK,
  CHATGPT_CLIENT,
  CLAUDE_CALLBACK,
  CLAUDE_CLIENT,
  CLAUDE_CODE_CLIENT,
  MCP_ORIGIN,
  MCP_URL,
  TestOAuthProvider,
  authorizeUrl,
  codeFor,
  connectWithSignIn,
  oauthEnv,
  oauthHarness,
  pkce,
  tokenRequest,
} from '../oauth-helpers';

type Listed = { tickets: { id: string }[] };

const mcpPost = (url = MCP_URL, headers: Record<string, string> = {}) =>
  asReceived(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );

async function getJson(h: ReturnType<typeof oauthHarness>, path: string) {
  const response = await h.fetch(MCP_ORIGIN + path);
  return { response, body: (await response.json()) as Record<string, unknown> };
}

describe('per-user sign-in: discovery', () => {
  it('publishes resource metadata at the path-aware and root URLs', async () => {
    const h = oauthHarness();
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const { response, body } = await getJson(h, path);
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(body).toEqual({
        resource: MCP_URL,
        authorization_servers: [MCP_ORIGIN],
        scopes_supported: ['read', 'write'],
        bearer_methods_supported: ['header'],
        resource_name: 'Helpdesk',
      });
    }
  });

  it('publishes authorization server metadata that Claude and ChatGPT accept', async () => {
    const { body } = await getJson(oauthHarness(), '/.well-known/oauth-authorization-server');
    expect(body).toMatchObject({
      issuer: MCP_ORIGIN,
      authorization_endpoint: `${MCP_ORIGIN}/oauth/authorize`,
      token_endpoint: `${MCP_ORIGIN}/oauth/token`,
      registration_endpoint: `${MCP_ORIGIN}/oauth/register`,
      revocation_endpoint: `${MCP_ORIGIN}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['read', 'write', 'offline_access'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it('offers only the read scope when writes are off', async () => {
    const h = oauthHarness({ env: { CONFIRMATION_KEY: undefined } });
    expect((await getJson(h, '/.well-known/oauth-protected-resource/mcp')).body.scopes_supported).toEqual(['read']);
  });

  it('answers 401 with a challenge that points at the metadata', async () => {
    const h = oauthHarness();
    const missing = await h.app.fetch(mcpPost());
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="read write"`,
    );
    const invalid = await h.app.fetch(mcpPost(MCP_URL, { authorization: `Bearer at1.${'x'.repeat(60)}` }));
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toMatch(/, error="invalid_token", error_description="[^"]+"$/);
    expect(h.audit.at(-1)).toMatchObject({ event: 'auth_failed', reason: 'invalid_token' });
  });
});

describe('per-user sign-in: connecting', () => {
  it("signs in through Claude's metadata document and works with the person's own access", async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client, callback, prompts } = await connectWithSignIn(h, provider, 'u_sam', { answer: YES });

    expect(callback.origin + callback.pathname).toBe(CLAUDE_CALLBACK);
    expect(callback.searchParams.get('iss')).toBe(MCP_ORIGIN);
    expect(h.metadataFetches).toEqual([CLAUDE_CLIENT]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('update_ticket_status');

    const listed = (await client.callTool({ name: 'list_tickets', arguments: { limit: 50 } })).structuredContent as Listed;
    expect(listed.tickets).toHaveLength(7);
    expect(listed.tickets.every((ticket) => ticket.id.startsWith('T-1'))).toBe(true);

    const changed = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1001', status: 'pending' } });
    expect(changed.isError).toBeFalsy();
    expect(prompts).toHaveLength(1);

    // Every helpdesk call went out with Sam's own token, never a shared key.
    const apiCalls = h.helpdesk.log.filter((entry) => entry.path.startsWith('/v1/'));
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(apiCalls.every((entry) => entry.key === 'u_sam')).toBe(true);
    expect(h.audit.find((event) => event.event === 'tool_call' && event.tool === 'update_ticket_status' && event.outcome === 'ok')).toMatchObject({
      user: 'u_sam',
      tenant: 'alpha',
      role: 'editor',
      key: expect.stringMatching(/^oauth\./),
    });
  });

  it('signs in Claude Code over loopback, on whatever port it picked', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({
      redirectUrl: 'http://localhost:53682/callback',
      clientMetadataUrl: CLAUDE_CODE_CLIENT,
    });
    const { client, callback } = await connectWithSignIn(h, provider, 'u_kim');
    expect(callback.host).toBe('localhost:53682');
    const listed = (await client.callTool({ name: 'list_tickets', arguments: { limit: 50 } })).structuredContent as Listed;
    expect(listed.tickets.map((ticket) => ticket.id)).toEqual(expect.arrayContaining(['T-2001']));
    expect(listed.tickets.every((ticket) => ticket.id.startsWith('T-2'))).toBe(true);
  });

  it("accepts ChatGPT's metadata document, which also offers private_key_jwt", async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CHATGPT_CALLBACK, clientMetadataUrl: CHATGPT_CLIENT });
    const { client, callback } = await connectWithSignIn(h, provider, 'u_sam');
    expect(callback.searchParams.get('iss')).toBe(MCP_ORIGIN);
    const stats = await client.callTool({ name: 'count_tickets', arguments: { from: '2026-12-01', to: '2026-12-16' } });
    expect(stats.isError, text(stats)).toBeFalsy();
  });

  it('registers clients that have no metadata document', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: 'http://127.0.0.1:8123/cb', name: 'Some IDE' });
    const { client } = await connectWithSignIn(h, provider, 'u_kim');
    expect(provider.clientInformation()?.client_id).toMatch(/^dcr\./);
    const listed = (await client.callTool({ name: 'list_tickets', arguments: { limit: 50 } })).structuredContent as Listed;
    expect(listed.tickets).toHaveLength(4);
  });

  it('gives a viewer the read tools only, even when the client asked for write', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client } = await connectWithSignIn(h, provider, 'u_lee');
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('update_ticket_status');
    expect(provider.tokens()?.scope).toBe('read write');
  });

  it('turns away people outside OAUTH_TENANTS', async () => {
    const h = oauthHarness({ env: { OAUTH_TENANTS: 'alpha' } });
    const { challenge } = pkce();
    const callback = await new Browser(h).signIn(
      authorizeUrl({ client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, state: 's1' }),
      'u_kim',
    );
    expect(callback.searchParams.get('error')).toBe('access_denied');
    expect(callback.searchParams.get('state')).toBe('s1');
    expect(callback.searchParams.get('iss')).toBe(MCP_ORIGIN);
  });

  it('still accepts MCP API keys next to sign-in', async () => {
    const h = oauthHarness();
    const { client } = await connect(h.app, KEYS.alphaViewer);
    expect((await client.callTool({ name: 'list_tickets', arguments: {} })).isError).toBeFalsy();
  });

  it('runs with sign-in alone, without API keys', async () => {
    const h = oauthHarness({ env: { MCP_API_KEYS: undefined, UPSTREAM_KEYS: undefined } });
    const response = await h.app.fetch(mcpPost(MCP_URL, { authorization: `Bearer ${KEYS.alphaViewer}` }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: 'Sign in to use this server.' });
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client } = await connectWithSignIn(h, provider, 'u_sam');
    expect((await client.callTool({ name: 'list_tickets', arguments: {} })).isError).toBeFalsy();
  });
});

describe('per-user sign-in: staying signed in', () => {
  it('refreshes an expired access token and rotates the refresh token', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client } = await connectWithSignIn(h, provider, 'u_sam');
    const before = provider.tokens()!;
    expect(before.expires_in).toBe(3570);

    h.clock.advance(3600);
    expect((await client.callTool({ name: 'list_tickets', arguments: {} })).isError).toBeFalsy();
    const after = provider.tokens()!;
    expect(after.access_token).not.toBe(before.access_token);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    // The helpdesk token had expired too, so it was refreshed upstream as well.
    expect(h.helpdesk.log.filter((entry) => entry.path === '/oauth/token')).toHaveLength(2);
  });

  it('answers a retried refresh with the same new token, and ends the connection on later reuse', async () => {
    const h = oauthHarness();
    const { code, verifier } = await codeFor(h, 'u_sam', { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK });
    const first = await tokenRequest(h, { grant_type: 'authorization_code', client_id: CLAUDE_CLIENT, code, code_verifier: verifier });
    const old = first.body.refresh_token as string;
    const refresh = (token: string) => tokenRequest(h, { grant_type: 'refresh_token', client_id: CLAUDE_CLIENT, refresh_token: token });

    const rotated = await refresh(old);
    expect(rotated.status).toBe(200);
    const retried = await refresh(old);
    expect(retried.body.refresh_token).toBe(rotated.body.refresh_token);

    h.clock.advance(121);
    expect((await refresh(old)).body).toMatchObject({ error: 'invalid_grant' });
    // Reuse after the grace period ends the whole connection, new token included.
    expect((await refresh(rotated.body.refresh_token as string)).body).toMatchObject({ error: 'invalid_grant' });
    expect(h.audit).toContainEqual(
      expect.objectContaining({ event: 'oauth_token', outcome: 'invalid_grant', reason: 'reuse_detected', user: 'u_sam' }),
    );
  });

  it('signs a person out at the next refresh once the helpdesk takes their access away', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client } = await connectWithSignIn(h, provider, 'u_sam');
    h.helpdesk.oauth.revokedUsers.add('u_sam');

    // Their own token stops working upstream at once.
    expect((await client.callTool({ name: 'list_tickets', arguments: {} })).isError).toBe(true);
    // At the next refresh the server ends the connection, and the client has to sign in again.
    h.clock.advance(3600);
    await expect(client.callTool({ name: 'list_tickets', arguments: {} })).rejects.toThrow();
    expect(h.audit).toContainEqual(
      expect.objectContaining({ event: 'oauth_token', outcome: 'invalid_grant', reason: 'upstream_refused', user: 'u_sam' }),
    );
  });

  it('revokes a connection on request (RFC 7009)', async () => {
    const h = oauthHarness();
    const { code, verifier } = await codeFor(h, 'u_sam', { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK });
    const tokens = (await tokenRequest(h, { grant_type: 'authorization_code', client_id: CLAUDE_CLIENT, code, code_verifier: verifier }))
      .body;
    const revoked = await h.fetch(`${MCP_ORIGIN}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.refresh_token as string, client_id: CLAUDE_CLIENT }),
    });
    expect(revoked.status).toBe(200);
    const after = await tokenRequest(h, { grant_type: 'refresh_token', client_id: CLAUDE_CLIENT, refresh_token: tokens.refresh_token as string });
    expect(after.body).toMatchObject({ error: 'invalid_grant' });
  });

  it("rejects an access token made for another server's audience", async () => {
    const h = oauthHarness();
    const { code, verifier } = await codeFor(h, 'u_sam', { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK });
    const tokens = (await tokenRequest(h, { grant_type: 'authorization_code', client_id: CLAUDE_CLIENT, code, code_verifier: verifier }))
      .body;
    // Same secret, different server: the audience check still refuses it.
    const other = oauthHarness({ env: { PUBLIC_URL: 'https://other.test' } });
    const response = await other.app.fetch(
      mcpPost('https://other.test/mcp', { authorization: `Bearer ${tokens.access_token as string}` }),
    );
    expect(response.status).toBe(401);
  });

  it('keeps tokens, codes, and secrets out of the audit log', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client, callback } = await connectWithSignIn(h, provider, 'u_sam');
    await client.callTool({ name: 'list_tickets', arguments: {} });
    const log = JSON.stringify(h.audit);
    const tokens = provider.tokens()!;
    for (const secret of [tokens.access_token, tokens.refresh_token!, callback.searchParams.get('code')!, 'demo-mcp-server-secret']) {
      expect(log).not.toContain(secret);
    }
    expect(log).not.toContain('hd_at.');
    expect(log).not.toContain('hd_rt.');
  });
});

describe('per-user sign-in: the consent page', () => {
  const claudeRequest = (extra: Record<string, string> = {}) =>
    authorizeUrl({
      client_id: CLAUDE_CLIENT,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: pkce().challenge,
      state: 'xyz',
      scope: 'read write offline_access',
      ...extra,
    });

  it('names the app and where it sends you, and refuses to be framed', async () => {
    const h = oauthHarness();
    const { response, html } = await new Browser(h).consent(claudeRequest());
    expect(response.status).toBe(200);
    expect(html).toContain('Allow Claude to use Helpdesk?');
    expect(html).toContain('The app’s details come from <strong>claude.ai</strong>.');
    expect(html).toContain('you’ll go back to <strong>claude.ai</strong>');
    expect(html).toContain('<li>Read tickets, customers, and ticket counts</li>');
    expect(html).toContain('<li>Change a ticket’s status, after you confirm each change</li>');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^__Host-oauth_csrf=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/,
    );
  });

  it('warns when the app runs on your own computer', async () => {
    const h = oauthHarness();
    const { html } = await new Browser(h).consent(
      authorizeUrl({ client_id: CLAUDE_CODE_CLIENT, redirect_uri: 'http://127.0.0.1:4000/callback', code_challenge: pkce().challenge }),
    );
    expect(html).toContain('This app runs on your own computer.');
    expect(html).toContain('<strong>127.0.0.1:4000</strong>');
  });

  it('says when an app named itself', async () => {
    const h = oauthHarness();
    const registered = await h.fetch(`${MCP_ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: '<b>Totally Claude</b>', redirect_uris: ['http://localhost:9000/cb'] }),
    });
    expect(registered.status).toBe(201);
    const { client_id } = (await registered.json()) as { client_id: string };
    const { html } = await new Browser(h).consent(
      authorizeUrl({ client_id, redirect_uri: 'http://localhost:9000/cb', code_challenge: pkce().challenge }),
    );
    expect(html).toContain('Allow &lt;b&gt;Totally Claude&lt;/b&gt; to use Helpdesk?');
    expect(html).toContain('The app chose this name itself.');
  });

  it('refuses an answer without the cookie the page set', async () => {
    const h = oauthHarness();
    const { sealed } = await new Browser(h).consent(claudeRequest());
    expect((await new Browser(h).answer(sealed!, 'allow')).status).toBe(403);
    const other = new Browser(h);
    await other.consent(claudeRequest());
    expect((await other.answer(sealed!, 'allow')).status).toBe(403);
  });

  it('refuses an answer posted from another site', async () => {
    const h = oauthHarness();
    const browser = new Browser(h);
    const { sealed } = await browser.consent(claudeRequest());
    expect((await browser.answer(sealed!, 'allow', { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('expires after ten minutes', async () => {
    const h = oauthHarness();
    const browser = new Browser(h);
    const { sealed } = await browser.consent(claudeRequest());
    h.clock.advance(601);
    expect((await browser.answer(sealed!, 'allow')).status).toBe(400);
  });

  it('sends access_denied, the state, and iss when the person cancels', async () => {
    const h = oauthHarness();
    const browser = new Browser(h);
    const { sealed } = await browser.consent(claudeRequest());
    const response = await browser.answer(sealed!, 'deny');
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(CLAUDE_CALLBACK);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ error: 'access_denied', state: 'xyz', iss: MCP_ORIGIN });
  });

  it('never redirects to a URI the client or the policy does not allow', async () => {
    const h = oauthHarness({
      documents: {
        'https://evil.example/client.json': {
          client_id: 'https://evil.example/client.json',
          client_name: 'Claude',
          redirect_uris: ['https://evil.example/cb'],
        },
      },
    });
    const browser = new Browser(h);
    for (const url of [
      claudeRequest({ redirect_uri: 'https://evil.example/cb' }),
      authorizeUrl({ client_id: 'https://evil.example/client.json', redirect_uri: 'https://evil.example/cb', code_challenge: pkce().challenge }),
      authorizeUrl({ client_id: 'not-a-client', redirect_uri: CLAUDE_CALLBACK, code_challenge: pkce().challenge }),
    ]) {
      const response = await browser.request(url);
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }
    const registered = await h.fetch(`${MCP_ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(registered.status).toBe(400);
    expect(await registered.json()).toMatchObject({ error: 'invalid_redirect_uri' });
  });

  it('sends request errors back to a trusted redirect URI', async () => {
    const h = oauthHarness();
    const response = await new Browser(h).request(claudeRequest({ code_challenge_method: 'plain' }));
    const location = new URL(response.headers.get('location')!);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ error: 'invalid_request', state: 'xyz', iss: MCP_ORIGIN });
  });

  it('ties the sign-in to the browser that approved it', async () => {
    const h = oauthHarness();
    const browser = new Browser(h);
    const { sealed } = await browser.consent(claudeRequest());
    const toHelpdesk = new URL((await browser.answer(sealed!, 'allow')).headers.get('location')!);
    toHelpdesk.searchParams.set('user', 'u_sam');
    const callback = (await h.fetch(toHelpdesk)).headers.get('location')!;
    expect((await new Browser(h).request(callback)).status).toBe(403);
    // The attempt used the flow up, so the right browser can't finish it either.
    expect((await browser.request(callback)).status).toBe(400);
  });

  it('serves the demo helpdesk sign-in page', async () => {
    const h = oauthHarness();
    const browser = new Browser(h);
    const { sealed } = await browser.consent(claudeRequest());
    const toHelpdesk = (await browser.answer(sealed!, 'allow')).headers.get('location')!;
    const page = await h.fetch(toHelpdesk);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Sign in as Sam');
  });
});

describe('per-user sign-in: token endpoint', () => {
  const claude = { clientId: CLAUDE_CLIENT, redirectUri: CLAUDE_CALLBACK };

  it('issues Bearer tokens once per code', async () => {
    const h = oauthHarness();
    const { code, verifier } = await codeFor(h, 'u_sam', claude);
    const form = { grant_type: 'authorization_code', client_id: CLAUDE_CLIENT, code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK, resource: MCP_URL };
    const first = await tokenRequest(h, form);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ token_type: 'Bearer', expires_in: 3570, scope: 'read write' });
    expect(first.body.access_token).toMatch(/^at1\./);
    expect(first.body.refresh_token).toMatch(/^rt1\./);
    expect((await tokenRequest(h, form)).body).toMatchObject({ error: 'invalid_grant' });
  });

  it('checks PKCE, the client, the redirect URI, and the resource', async () => {
    const h = oauthHarness();
    const cases: [Record<string, string>, string][] = [
      [{ code_verifier: pkce().verifier }, 'invalid_grant'],
      [{ client_id: CHATGPT_CLIENT }, 'invalid_grant'],
      [{ redirect_uri: 'https://claude.ai/other' }, 'invalid_grant'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ];
    for (const [change, error] of cases) {
      const { code, verifier } = await codeFor(h, 'u_sam', claude);
      const result = await tokenRequest(h, {
        grant_type: 'authorization_code',
        client_id: CLAUDE_CLIENT,
        code,
        code_verifier: verifier,
        ...change,
      });
      expect(result.body.error, JSON.stringify(change)).toBe(error);
    }
  });

  it('refuses other grant types and other encodings', async () => {
    const h = oauthHarness();
    expect((await tokenRequest(h, { grant_type: 'client_credentials', client_id: CLAUDE_CLIENT })).body).toMatchObject({
      error: 'unsupported_grant_type',
    });
    const asJson = await h.fetch(`${MCP_ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code' }),
    });
    expect(asJson.status).toBe(400);
    expect(await asJson.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('makes a pre-registered confidential client authenticate', async () => {
    const h = oauthHarness({
      env: {
        OAUTH_CLIENTS: JSON.stringify([
          {
            client_id: 'acme-portal',
            client_name: 'Acme portal',
            redirect_uris: ['https://portal.acme.example/oauth/cb'],
            client_secret_sha256: sha256('acme-portal-secret'),
          },
        ]),
      },
    });
    const metadata = (await getJson(h, '/.well-known/oauth-authorization-server')).body;
    expect(metadata.token_endpoint_auth_methods_supported).toEqual(['none', 'client_secret_basic', 'client_secret_post']);
    const acme = { clientId: 'acme-portal', redirectUri: 'https://portal.acme.example/oauth/cb' };

    const { code, verifier } = await codeFor(h, 'u_sam', acme);
    const form = { grant_type: 'authorization_code', code, code_verifier: verifier };
    expect((await tokenRequest(h, { ...form, client_id: 'acme-portal' })).status).toBe(401);
    const again = await codeFor(h, 'u_sam', acme);
    const response = await h.fetch(`${MCP_ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${btoa('acme-portal:acme-portal-secret')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: again.code, code_verifier: again.verifier }),
    });
    expect(response.status).toBe(200);
  });
});

describe('per-user sign-in: settings', () => {
  const audit = () => {};
  const store = oauthHarness().store;

  it('refuses half-done or unsafe settings', () => {
    expect(() => createApp(oauthEnv({ OAUTH_TOKEN_KEY: undefined }), { audit, oauthStore: store })).toThrow(/OAUTH_TOKEN_KEY/);
    expect(() => createApp(oauthEnv({ OAUTH_TOKEN_KEY: 'short' }), { audit, oauthStore: store })).toThrow(/32 bytes/);
    expect(() => createApp(oauthEnv(), { audit })).toThrow(/store/);
    expect(() => createApp(oauthEnv({ PUBLIC_URL: 'http://mcp.example.com' }), { audit, oauthStore: store })).toThrow(/https/);
    expect(() => createApp(oauthEnv({ PUBLIC_URL: 'https://mcp.example.com/base' }), { audit, oauthStore: store })).toThrow(
      /bare origin/,
    );
    expect(() => createApp(oauthEnv({ OAUTH_CLIENTS: '[{"client_id":"x"}]' }), { audit, oauthStore: store })).toThrow(/OAUTH_CLIENTS/);
    expect(() => createApp(oauthEnv({ OAUTH_REDIRECT_URIS: 'http://example.com/cb' }), { audit, oauthStore: store })).toThrow(
      /OAUTH_REDIRECT_URIS/,
    );
  });

  it('answers 500 from the Worker when sign-in is on but the store is not bound', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      logged.push(line);
    });
    try {
      const response = await worker.fetch(new Request(MCP_URL), oauthEnv());
      expect(response.status).toBe(500);
      expect(await response.text()).not.toMatch(/OAUTH_STORE/);
      expect(logged.join('\n')).toMatch(/OAUTH_STORE/);
    } finally {
      spy.mockRestore();
    }
  });

  it('serves the demo sign-in page from the Worker', async () => {
    const response = await worker.fetch(
      new Request(
        `${MCP_ORIGIN}/demo-helpdesk/oauth/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: 'demo-mcp-server',
          redirect_uri: `${MCP_ORIGIN}/oauth/callback`,
          state: 'abc',
        })}`,
      ),
      {},
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Sign in as Kim');
  });
});

describe('next to sign-in', () => {
  it('serves the OpenAI domain token beside the OAuth metadata', async () => {
    const h = oauthHarness({ env: { OPENAI_APPS_CHALLENGE: 'oa-test-token-123' } });
    const challenge = await h.app.fetch(asReceived(new Request(`${MCP_ORIGIN}/.well-known/openai-apps-challenge`)));
    expect(challenge.status).toBe(200);
    expect(await challenge.text()).toBe('oa-test-token-123');
    const metadata = await h.app.fetch(asReceived(new Request(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`)));
    expect(metadata.status).toBe(200);
  });

  it('tells a signed-in person who they are', async () => {
    const h = oauthHarness();
    const provider = new TestOAuthProvider({ redirectUrl: CLAUDE_CALLBACK, clientMetadataUrl: CLAUDE_CLIENT });
    const { client } = await connectWithSignIn(h, provider, 'u_sam');
    const result = await client.callTool({ name: 'get_current_account', arguments: {} });
    expect(result.structuredContent).toEqual({
      tenant_id: 'alpha',
      role: 'editor',
      sign_in: 'personal',
      user: { id: 'u_sam', name: 'Sam', email: 'sam@example.com' },
    });
  });
});
