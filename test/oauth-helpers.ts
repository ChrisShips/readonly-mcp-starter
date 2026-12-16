import { createHash, randomBytes } from 'node:crypto';
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { createMemoryOAuthStore, type AuditEvent, type HttpEntry, type KvOAuthStore } from '../src/core';
import { createApp, type AppEnv } from '../src/example/app';
import { FAKE_HELPDESK_ORIGIN, createFakeHelpdesk, type FakeHelpdesk } from '../src/example/fake-helpdesk/api';
import { asReceived, testEnv, type Answer } from './helpers';

export const MCP_ORIGIN = 'https://mcp.test';
export const MCP_URL = `${MCP_ORIGIN}/mcp`;

export const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const CLAUDE_CODE_CLIENT = 'https://claude.ai/oauth/claude-code-client-metadata';
export const CHATGPT_CLIENT = 'https://chatgpt.com/oauth/client.json';
export const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';

/** Client metadata documents with the fields Claude, Claude Code, and ChatGPT publish (checked 2026-12-16). */
export const METADATA_DOCUMENTS: Record<string, Record<string, unknown>> = {
  [CLAUDE_CLIENT]: {
    client_id: CLAUDE_CLIENT,
    client_name: 'Claude',
    client_uri: 'https://claude.ai',
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  },
  [CLAUDE_CODE_CLIENT]: {
    client_id: CLAUDE_CODE_CLIENT,
    client_name: 'Claude Code',
    client_uri: 'https://claude.ai',
    redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  },
  [CHATGPT_CLIENT]: {
    client_id: CHATGPT_CLIENT,
    client_name: 'ChatGPT',
    client_uri: 'https://chatgpt.com/',
    redirect_uris: [CHATGPT_CALLBACK],
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    response_types: ['code'],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    token_endpoint_auth_signing_alg: 'RS256',
    jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
  },
};

export function oauthEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return testEnv({
    PUBLIC_URL: MCP_ORIGIN,
    OAUTH_TOKEN_KEY: 'test-oauth-token-key-0123456789abcdef',
    UPSTREAM_OAUTH_CLIENT_ID: 'demo-mcp-server',
    UPSTREAM_OAUTH_CLIENT_SECRET: 'demo-mcp-server-secret',
    ...overrides,
  });
}

export interface OAuthHarness {
  helpdesk: FakeHelpdesk;
  audit: AuditEvent[];
  app: HttpEntry;
  store: KvOAuthStore;
  clock: { now: number; advance(seconds: number): void };
  /** Client metadata documents the server fetched, in order. */
  metadataFetches: string[];
  /** Reaches the app or the fake helpdesk by origin, as the network would. */
  fetch(url: string | URL, init?: RequestInit): Promise<Response>;
}

export function oauthHarness(options: { env?: Partial<AppEnv>; documents?: Record<string, unknown> } = {}): OAuthHarness {
  const clock = {
    now: Date.parse('2026-12-16T10:00:00Z'),
    advance(seconds: number) {
      clock.now += seconds * 1000;
    },
  };
  const helpdesk = createFakeHelpdesk({ now: () => new Date(clock.now) });
  const audit: AuditEvent[] = [];
  const store = createMemoryOAuthStore(() => clock.now);
  const metadataFetches: string[] = [];
  const documents = { ...METADATA_DOCUMENTS, ...options.documents };
  const app = createApp(oauthEnv(options.env), {
    upstreamFetch: helpdesk.fetch,
    audit: (event) => audit.push(event),
    oauthStore: store,
    clientMetadataFetch: async (request) => {
      metadataFetches.push(request.url);
      const doc = documents[request.url];
      return doc === undefined ? new Response('not found', { status: 404 }) : Response.json(doc);
    },
    now: () => clock.now,
  });
  return {
    helpdesk,
    audit,
    app,
    store,
    clock,
    metadataFetches,
    async fetch(url, init) {
      const request = asReceived(new Request(url, init));
      const origin = new URL(request.url).origin;
      if (origin === MCP_ORIGIN) return app.fetch(request);
      if (origin === FAKE_HELPDESK_ORIGIN) return helpdesk.fetch(request);
      throw new Error(`No route to ${origin}`);
    },
  };
}

