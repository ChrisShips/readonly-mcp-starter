import { TENANTS } from './data';

/**
 * The fake helpdesk's OAuth 2.0 provider, so the per-user sign-in can be tried
 * end to end without an account anywhere. It works like a typical SaaS
 * provider: a sign-in page, a token endpoint for one confidential client, and
 * access tokens that carry the person's own permissions.
 *
 * Codes and tokens are signed with a fixed, public demo key. They're only
 * good against this fake, which serves made-up data.
 */

export type HelpdeskScope = 'tickets:read' | 'customers:read' | 'tickets:write';

export interface DemoUser {
  id: string;
  name: string;
  email: string;
  tenant: string;
  /** Agents can change tickets. Viewers can only read. */
  role: 'agent' | 'viewer';
}

export const DEMO_USERS: readonly DemoUser[] = [
  { id: 'u_sam', name: 'Sam', email: 'sam@example.com', tenant: 'alpha', role: 'agent' },
  { id: 'u_lee', name: 'Lee', email: 'lee@example.com', tenant: 'alpha', role: 'viewer' },
  { id: 'u_kim', name: 'Kim', email: 'kim@example.com', tenant: 'beta', role: 'agent' },
];

/** The MCP server's client at the fake provider. Demo values: they only work here. */
export const DEMO_OAUTH_CLIENT = { id: 'demo-mcp-server', secret: 'demo-mcp-server-secret' } as const;

export const ROLE_SCOPES: Record<DemoUser['role'], readonly HelpdeskScope[]> = {
  agent: ['tickets:read', 'customers:read', 'tickets:write'],
  viewer: ['tickets:read', 'customers:read'],
};

const SIGNING_KEY = 'fake-helpdesk-public-demo-signing-key';
const CODE_TTL_MS = 5 * 60 * 1000;

interface CodePayload {
  t: 'code';
  u: string;
  s: HelpdeskScope[];
  r: string;
  c?: string;
  e: number;
  n: string;
}

interface AccessPayload {
  t: 'access';
  u: string;
  s: HelpdeskScope[];
  e: number;
}

interface RefreshPayload {
  t: 'refresh';
  u: string;
  s: HelpdeskScope[];
  n: string;
}

export interface UserGrant {
  user: DemoUser;
  scopes: ReadonlySet<HelpdeskScope>;
}

export interface FakeOAuthState {
  /** How long access tokens last. Tests shorten it. */
  accessTokenTtlSeconds: number;
  /** People whose access was taken away: their tokens stop working and refreshes fail. */
  readonly revokedUsers: Set<string>;
  readonly usedCodes: Set<string>;
}

