import {
  ConfigError,
  createHttpEntry,
  parseApiKeys,
  parseRedirectUriList,
  parseRegisteredClients,
  verifyApiKey,
  type AuditSink,
  type FetchFn,
  type HttpEntry,
  type OAuthServer,
  type OAuthStore,
} from '../core';
import { createHelpdeskOAuth } from './oauth';
import { buildHelpdeskServer, parseUpstreamKeys, type UpstreamKeys } from './server';

/** Settings, all strings so they can come from Workers secrets or `.dev.vars`. */
export interface AppEnv {
  /** JSON array of `{ id, sha256, tenant, role }`. Make entries with `npm run new-key`. */
  MCP_API_KEYS?: string;
  /** JSON object: tenant id → `{ read, write? }` upstream keys. Needed with MCP_API_KEYS. */
  UPSTREAM_KEYS?: string;
  /** 32+ characters. Signs pending confirmations. Leave unset to turn writes off. */
  CONFIRMATION_KEY?: string;
  /** Comma-separated hostnames this server answers to, such as `mcp.example.com`. */
  ALLOWED_HOSTS?: string;
  /** Optional. The domain verification token from OpenAI's plugin dashboard, served at `/.well-known/openai-apps-challenge`. */
  OPENAI_APPS_CHALLENGE?: string;

  // Per-user sign-in. Setting the first three turns it on.
  /** This server's public origin, such as `https://mcp.example.com`. */
  PUBLIC_URL?: string;
  /** 32+ characters. Seals OAuth tokens. Changing it signs everyone out. */
  OAUTH_TOKEN_KEY?: string;
  /** This server's client id at the helpdesk's OAuth. */
  UPSTREAM_OAUTH_CLIENT_ID?: string;
  /** This server's client secret at the helpdesk's OAuth. */
  UPSTREAM_OAUTH_CLIENT_SECRET?: string;
  /** Optional JSON array of clients set up ahead of time: `{ client_id, client_name, redirect_uris, client_secret_sha256? }`. */
  OAUTH_CLIENTS?: string;
  /** Optional comma-separated redirect URIs to allow on top of Claude's, ChatGPT's, and loopback. */
  OAUTH_REDIRECT_URIS?: string;
  /** Optional comma-separated helpdesk tenants whose people may sign in. Default: anyone with an account. */
  OAUTH_TENANTS?: string;
}

export interface AppDeps {
  /** Leave out to use the platform fetch against the real helpdesk. */
  upstreamFetch?: FetchFn;
  audit: AuditSink;
  /** Where sign-in state lives. Needed when per-user sign-in is on. */
  oauthStore?: OAuthStore;
  /** Overrides the helpdesk sign-in page URL. The demo Worker serves a fake one. */
  upstreamAuthorizeUrl?: string;
  /** Fetch for client metadata documents, such as Claude's and ChatGPT's. */
  clientMetadataFetch?: FetchFn;
  /** Clock in milliseconds. For tests. */
  now?: () => number;
}

const OAUTH_SWITCHES = ['PUBLIC_URL', 'OAUTH_TOKEN_KEY', 'UPSTREAM_OAUTH_CLIENT_ID'] as const;

/**
 * The remote server. Callers come in two ways: an MCP API key (key → tenant
 * and role), or a person's own sign-in (their helpdesk account → their tenant,
 * role, and token). Throws ConfigError at startup if the settings don't line up.
 */