/** A browser with a cookie jar for the MCP server's origin. It never follows redirects by itself. */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(private readonly h: OAuthHarness) {}

  async request(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url);
    const headers = new Headers(init.headers);
    if (target.origin === MCP_ORIGIN && this.cookies.size > 0) {
      headers.set('cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await this.h.fetch(target, { ...init, headers, redirect: 'manual' });
    if (target.origin === MCP_ORIGIN) {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';')[0]!;
        const name = pair.slice(0, pair.indexOf('='));
        if (/max-age=0(;|$)/i.test(line)) this.cookies.delete(name);
        else this.cookies.set(name, pair.slice(pair.indexOf('=') + 1));
      }
    }
    return response;
  }

  /** Opens the consent page. */
  async consent(authorizationUrl: string | URL): Promise<{ response: Response; html: string; sealed: string | undefined }> {
    const response = await this.request(authorizationUrl);
    const html = await response.text();
    return { response, html, sealed: /name="request" value="([^"]+)"/.exec(html)?.[1] };
  }

  /** Submits the consent form. */
  answer(sealed: string, action: 'allow' | 'deny', headers: Record<string, string> = {}): Promise<Response> {
    return this.request(`${MCP_ORIGIN}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: MCP_ORIGIN, ...headers },
      body: new URLSearchParams({ request: sealed, action }),
    });
  }

  /**
   * Follows redirects through the helpdesk sign-in, signing in as `userId`,
   * until the browser lands back at the client. Returns that URL.
   */
  async follow(response: Response, userId: string): Promise<URL> {
    for (let hop = 0; hop < 10; hop++) {
      if (response.status !== 302 && response.status !== 303) {
        throw new Error(`Expected a redirect, got ${response.status}: ${await response.text()}`);
      }
      const location = new URL(response.headers.get('location')!);
      if (location.origin !== MCP_ORIGIN && location.origin !== FAKE_HELPDESK_ORIGIN) return location;
      // The fake helpdesk's sign-in page: pick the person.
      if (location.origin === FAKE_HELPDESK_ORIGIN) location.searchParams.set('user', userId);
      response = await this.request(location);
    }
    throw new Error('Too many redirects');
  }

  /** The whole sign-in: consent, the helpdesk sign-in, and back to the client. */
  async signIn(authorizationUrl: string | URL, userId: string): Promise<URL> {
    const { response, sealed } = await this.consent(authorizationUrl);
    if (!sealed) throw new Error(`No consent form (HTTP ${response.status})`);
    return this.follow(await this.answer(sealed, 'allow'), userId);
  }
}

/** An OAuth client provider that keeps everything in memory, like a test MCP client would. */
export class TestOAuthProvider implements OAuthClientProvider {
  readonly clientMetadataUrl?: string;
  authorizationUrl: URL | undefined;
  private info: StoredOAuthClientInformation | undefined;
  private saved: StoredOAuthTokens | undefined;
  private verifier: string | undefined;
  private discovery: OAuthDiscoveryState | undefined;

  constructor(private readonly options: { redirectUrl: string; clientMetadataUrl?: string; name?: string }) {
    if (options.clientMetadataUrl) this.clientMetadataUrl = options.clientMetadataUrl;
  }

  get redirectUrl(): string {
    return this.options.redirectUrl;
  }

  get clientMetadata() {
    return {
      client_name: this.options.name ?? 'Test client',
      redirect_uris: [this.options.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: StoredOAuthClientInformation) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    if (!this.verifier) throw new Error('No code verifier saved');
    return this.verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'tokens') this.saved = undefined;
    if (scope === 'all' || scope === 'client') this.info = undefined;
    if (scope === 'all' || scope === 'verifier') this.verifier = undefined;
    if (scope === 'all' || scope === 'discovery') this.discovery = undefined;
  }
}

function newClient(answer: Answer | undefined, prompts: string[]): Client {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    {
      ...(answer ? { capabilities: { elicitation: { form: {} } } } : {}),
      versionNegotiation: { mode: 'auto' as const },
    },
  );
  if (answer) {
    client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      return answer;
    });
  }
  return client;
}

export function transportFor(h: OAuthHarness, provider: TestOAuthProvider): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(MCP_URL), {
    authProvider: provider,
    fetch: (url, init) => h.fetch(url, init),
  });
}

/**
 * Connects an MCP client the way Claude or ChatGPT would: the first attempt
 * gets a 401, the person signs in in a browser, and the client tries again.
 */
export async function connectWithSignIn(
  h: OAuthHarness,
  provider: TestOAuthProvider,
  userId: string,
  options: { answer?: Answer } = {},
): Promise<{ client: Client; callback: URL; prompts: string[] }> {
  const prompts: string[] = [];
  const first = transportFor(h, provider);
  await newClient(options.answer, prompts)
    .connect(first)
    .then(
      () => {
        throw new Error('Connected without signing in');
      },
      (error: unknown) => {
        if (!(error instanceof UnauthorizedError)) throw error;
      },
    );
  const callback = await new Browser(h).signIn(provider.authorizationUrl!, userId);
  await first.finishAuth(callback.searchParams);
  const client = newClient(options.answer, prompts);
  await client.connect(transportFor(h, provider));
  return { client, callback, prompts };
}

/** PKCE pair for hand-made authorization requests. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizeUrl(params: Record<string, string>): string {
  return `${MCP_ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: 'code', code_challenge_method: 'S256', ...params })}`;
}

/** Posts a form to the token endpoint. */
export async function tokenRequest(h: OAuthHarness, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await h.fetch(`${MCP_ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Signs in by hand, without an SDK client, and returns the code and what's needed to redeem it. */
export async function codeFor(
  h: OAuthHarness,
  userId: string,
  client: { clientId: string; redirectUri: string; scope?: string },
): Promise<{ code: string; verifier: string; callback: URL }> {
  const { verifier, challenge } = pkce();
  const callback = await new Browser(h).signIn(
    authorizeUrl({
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      code_challenge: challenge,
      state: 'xyz',
      scope: client.scope ?? 'read write',
      resource: MCP_URL,
    }),
    userId,
  );
  const code = callback.searchParams.get('code');
  if (!code) throw new Error(`No code in ${callback.href}`);
  return { code, verifier, callback };
}
