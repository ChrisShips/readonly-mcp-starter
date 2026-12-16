import {
  CUSTOMER_PLANS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  seedRecords,
  type CustomerRecord,
  type TicketPriority,
  type TicketRecord,
  type TicketStatus,
} from './data';
import { createFakeOAuth, type DemoUser, type FakeOAuthState, type HelpdeskScope } from './oauth';

/**
 * A stand-in for a helpdesk SaaS REST API, served in-process through a fetch
 * function so the demo needs no network or account. It behaves like a typical
 * SaaS API: each key belongs to one tenant, read keys can't write, and every
 * record says which tenant owns it. It also has OAuth sign-in for its demo
 * people (see oauth.ts), and their tokens carry their own permissions.
 *
 * To connect a real system, drop this folder, point the server at the real
 * base URL, and leave `fetch` to the platform.
 */

export const FAKE_HELPDESK_ORIGIN = 'https://api.helpdesk.example';

type Scope = HelpdeskScope;

interface Grant {
  id: string;
  tenant: string;
  scopes: ReadonlySet<Scope>;
  /** Set when the caller is a person who signed in, not an API key. */
  user?: DemoUser;
}

/** Demo keys. They only work against this in-process fake. */
export const DEMO_UPSTREAM_KEYS = {
  alpha: { read: 'hd_demo_alpha_read', write: 'hd_demo_alpha_write' },
  beta: { read: 'hd_demo_beta_read', write: 'hd_demo_beta_write' },
} as const;

const READ_SCOPES: Scope[] = ['tickets:read', 'customers:read'];

const GRANTS = new Map<string, Grant>(
  Object.entries(DEMO_UPSTREAM_KEYS).flatMap(([tenant, keys]): [string, Grant][] => [
    [keys.read, { id: `${tenant}_read`, tenant, scopes: new Set(READ_SCOPES) }],
    [keys.write, { id: `${tenant}_write`, tenant, scopes: new Set<Scope>([...READ_SCOPES, 'tickets:write']) }],
  ]),
);

export interface FakeRequestLogEntry {
  method: string;
  path: string;
  /** Which demo key or person made the call: an id, never the key or token itself. */
  key: string | null;
  status: number;
}

export interface FakeHelpdesk {
  fetch(request: Request): Promise<Response>;
  /** Every request that reached the fake, in order. */
  readonly log: FakeRequestLogEntry[];
  /** Restores the seed data, clears the log, and turns off the leak. */
  reset(): void;
  /** Test hook: pretend the API has a bug that ignores tenant scoping on reads. */
  leakAcrossTenants: boolean;
  /** OAuth test hooks: token lifetime, and people whose access was taken away. */
  readonly oauth: FakeOAuthState;
}

