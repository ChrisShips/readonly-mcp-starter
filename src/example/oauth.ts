import * as z from 'zod';
import {
  AccountRejectedError,
  createOAuthServer,
  createUpstreamClient,
  type AuditSink,
  type FetchFn,
  type OAuthServer,
  type OAuthStore,
  type RegisteredClient,
} from '../core';
import { EDITOR_ROLE, HELPDESK_API_BASE, VIEWER_ROLE } from './server';

/**
 * Per-user sign-in for the helpdesk example. People sign in with their own
 * helpdesk account; the server then calls the helpdesk with their token, so
 * they reach exactly what that account can reach.
 *
 * To connect your own system, change the endpoints, the scope mapping, and
 * resolveAccount below. Nothing else in the OAuth layer is system-specific.
 */

/** The helpdesk's OAuth 2.0 endpoints. The demo serves fake ones in-process (see fake-helpdesk/oauth.ts). */
export const HELPDESK_OAUTH = {
  authorizeUrl: 'https://api.helpdesk.example/oauth/authorize',
  tokenUrl: 'https://api.helpdesk.example/oauth/token',
} as const;

/** MCP scopes: what the consent page says, and the helpdesk scopes each one needs. */
const SCOPES = {
  read: {
    description: 'Read tickets, customers, and ticket counts',
    upstream: ['tickets:read', 'customers:read'],
  },
  write: {
    description: 'Change a ticket’s status, after you confirm each change',
    upstream: ['tickets:write'],
  },
} as const;

type ScopeName = keyof typeof SCOPES;

const Me = z.object({
  data: z.object({ id: z.string().min(1), tenant_id: z.string().min(1), role: z.string() }),
});

export interface HelpdeskOAuthSettings {
  /** This server's public origin, such as https://mcp.example.com. */
  publicUrl: string;
  /** 32+ bytes. Seals tokens. */
  tokenKey: string;
  /** This server's client at the helpdesk's OAuth. */
  clientId: string;
  clientSecret?: string;
  /** Offer the write scope. Only when confirmations are on. */
  writes: boolean;
  clients: RegisteredClient[];
  extraRedirectUris: string[];
  /** Helpdesk tenants whose people may sign in. Undefined: anyone with a helpdesk account. */
  tenants?: string[];
}

export interface HelpdeskOAuthDeps {
  store: OAuthStore;
  audit: AuditSink;
  upstreamFetch?: FetchFn;
  /** Overrides the sign-in page URL. The demo Worker serves the fake one on its own host. */
  authorizeUrl?: string;
  clientMetadataFetch?: FetchFn;
  now?: () => number;
}

export function createHelpdeskOAuth(settings: HelpdeskOAuthSettings, deps: HelpdeskOAuthDeps): OAuthServer {
  const offered: ScopeName[] = settings.writes ? ['read', 'write'] : ['read'];
  return createOAuthServer({
    issuer: settings.publicUrl,
    serverName: 'Helpdesk',
    secret: settings.tokenKey,
    store: deps.store,
    scopes: Object.fromEntries(offered.map((name) => [name, SCOPES[name].description])),
    defaultScopes: ['read'],
    upstream: {
      name: 'Helpdesk',
      authorizeUrl: deps.authorizeUrl ?? HELPDESK_OAUTH.authorizeUrl,
      tokenUrl: HELPDESK_OAUTH.tokenUrl,
      clientId: settings.clientId,
      ...(settings.clientSecret ? { clientSecret: settings.clientSecret } : {}),
      scopes: (granted) => granted.flatMap((name) => (name in SCOPES ? SCOPES[name as ScopeName].upstream : [])),
      ...(deps.upstreamFetch ? { fetch: deps.upstreamFetch } : {}),
    },
    async resolveAccount({ accessToken, scopes }) {
      // The same guarded client the tools use: one GET, nothing else allowed.
      const helpdesk = createUpstreamClient({
        baseUrl: HELPDESK_API_BASE,
        rules: [{ method: 'GET', path: '/v1/me' }],
        credential: accessToken,
        readOnly: true,
        ...(deps.upstreamFetch ? { fetch: deps.upstreamFetch } : {}),
      });
      const me = Me.parse(await helpdesk.get('/v1/me')).data;
      if (settings.tenants && !settings.tenants.includes(me.tenant_id)) {
        throw new AccountRejectedError(`tenant ${me.tenant_id} is not allowed`);
      }
      // Editors need both: the person approved writes, and the helpdesk lets them change tickets.
      const role = scopes.includes('write') && me.role === 'agent' ? EDITOR_ROLE : VIEWER_ROLE;
      return { userId: me.id, tenantId: me.tenant_id, role };
    },
    clients: settings.clients,
    extraRedirectUris: settings.extraRedirectUris,
    ...(deps.clientMetadataFetch ? { clientMetadataFetch: deps.clientMetadataFetch } : {}),
    audit: deps.audit,
    ...(deps.now ? { now: deps.now } : {}),
  });
}
