import { createMcpHandler, hostHeaderValidationResponse, type McpServer } from '@modelcontextprotocol/server';
import type { AuditSink } from './audit';
import { bearerToken } from './auth';
import type { Principal } from './principal';

export interface HttpEntryOptions {
  /** Path of the MCP endpoint. Default `/mcp`. */
  path?: string;
  /** When set, requests with any other Host header get 403. */
  allowedHosts?: readonly string[];
  /** Turns a bearer token into a principal, or undefined if the token isn't valid. */
  authenticate(token: string): Promise<Principal | undefined>;
  /**
   * Builds the server for one request. `canConfirm` is false for 2025-era
   * clients, which can't receive a confirmation prompt over stateless HTTP.
   */
  buildServer(principal: Principal, info: { canConfirm: boolean }): McpServer;
  audit: AuditSink;
}

export interface HttpEntry {
  fetch(request: Request): Promise<Response>;
}

/**
 * Streamable HTTP entry for Workers or any fetch-style runtime. Every request
 * is authenticated before the MCP handler sees it, and the handler builds a
 * fresh server for that caller.
 */
export function createHttpEntry(options: HttpEntryOptions): HttpEntry {
  const mcpPath = options.path ?? '/mcp';
  const handler = createMcpHandler(({ era, authInfo }) => {
    const principal = authInfo?.extra?.principal as Principal | undefined;
    if (!principal) throw new Error('Unauthenticated request reached the MCP handler');
    return options.buildServer(principal, { canConfirm: era === 'modern' });
  });

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === '/healthz') return new Response('ok\n', { headers: { 'content-type': 'text/plain' } });
      if (url.pathname !== mcpPath) return jsonError(404, 'not_found', 'Unknown path.');

      if (options.allowedHosts && options.allowedHosts.length > 0) {
        const rejected = hostHeaderValidationResponse(request, [...options.allowedHosts]);
        if (rejected) return rejected;
      }

      const token = bearerToken(request);
      const principal = token ? await options.authenticate(token) : undefined;
      if (!principal) {
        options.audit({ event: 'auth_failed', reason: token ? 'unknown_key' : 'missing_key', path: url.pathname });
        return jsonError(401, 'unauthorized', 'Send a valid MCP API key as a Bearer token.', {
          'www-authenticate': 'Bearer realm="mcp", error="invalid_token"',
        });
      }

      return handler.fetch(request, {
        authInfo: {
          token: '[redacted]',
          clientId: principal.keyId,
          scopes: [principal.role],
          extra: { principal },
        },
      });
    },
  };
}

function jsonError(status: number, error: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