export function createFakeHelpdesk(options: { now?: () => Date } = {}): FakeHelpdesk {
  const now = options.now ?? (() => new Date());
  // Seeded on the first request: Workers report the time as 0 outside a request.
  let records: ReturnType<typeof seedRecords> | undefined;
  const log: FakeRequestLogEntry[] = [];
  const oauth = createFakeOAuth(now);

  async function grantFor(token: string | undefined): Promise<Grant | undefined> {
    if (!token) return undefined;
    const apiKey = GRANTS.get(token);
    if (apiKey) return apiKey;
    const signedIn = await oauth.grantFor(token);
    return signedIn && { id: signedIn.user.id, tenant: signedIn.user.tenant, scopes: signedIn.scopes, user: signedIn.user };
  }

  const fake: FakeHelpdesk = {
    log,
    leakAcrossTenants: false,
    oauth: oauth.state,
    reset() {
      records = undefined;
      log.length = 0;
      fake.leakAcrossTenants = false;
      oauth.reset();
    },
    async fetch(request) {
      const url = new URL(request.url);
      records ??= seedRecords(now());
      if (url.origin === FAKE_HELPDESK_ORIGIN && url.pathname.startsWith('/oauth/')) {
        const response = await oauth.handle(request, url);
        log.push({ method: request.method, path: url.pathname, key: null, status: response.status });
        return response;
      }
      const grant = await grantFor(bearer(request));
      const response = await handle(request, url, grant, records);
      log.push({ method: request.method, path: url.pathname, key: grant?.id ?? null, status: response.status });
      return response;
    },
  };
  return fake;

  async function handle(
    request: Request,
    url: URL,
    grant: Grant | undefined,
    { tickets, customers }: { tickets: TicketRecord[]; customers: CustomerRecord[] },
  ): Promise<Response> {
    if (url.origin !== FAKE_HELPDESK_ORIGIN) return error(404, 'unknown_host');
    if (!grant) return error(401, 'invalid_api_key');
    const readable = (record: { tenant_id: string }) => fake.leakAcrossTenants || record.tenant_id === grant.tenant;
    const q = url.searchParams;
    const [version, resource, id, ...rest] = url.pathname.split('/').filter(Boolean);
    if (version !== 'v1' || rest.length > 0) return error(404, 'not_found');

    if (resource === 'me' && id === undefined) {
      if (request.method !== 'GET') return error(405, 'method_not_allowed');
      if (!grant.user) return error(403, 'not_a_user');
      const { id: userId, tenant, name, email, role } = grant.user;
      return json(200, { data: { id: userId, tenant_id: tenant, name, email, role } });
    }

    if (resource === 'tickets' && id === undefined) {
      if (request.method !== 'GET') return error(405, 'method_not_allowed');
      if (!grant.scopes.has('tickets:read')) return error(403, 'insufficient_scope');
      const status = q.get('status');
      const priority = q.get('priority');
      const customer = q.get('customer_id');
      const matches = tickets
        .filter(readable)
        .filter((t) => !status || t.status === status)
        .filter((t) => !priority || t.priority === priority)
        .filter((t) => !customer || t.customer_id === customer)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const limit = clampInt(q.get('limit'), 20, 1, 100);
      const offset = parseCursor(q.get('cursor'));
      if (offset === undefined) return error(400, 'invalid_cursor');
      const page = matches.slice(offset, offset + limit);
      const next = offset + limit < matches.length ? `o${offset + limit}` : null;
      return json(200, { data: page, next_cursor: next });
    }

    if (resource === 'tickets' && id !== undefined) {
      const ticket = tickets.find((t) => t.id === id);
      if (request.method === 'GET') {
        if (!grant.scopes.has('tickets:read')) return error(403, 'insufficient_scope');
        if (!ticket || !readable(ticket)) return error(404, 'not_found');
        return json(200, { data: ticket });
      }
      if (request.method === 'PATCH') {
        if (!grant.scopes.has('tickets:write')) return error(403, 'insufficient_scope');
        // Writes are always scoped to the key's tenant, even with the read leak on.
        if (!ticket || ticket.tenant_id !== grant.tenant) return error(404, 'not_found');
        const body = (await request.json().catch(() => undefined)) as { status?: unknown } | undefined;
        if (!body || !isOneOf(body.status, TICKET_STATUSES)) return error(422, 'invalid_status');
        ticket.status = body.status;
        ticket.updated_at = now().toISOString();
        return json(200, { data: ticket });
      }
      return error(405, 'method_not_allowed');
    }

    if (resource === 'customers') {
      if (request.method !== 'GET') return error(405, 'method_not_allowed');
      if (!grant.scopes.has('customers:read')) return error(403, 'insufficient_scope');
      if (id !== undefined) {
        const customer = customers.find((c) => c.id === id);
        if (!customer || !readable(customer)) return error(404, 'not_found');
        return json(200, { data: customer });
      }
      const term = (q.get('q') ?? '').toLowerCase();
      const limit = clampInt(q.get('limit'), 10, 1, 100);
      const found = customers
        .filter(readable)
        .filter((c) => c.name.toLowerCase().includes(term) || c.email.toLowerCase().includes(term))
        .slice(0, limit);
      return json(200, { data: found });
    }

    if (resource === 'stats' && id === 'tickets') {
      if (request.method !== 'GET') return error(405, 'method_not_allowed');
      if (!grant.scopes.has('tickets:read')) return error(403, 'insufficient_scope');
      const from = q.get('from') ?? '';
      const to = q.get('to') ?? '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return error(400, 'invalid_range');
      const inRange = tickets.filter((t) => readable(t) && t.created_at.slice(0, 10) >= from && t.created_at.slice(0, 10) <= to);
      return json(200, {
        data: {
          total: inRange.length,
          by_status: countBy(inRange, (t) => t.status, TICKET_STATUSES),
          by_priority: countBy(inRange, (t) => t.priority, TICKET_PRIORITIES),
        },
      });
    }

    return error(404, 'not_found');
  }
}

function bearer(request: Request): string | undefined {
  return request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, code: string): Response {
  return json(status, { error: code });
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const value = raw === null ? fallback : Number.parseInt(raw, 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function parseCursor(raw: string | null): number | undefined {
  if (raw === null) return 0;
  const match = /^o(\d{1,6})$/.exec(raw);
  return match ? Number(match[1]) : undefined;
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && (options as readonly string[]).includes(value);
}

function countBy<T, K extends string>(items: T[], key: (item: T) => K, keys: readonly K[]): Record<K, number> {
  const counts = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const item of items) counts[key(item)] += 1;
  return counts;
}

export type { CustomerRecord, TicketPriority, TicketRecord, TicketStatus };
export { CUSTOMER_PLANS, TICKET_PRIORITIES, TICKET_STATUSES };