export function createApp(env: AppEnv, deps: AppDeps): HttpEntry {
  const confirmationKey = env.CONFIRMATION_KEY || undefined;
  if (confirmationKey !== undefined && new TextEncoder().encode(confirmationKey).length < 32) {
    throw new ConfigError('CONFIRMATION_KEY must be at least 32 bytes');
  }
  const allowedHosts = splitList(env.ALLOWED_HOSTS);
  const oauth = createOAuth(env, deps, confirmationKey !== undefined);
  if (oauth && allowedHosts.length > 0) allowedHosts.push(new URL(oauth.issuer).hostname);

  let apiKeys: ReturnType<typeof parseApiKeys> | undefined;
  let upstreamKeys: UpstreamKeys | undefined;
  if (env.MCP_API_KEYS || !oauth) {
    if (!env.MCP_API_KEYS) {
      throw new ConfigError(
        'MCP_API_KEYS is not set, and per-user sign-in is off. Set MCP_API_KEYS, or PUBLIC_URL, OAUTH_TOKEN_KEY and UPSTREAM_OAUTH_CLIENT_ID.',
      );
    }
    apiKeys = parseApiKeys(env.MCP_API_KEYS);
    upstreamKeys = parseUpstreamKeys(env.UPSTREAM_KEYS);
    for (const entry of apiKeys) {
      if (!upstreamKeys[entry.tenant]) {
        throw new ConfigError(`MCP key ${entry.id} names tenant ${entry.tenant}, which has no UPSTREAM_KEYS entry`);
      }
    }
  }
  const keys = apiKeys;
  const challenge = env.OPENAI_APPS_CHALLENGE?.trim() || undefined;
  if (challenge !== undefined && !/^[\x21-\x7e]{1,1024}$/.test(challenge)) {
    throw new ConfigError('OPENAI_APPS_CHALLENGE must be the token exactly as the dashboard shows it, with no spaces');
  }

  return createHttpEntry({
    allowedHosts,
    ...(keys ? { authenticate: (token: string) => verifyApiKey(token, keys) } : {}),
    ...(oauth ? { oauth } : {}),
    ...(challenge ? { openaiAppsChallenge: challenge } : {}),
    buildServer: (principal, { canConfirm, upstreamCredential }) =>
      buildHelpdeskServer(
        principal,
        {
          audit: deps.audit,
          ...(upstreamKeys ? { upstreamKeys } : {}),
          ...(deps.upstreamFetch ? { upstreamFetch: deps.upstreamFetch } : {}),
          ...(confirmationKey ? { confirmationKey } : {}),
        },
        { canConfirm, ...(upstreamCredential ? { upstreamCredential } : {}) },
      ),
    audit: deps.audit,
  });
}

function createOAuth(env: AppEnv, deps: AppDeps, writes: boolean): OAuthServer | undefined {
  const set = OAUTH_SWITCHES.filter((name) => env[name]);
  if (set.length === 0) return undefined;
  const missing = OAUTH_SWITCHES.filter((name) => !env[name]);
  if (missing.length > 0) throw new ConfigError(`Per-user sign-in needs ${missing.join(' and ')} as well`);
  if (new TextEncoder().encode(env.OAUTH_TOKEN_KEY!).length < 32) {
    throw new ConfigError('OAUTH_TOKEN_KEY must be at least 32 bytes');
  }
  if (!deps.oauthStore) {
    throw new ConfigError('Per-user sign-in needs a store. On Workers, bind the OAUTH_STORE Durable Object (see wrangler.jsonc).');
  }
  const tenants = splitList(env.OAUTH_TENANTS);
  try {
    return createHelpdeskOAuth(
      {
        publicUrl: env.PUBLIC_URL!,
        tokenKey: env.OAUTH_TOKEN_KEY!,
        clientId: env.UPSTREAM_OAUTH_CLIENT_ID!,
        ...(env.UPSTREAM_OAUTH_CLIENT_SECRET ? { clientSecret: env.UPSTREAM_OAUTH_CLIENT_SECRET } : {}),
        writes,
        clients: parseRegisteredClients(env.OAUTH_CLIENTS),
        extraRedirectUris: parseRedirectUriList(env.OAUTH_REDIRECT_URIS),
        ...(tenants.length > 0 ? { tenants } : {}),
      },
      {
        store: deps.oauthStore,
        audit: deps.audit,
        ...(deps.upstreamFetch ? { upstreamFetch: deps.upstreamFetch } : {}),
        ...(deps.upstreamAuthorizeUrl ? { authorizeUrl: deps.upstreamAuthorizeUrl } : {}),
        ...(deps.clientMetadataFetch ? { clientMetadataFetch: deps.clientMetadataFetch } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      },
    );
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    // Bad PUBLIC_URL and the like: report them as settings problems.
    throw new ConfigError(`Per-user sign-in: ${error instanceof Error ? error.message : 'misconfigured'}`);
  }
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}