export function createFakeOAuth(now: () => Date) {
  const state: FakeOAuthState = { accessTokenTtlSeconds: 3600, revokedUsers: new Set(), usedCodes: new Set() };
  const encoder = new TextEncoder();
  let hmacKey: Promise<CryptoKey> | undefined;

  function key(): Promise<CryptoKey> {
    hmacKey ??= crypto.subtle.importKey('raw', encoder.encode(SIGNING_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    return hmacKey;
  }

  async function sign(prefix: string, payload: object): Promise<string> {
    const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await key(), encoder.encode(`${prefix}.${body}`)));
    return `${prefix}.${body}.${toBase64Url(signature)}`;
  }

  async function verify<T extends { t: string }>(prefix: string, token: string, type: T['t']): Promise<T | undefined> {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== prefix) return undefined;
    try {
      const signed = encoder.encode(`${prefix}.${parts[1]}`);
      if (!(await crypto.subtle.verify('HMAC', await key(), fromBase64Url(parts[2]!), signed))) return undefined;
      const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]!))) as T;
      return payload.t === type ? payload : undefined;
    } catch {
      return undefined;
    }
  }

  function userById(id: string): DemoUser | undefined {
    return DEMO_USERS.find((user) => user.id === id && !state.revokedUsers.has(id));
  }

  async function issueTokens(user: DemoUser, scopes: HelpdeskScope[]): Promise<Response> {
    const ttl = state.accessTokenTtlSeconds;
    const access: AccessPayload = { t: 'access', u: user.id, s: scopes, e: now().getTime() + ttl * 1000 };
    const refresh: RefreshPayload = { t: 'refresh', u: user.id, s: scopes, n: crypto.randomUUID() };
    return json(200, {
      access_token: await sign('hd_at', access),
      token_type: 'bearer',
      expires_in: ttl,
      refresh_token: await sign('hd_rt', refresh),
      scope: scopes.join(' '),
    });
  }

  /** GET /oauth/authorize: a sign-in page listing the demo people. Picking one sends a code back. */
  async function authorize(url: URL): Promise<Response> {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    if (q.get('client_id') !== DEMO_OAUTH_CLIENT.id) return text(400, 'Unknown client_id.');
    if (q.get('response_type') !== 'code') return text(400, 'response_type must be code.');
    if (!isAllowedRedirect(redirectUri)) return text(400, 'redirect_uri must be https or loopback and end in /oauth/callback.');
    const challenge = q.get('code_challenge');
    if (challenge !== null && q.get('code_challenge_method') !== 'S256') return text(400, 'Only S256 PKCE is supported.');

    const user = DEMO_USERS.find((candidate) => candidate.id === q.get('user'));
    if (!user) return signInPage(q);
    const back = new URL(redirectUri);
    if (state.revokedUsers.has(user.id)) {
      back.searchParams.set('error', 'access_denied');
    } else {
      const asked = (q.get('scope') ?? '').split(' ').filter(Boolean);
      const allowed = ROLE_SCOPES[user.role];
      const scopes = asked.length > 0 ? allowed.filter((scope) => asked.includes(scope)) : [...allowed];
      const payload: CodePayload = {
        t: 'code',
        u: user.id,
        s: scopes,
        r: redirectUri,
        e: now().getTime() + CODE_TTL_MS,
        n: crypto.randomUUID(),
        ...(challenge ? { c: challenge } : {}),
      };
      back.searchParams.set('code', await sign('hd_code', payload));
    }
    const appState = q.get('state');
    if (appState !== null) back.searchParams.set('state', appState);
    return new Response(null, { status: 303, headers: { location: back.href } });
  }

  /** POST /oauth/token: codes and refresh tokens for the demo client. */
  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const basic = request.headers.get('authorization')?.match(/^Basic (.+)$/)?.[1];
    const [id, secret] = basic
      ? atob(basic).split(':').map(decodeURIComponent)
      : [form.get('client_id'), form.get('client_secret')];
    if (id !== DEMO_OAUTH_CLIENT.id || secret !== DEMO_OAUTH_CLIENT.secret) return json(401, { error: 'invalid_client' });

    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? '';
      const payload = await verify<CodePayload>('hd_code', code, 'code');
      const verifier = form.get('code_verifier');
      if (
        !payload ||
        payload.e < now().getTime() ||
        state.usedCodes.has(payload.n) ||
        payload.r !== form.get('redirect_uri') ||
        (payload.c !== undefined && (!verifier || (await s256(verifier)) !== payload.c))
      ) {
        return json(400, { error: 'invalid_grant' });
      }
      state.usedCodes.add(payload.n);
      const user = userById(payload.u);
      return user ? issueTokens(user, payload.s) : json(400, { error: 'invalid_grant' });
    }
    if (form.get('grant_type') === 'refresh_token') {
      const payload = await verify<RefreshPayload>('hd_rt', form.get('refresh_token') ?? '', 'refresh');
      const user = payload && userById(payload.u);
      return user ? issueTokens(user, payload.s) : json(400, { error: 'invalid_grant' });
    }
    return json(400, { error: 'unsupported_grant_type' });
  }

  return {
    state,

    /** Answers /oauth/* on the fake origin. */
    async handle(request: Request, url: URL): Promise<Response> {
      if (url.pathname === '/oauth/authorize' && request.method === 'GET') return authorize(url);
      if (url.pathname === '/oauth/token' && request.method === 'POST') return token(request);
      return json(404, { error: 'not_found' });
    },

    /** The person and scopes behind a user access token, or undefined if it isn't one that works now. */
    async grantFor(token: string): Promise<UserGrant | undefined> {
      const payload = await verify<AccessPayload>('hd_at', token, 'access');
      if (!payload || payload.e <= now().getTime()) return undefined;
      const user = userById(payload.u);
      if (!user) return undefined;
      const allowed = ROLE_SCOPES[user.role];
      return { user, scopes: new Set(payload.s.filter((scope) => allowed.includes(scope))) };
    },

    reset() {
      state.accessTokenTtlSeconds = 3600;
      state.revokedUsers.clear();
      state.usedCodes.clear();
    },
  };
}

export type FakeOAuth = ReturnType<typeof createFakeOAuth>;

function signInPage(q: URLSearchParams): Response {
  const links = DEMO_USERS.map((user) => {
    const params = new URLSearchParams(q);
    params.set('user', user.id);
    const company = TENANTS[user.tenant] ?? user.tenant;
    return `<li><a href="?${escapeHtml(params.toString())}">Sign in as ${escapeHtml(user.name)}</a> (${escapeHtml(company)}, ${user.role})</li>`;
  }).join('');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fake Helpdesk sign-in</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem}li{margin:.4rem 0}</style>
</head><body>
<h1>Fake Helpdesk</h1>
<p>This is the demo helpdesk’s sign-in page. Pick a person to sign in as. A real system would ask for a password here.</p>
<ul>${links}</ul>
</body></html>`;
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' },
  });
}

function isAllowedRedirect(raw: string): boolean {
  try {
    const url = new URL(raw);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) && url.pathname.endsWith('/oauth/callback');
  } catch {
    return false;
  }
}

async function s256(verifier: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
