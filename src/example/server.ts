import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ConfigError, buildMcpServer, type AuditSink, type FetchFn, type Principal } from '../core';
import { helpdeskTools } from './tools';

/** Where the helpdesk API lives. The demo serves this origin in-process (see fake-helpdesk/). */
export const HELPDESK_API_BASE = 'https://api.helpdesk.example';

const TenantKeys = z.object({
  /** Upstream key that can only read. Every role gets this one. */
  read: z.string().min(8).max(512),
  /** Upstream key that can also write. Only editors get it. */
  write: z.string().min(8).max(512).optional(),
});

/** The `UPSTREAM_KEYS` secret: each tenant's own keys for the helpdesk API. */
export const UpstreamKeysSchema = z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), TenantKeys);
export type UpstreamKeys = z.infer<typeof UpstreamKeysSchema>;

export function parseUpstreamKeys(raw: string | undefined): UpstreamKeys {
  if (!raw) throw new ConfigError('UPSTREAM_KEYS is not set');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError('UPSTREAM_KEYS is not valid JSON');
  }
  const parsed = UpstreamKeysSchema.safeParse(json);
  if (!parsed.success) throw new ConfigError('UPSTREAM_KEYS has an invalid entry');
  return parsed.data;
}

export interface HelpdeskDeps {
  /** Each tenant's upstream keys, for callers with an MCP API key. */
  upstreamKeys?: UpstreamKeys;
  /** Leave out to use the platform fetch against the real API. */
  upstreamFetch?: FetchFn;
  /** Signs pending confirmations. Without it, the write tool isn't offered. */
  confirmationKey?: string | Uint8Array;
  audit: AuditSink;
}

export const EDITOR_ROLE = 'editor';
export const VIEWER_ROLE = 'viewer';

/**
 * One server for one caller, with their role's tools. A person who signed in
 * brings their own helpdesk token; an API key caller uses their tenant's keys.
 */
export function buildHelpdeskServer(
  principal: Principal,
  deps: HelpdeskDeps,
  options: { canConfirm: boolean; upstreamCredential?: string },
): McpServer {
  let keys: { read: string; write?: string | undefined };
  if (options.upstreamCredential) {
    keys = { read: options.upstreamCredential, write: options.upstreamCredential };
  } else {
    const tenantKeys = deps.upstreamKeys?.[principal.tenantId];
    if (!tenantKeys) throw new ConfigError(`UPSTREAM_KEYS has no entry for tenant ${principal.tenantId}`);
    keys = tenantKeys;
  }
  const write = principal.role === EDITOR_ROLE ? keys.write : undefined;
  return buildMcpServer({
    name: 'helpdesk-readonly',
    version: '0.1.0',
    instructions:
      'Read access to one helpdesk account: tickets, customers, and ticket counts. ' +
      'update_ticket_status, when listed, changes one ticket after the user confirms.',
    tools: helpdeskTools,
    principal,
    upstream: {
      baseUrl: HELPDESK_API_BASE,
      credentials: write ? { read: keys.read, write } : { read: keys.read },
      ...(deps.upstreamFetch ? { fetch: deps.upstreamFetch } : {}),
    },
    ...(deps.confirmationKey ? { confirmationKey: deps.confirmationKey } : {}),
    canConfirm: options.canConfirm,
    audit: deps.audit,
  });
}
