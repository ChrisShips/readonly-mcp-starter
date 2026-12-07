import { ConfigError, createHttpEntry, parseApiKeys, verifyApiKey, type AuditSink, type FetchFn, type HttpEntry } from '../core';
import { buildHelpdeskServer, parseUpstreamKeys } from './server';

/** Settings, all strings so they can come from Workers secrets or `.dev.vars`. */
export interface AppEnv {
  /** JSON array of `{ id, sha256, tenant, role }`. Make entries with `npm run new-key`. */
  MCP_API_KEYS?: string;
  /** JSON object: tenant id → `{ read, write? }` upstream keys. */
  UPSTREAM_KEYS?: string;
  /** 32+ characters. Signs pending confirmations. Leave unset to turn writes off. */
  CONFIRMATION_KEY?: string;
  /** Comma-separated hostnames this server answers to, such as `mcp.example.com`. */
  ALLOWED_HOSTS?: string;
}

/**
 * The remote server: API key → tenant and role → that caller's tools. Throws
 * ConfigError at startup if the settings don't line up.
 */
export function createApp(env: AppEnv, deps: { upstreamFetch?: FetchFn; audit: AuditSink }): HttpEntry {
  const apiKeys = parseApiKeys(env.MCP_API_KEYS);
  const upstreamKeys = parseUpstreamKeys(env.UPSTREAM_KEYS);
  for (const entry of apiKeys) {
    if (!upstreamKeys[entry.tenant]) {
      throw new ConfigError(`MCP key ${entry.id} names tenant ${entry.tenant}, which has no UPSTREAM_KEYS entry`);
    }
  }
  const confirmationKey = env.CONFIRMATION_KEY || undefined;
  if (confirmationKey !== undefined && new TextEncoder().encode(confirmationKey).length < 32) {
    throw new ConfigError('CONFIRMATION_KEY must be at least 32 bytes');
  }
  const allowedHosts = (env.ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);

  return createHttpEntry({
    allowedHosts,
    authenticate: (token) => verifyApiKey(token, apiKeys),
    buildServer: (principal, { canConfirm }) =>
      buildHelpdeskServer(
        principal,
        {
          upstreamKeys,
          audit: deps.audit,
          ...(deps.upstreamFetch ? { upstreamFetch: deps.upstreamFetch } : {}),
          ...(confirmationKey ? { confirmationKey } : {}),
        },
        { canConfirm },
      ),
    audit: deps.audit,
  });
}
