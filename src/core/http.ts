import { createMcpHandler, hostHeaderValidationResponse, type McpServer } from '@modelcontextprotocol/server';
import type { AuditSink } from './audit';
import { bearerToken } from './auth';
import { OAUTH_ACCESS_TOKEN_PREFIX, type OAuthServer } from './oauth/server';
import type { Principal } from './principal';

export interface HttpEntryOptions {
  /** Path of the MCP endpoint. Default `/mcp`. */
  path?: string;
  /** When set, requests with any other Host header get 403. */
  allowedHosts?: readonly string[];
  /** Turns an MCP API key into a principal, or undefined if the key isn't valid. Leave out to accept OAuth only. */
  authenticate?(token: string): Promise<Principal | undefined>;
  /** Per-user sign-in. It serves the OAuth routes and checks the access tokens it issued. */
  oauth?: OAuthServer;
  /**
   * The domain verification token from OpenAI's plugin dashboard. When set, it's
   * served as plain text at `/.well-known/openai-apps-challenge`, with no sign-in.
   */
  openaiAppsChallenge?: string;
  /**
   * Builds the server for one request. `canConfirm` is false for 2025-era
   * clients, which can't receive a confirmation prompt over stateless HTTP.
   * `upstreamCredential` is the person's own upstream token when they signed in with OAuth.
   */
  buildServer(principal: Principal, info: { canConfirm: boolean; upstreamCredential?: string }): McpServer;
  audit: AuditSink;
}

/** Where OpenAI looks for the domain verification token. */
export const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge';

export interface HttpEntry {
  fetch(request: Request): Promise<Response>;
}

interface Caller {
  principal: Principal;
  upstreamCredential?: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number;
}

/**
 * Streamable HTTP entry for Workers or any fetch-style runtime. Every request
 * is authenticated before the MCP handler sees it, and the handler builds a
 * fresh server for that caller.
 */
export function createHttpEntry(options: HttpEntryOptions): HttpEntry {
  const mcpPath = options.path ?? '/mcp';
  const { oauth, authenticate } = options;
  if (!oauth && !authenticate) throw new Error('Pass authenticate, oauth, or both');
  if (oauth && new URL(oauth.resource).pathname !== mcpPath) {
    throw new Error(`The OAuth resource ${oauth.resource} doesn't end in the MCP path ${mcpPath}`);
  }
  const challenge = options.openaiAppsChallenge;
  if (challenge !== undefined && !/^[\x21-\x7e]{1,1024}$/.test(challenge)) {
    throw new Error('The OpenAI domain verification token must be 1 to 1024 visible ASCII characters with no spaces');
  }
  const handler = createMcpHandler(({ era, authInfo }) => {
    const principal = authInfo?.extra?.principal as Principal | undefined;
    if (!principal) throw new Error('Unauthenticated request reached the MCP handler');
    const upstreamCredential = authInfo?.extra?.upstreamCredential as string | undefined;
    return options.buildServer(principal, {
      canConfirm: era === 'modern',
      ...(upstreamCredential ? { upstreamCredential } : {}),
    });
  });

  async function identify(token: string): Promise<Caller | undefined> {
    if (oauth && token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      const access = await oauth.verifyAccessToken(token);
      return (
        access && {
          principal: access.principal,
          upstreamCredential: access.upstreamToken,
          clientId: access.clientId,
          scopes: access.scopes,
          expiresAt: access.expiresAt,
        }
      );
    }
    const principal = authenticate ? await authenticate(token) : undefined;
    return principal && { principal, clientId: principal.keyId, scopes: [principal.role] };
  }

  function unauthorized(tokenSent: boolean): Response {
    const challenge = oauth
      ? oauth.challenge(
          tokenSent ? { error: 'invalid_token', description: 'The access token is invalid or expired.' } : undefined,
        )
      : 'Bearer realm="mcp", error="invalid_token"';
    const message = !oauth
      ? 'Send a valid MCP API key as a Bearer token.'
      : authenticate
        ? 'Sign in, or send a valid MCP API key as a Bearer token.'
        : 'Sign in to use this server.';
    return jsonError(401, 'unauthorized', message, { 'www-authenticate': challenge });
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === '/healthz') return new Response('ok\n', { headers: { 'content-type': 'text/plain' } });

      const isChallenge = challenge !== undefined && url.pathname === OPENAI_APPS_CHALLENGE_PATH;
      const isOAuthRoute =
        !isChallenge && oauth !== undefined && (url.pathname.startsWith('/.well-known/') || url.pathname.startsWith('/oauth/'));
      if (url.pathname !== mcpPath && !isOAuthRoute && !isChallenge) return jsonError(404, 'not_found', 'Unknown path.');

      if (options.allowedHosts && options.allowedHosts.length > 0) {
        const rejected = hostHeaderValidationResponse(request, [...options.allowedHosts]);
        if (rejected) return rejected;
      }

      if (isChallenge) return challengeResponse(request, challenge);
      if (isOAuthRoute) return (await oauth.handle(request)) ?? jsonError(404, 'not_found', 'Unknown path.');

      const token = bearerToken(request);
      const caller = token ? await identify(token) : undefined;
      if (!caller) {
        options.audit({
          event: 'auth_failed',
          reason: !token ? 'missing_key' : oauth && token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) ? 'invalid_token' : 'unknown_key',
          path: url.pathname,
        });
        return unauthorized(token !== undefined);
      }

      return handler.fetch(request, {
        authInfo: {
          token: '[redacted]',
          clientId: caller.clientId,
          scopes: caller.scopes,
          ...(caller.expiresAt !== undefined ? { expiresAt: caller.expiresAt } : {}),
          extra: {
            principal: caller.principal,
            ...(caller.upstreamCredential ? { upstreamCredential: caller.upstreamCredential } : {}),
          },
        },
      });
    },
  };
}

/** The token and nothing else: no JSON, no trailing newline. */
function challengeResponse(request: Request, token: string): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonError(405, 'method_not_allowed', 'Use GET.', { allow: 'GET, HEAD' });
  }
  return new Response(request.method === 'HEAD' ? null : token, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function jsonError(status: number, error: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
