import { readLimited, type FetchFn } from '../upstream';

/**
 * The OAuth 2.0 client for the upstream system, the one whose accounts people
 * sign in with. The MCP server is a confidential client there: it holds the
 * client secret, and the upstream tokens never leave the server.
 */

export interface UpstreamOAuthConfig {
  /** Shown on the consent page, as in "sign in with your Helpdesk account". */
  name: string;
  /** Where people's browsers go to sign in. */
  authorizeUrl: string;
  /** Where the server swaps codes and refresh tokens. */
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** How the client secret is sent. Default `basic` (RFC 6749 section 2.3.1). */
  clientAuth?: 'basic' | 'post';
  /** The upstream scopes to ask for, given the MCP scopes the person approved. */
  scopes(granted: readonly string[]): readonly string[];
  /** Default a space. A few providers want a comma. */
  scopeSeparator?: string;
  /** Extra query parameters for the sign-in URL, such as `audience` or `prompt`. */
  authorizeParams?: Readonly<Record<string, string>>;
  /** Send PKCE upstream. Default true. Turn off only for a provider that rejects it. */
  pkce?: boolean;
  fetch?: FetchFn;
  /** Default 8 seconds, so the token endpoint still answers within the 10 seconds Claude allows. */
  timeoutMs?: number;
}

export interface UpstreamTokens {
  accessToken: string;
  refreshToken?: string;
  /** Milliseconds since the epoch, when the provider said. */
  expiresAt?: number;
}

/** The provider refused a code or refresh token. The person has to sign in again. */
export class UpstreamGrantError extends Error {
  override readonly name = 'UpstreamGrantError';
  constructor(readonly code: string) {
    super(`The upstream sign-in was refused: ${code}`);
  }
}

/** The token endpoint failed in a way signing in again won't fix: network, 5xx, or a malformed answer. */
export class UpstreamTokenError extends Error {
  override readonly name = 'UpstreamTokenError';
  constructor(readonly detail: string) {
    super(`The upstream token request failed: ${detail}`);
  }
}

export function upstreamAuthorizeUrl(
  config: UpstreamOAuthConfig,
  request: { redirectUri: string; state: string; scopes: readonly string[]; codeChallenge?: string },
): string {
  const url = new URL(config.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('state', request.state);
  const scope = config.scopes(request.scopes).join(config.scopeSeparator ?? ' ');
  if (scope) url.searchParams.set('scope', scope);
  if (request.codeChallenge) {
    url.searchParams.set('code_challenge', request.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  for (const [key, value] of Object.entries(config.authorizeParams ?? {})) url.searchParams.set(key, value);
  return url.href;
}

export function exchangeUpstreamCode(
  config: UpstreamOAuthConfig,
  request: { code: string; redirectUri: string; codeVerifier?: string },
  now: number,
): Promise<UpstreamTokens> {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code: request.code,
    redirect_uri: request.redirectUri,
  };
  if (request.codeVerifier) form.code_verifier = request.codeVerifier;
  return tokenRequest(config, form, now);
}

export async function refreshUpstreamTokens(
  config: UpstreamOAuthConfig,
  refreshToken: string,
  now: number,
): Promise<UpstreamTokens> {
  const tokens = await tokenRequest(config, { grant_type: 'refresh_token', refresh_token: refreshToken }, now);
  // Providers that don't rotate refresh tokens leave it out of the answer.
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

async function tokenRequest(
  config: UpstreamOAuthConfig,
  form: Record<string, string>,
  now: number,
): Promise<UpstreamTokens> {
  const body = new URLSearchParams(form);
  const headers = new Headers({
    accept: 'application/json',
    'content-type': 'application/x-www-form-urlencoded',
  });
  if (config.clientSecret !== undefined && (config.clientAuth ?? 'basic') === 'basic') {
    const user = encodeURIComponent(config.clientId);
    const password = encodeURIComponent(config.clientSecret);
    headers.set('authorization', `Basic ${btoa(`${user}:${password}`)}`);
  } else {
    body.set('client_id', config.clientId);
    if (config.clientSecret !== undefined) body.set('client_secret', config.clientSecret);
  }

  const doFetch: FetchFn = config.fetch ?? ((request) => fetch(request));
  let response: Response;
  try {
    response = await doFetch(
      new Request(config.tokenUrl, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(config.timeoutMs ?? 8_000),
      }),
    );
  } catch (error) {
    throw new UpstreamTokenError(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network');
  }

  let text: string;
  try {
    text = await readLimited(response, 64 * 1024);
  } catch {
    throw new UpstreamTokenError('response too large');
  }
  const fields = parseTokenResponse(text, response.headers.get('content-type'));

  if (!response.ok) {
    const code = typeof fields?.error === 'string' ? fields.error : `http_${response.status}`;
    if (response.status === 400 || response.status === 401) {
      if (code === 'invalid_grant') throw new UpstreamGrantError(code);
    }
    throw new UpstreamTokenError(code);
  }
  if (!fields || typeof fields.access_token !== 'string' || fields.access_token.length === 0) {
    throw new UpstreamTokenError(typeof fields?.error === 'string' ? fields.error : 'no access_token');
  }
  if (typeof fields.token_type === 'string' && fields.token_type.toLowerCase() !== 'bearer') {
    throw new UpstreamTokenError(`unsupported token_type ${fields.token_type}`);
  }
  const expiresIn = Number(fields.expires_in);
  return {
    accessToken: fields.access_token,
    ...(typeof fields.refresh_token === 'string' && fields.refresh_token ? { refreshToken: fields.refresh_token } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: now + expiresIn * 1000 } : {}),
  };
}

/** JSON, or form-encoded for the few providers that answer that way. */
function parseTokenResponse(text: string, contentType: string | null): Record<string, unknown> | undefined {
  if (contentType?.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
