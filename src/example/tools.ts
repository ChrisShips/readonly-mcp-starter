import * as z from 'zod';
import {
  NotFoundError,
  UpstreamHttpError,
  UserInputError,
  defineReadTool,
  defineWriteTool,
  type ReadContext,
} from '../core';

/**
 * The example's tools: six that read and one that writes after the user
 * confirms. Each does one job, takes only bounded input, and may call only
 * the upstream paths it lists.
 */

// Inputs. Ids are patterns, choices are enums, numbers have bounds.
const TicketId = z.string().regex(/^T-\d{4,8}$/).max(10).describe('Ticket id, such as T-1001');
const CustomerId = z.string().regex(/^C-\d{4,8}$/).max(10).describe('Customer id, such as C-1001');
const Status = z.enum(['open', 'pending', 'resolved', 'closed']);
const Priority = z.enum(['low', 'normal', 'high', 'urgent']);
const Plan = z.enum(['free', 'pro', 'business']);

// What the helpdesk API returns. Parsing it means an API change fails loudly
// instead of passing odd data to the model.
const ApiTicket = z.object({
  id: z.string(),
  tenant_id: z.string(),
  subject: z.string(),
  description: z.string(),
  status: Status,
  priority: Priority,
  customer_id: z.string(),
  assignee: z.string().nullable(),
  tags: z.array(z.string()),
  created_at: z.string(),
  updated_at: z.string(),
});
const ApiCustomer = z.object({
  id: z.string(),
  tenant_id: z.string(),
  name: z.string(),
  email: z.string(),
  plan: Plan,
  created_at: z.string(),
});
const OneTicket = z.object({ data: ApiTicket });
const TicketPage = z.object({ data: z.array(ApiTicket), next_cursor: z.string().nullable() });
const OneCustomer = z.object({ data: ApiCustomer });
const CustomerList = z.object({ data: z.array(ApiCustomer) });
const StatsBody = z.object({
  data: z.object({
    total: z.number(),
    by_status: z.record(Status, z.number()),
    by_priority: z.record(Priority, z.number()),
  }),
});

// What the model gets back. Only these fields leave the server.
const TicketSummary = z.object({
  id: z.string(),
  subject: z.string(),
  status: Status,
  priority: Priority,
  customer_id: z.string(),
  assignee: z.string().nullable(),
  updated_at: z.string(),
});
const TicketDetail = TicketSummary.extend({
  description: z.string(),
  tags: z.array(z.string()),
  created_at: z.string(),
});
const CustomerSummary = z.object({ id: z.string(), name: z.string(), email: z.string(), plan: Plan });

type Ticket = z.infer<typeof ApiTicket>;

function summarize(ticket: Ticket): z.infer<typeof TicketSummary> {
  const { id, subject, status, priority, customer_id, assignee, updated_at } = ticket;
  return { id, subject, status, priority, customer_id, assignee, updated_at };
}

/** Turns the API's 404 into a message for the model, built from validated input only. */
async function notFoundAs<T>(message: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof UpstreamHttpError && error.status === 404) throw new NotFoundError(message);
    throw error;
  }
}

async function fetchTicket(ctx: ReadContext, id: string): Promise<Ticket> {
  const body = await notFoundAs(`Ticket ${id} was not found.`, ctx.upstream.get('/v1/tickets/:id', { params: { id } }));
  const ticket = OneTicket.parse(body).data;
  ctx.ensureTenant(ticket.tenant_id);
  return ticket;
}

export const listTickets = defineReadTool({
  name: 'list_tickets',
  title: 'List tickets',
  description:
    'Lists support tickets, most recently updated first. Filter by status, priority, or customer. ' +
    'Returns up to `limit` tickets (default 20, max 50) and `next_cursor` for the next page. ' +
    'Use get_ticket for the full text of one ticket.',
  input: z.object({
    status: Status.optional(),
    priority: Priority.optional(),
    customer_id: CustomerId.optional(),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).max(64).optional().describe('next_cursor from the previous page'),
  }),
  output: z.object({ tickets: z.array(TicketSummary), next_cursor: z.string().nullable() }),
  upstream: [{ method: 'GET', path: '/v1/tickets' }],
  async run(args, ctx) {
    let body: unknown;
    try {
      body = await ctx.upstream.get('/v1/tickets', {
        query: {
          status: args.status,
          priority: args.priority,
          customer_id: args.customer_id,
          limit: args.limit,
          cursor: args.cursor,
        },
      });
    } catch (error) {
      if (error instanceof UpstreamHttpError && error.status === 400) {
        throw new UserInputError('That cursor is not valid. Call list_tickets again without it.');
      }
      throw error;
    }
    const page = TicketPage.parse(body);
    return {
      tickets: page.data.map((ticket) => {
        ctx.ensureTenant(ticket.tenant_id);
        return summarize(ticket);
      }),
      next_cursor: page.next_cursor,
    };
  },
});

export const getTicket = defineReadTool({
  name: 'get_ticket',
  title: 'Get a ticket',
  description: 'Returns one ticket with its full description, tags, and timestamps.',
  input: z.object({ ticket_id: TicketId }),
  output: TicketDetail,
  upstream: [{ method: 'GET', path: '/v1/tickets/:id' }],
  async run(args, ctx) {
    const ticket = await fetchTicket(ctx, args.ticket_id);
    return { ...summarize(ticket), description: ticket.description, tags: ticket.tags, created_at: ticket.created_at };
  },
});

export const searchCustomers = defineReadTool({
  name: 'search_customers',
  title: 'Search customers',
  description:
    'Finds customers whose name or email contains the search text. Returns id, name, email, and plan, up to `limit` results (default 10, max 25).',
  input: z.object({
    query: z.string().trim().min(2).max(64).describe('Part of a name or email address'),
    limit: z.number().int().min(1).max(25).default(10),
  }),
  freeText: ['query'],
  output: z.object({ customers: z.array(CustomerSummary) }),
  upstream: [{ method: 'GET', path: '/v1/customers' }],
  async run(args, ctx) {
    const body = await ctx.upstream.get('/v1/customers', { query: { q: args.query, limit: args.limit } });
    return {
      customers: CustomerList.parse(body).data.map((customer) => {
        ctx.ensureTenant(customer.tenant_id);
        const { id, name, email, plan } = customer;
        return { id, name, email, plan };
      }),
    };
  },
});

export const getCustomer = defineReadTool({
  name: 'get_customer',
  title: 'Get a customer',
  description: 'Returns one customer with their plan, sign-up date, and how many of their tickets are open.',
  input: z.object({ customer_id: CustomerId }),
  output: CustomerSummary.extend({ created_at: z.string(), open_tickets: z.number().int() }),
  upstream: [
    { method: 'GET', path: '/v1/customers/:id' },
    { method: 'GET', path: '/v1/tickets' },
  ],
  async run(args, ctx) {
    const body = await notFoundAs(
      `Customer ${args.customer_id} was not found.`,
      ctx.upstream.get('/v1/customers/:id', { params: { id: args.customer_id } }),
    );
    const customer = OneCustomer.parse(body).data;
    ctx.ensureTenant(customer.tenant_id);
    const open = TicketPage.parse(
      await ctx.upstream.get('/v1/tickets', { query: { customer_id: customer.id, status: 'open', limit: 100 } }),
    );
    for (const ticket of open.data) ctx.ensureTenant(ticket.tenant_id);
    const { id, name, email, plan, created_at } = customer;
    return { id, name, email, plan, created_at, open_tickets: open.data.length };
  },
});

const MAX_RANGE_DAYS = 92;

export const countTickets = defineReadTool({
  name: 'count_tickets',
  title: 'Count tickets',
  description: `Counts tickets created between two dates (inclusive), by status and by priority. The range can be at most ${MAX_RANGE_DAYS} days.`,
  input: z.object({
    from: z.iso.date().describe('First day, YYYY-MM-DD'),
    to: z.iso.date().describe('Last day, YYYY-MM-DD, inclusive'),
  }),
  output: z.object({
    from: z.string(),
    to: z.string(),
    total: z.number().int(),
    by_status: z.record(Status, z.number().int()),
    by_priority: z.record(Priority, z.number().int()),
  }),
  upstream: [{ method: 'GET', path: '/v1/stats/tickets' }],
  async run(args, ctx) {
    const days = (Date.parse(args.to) - Date.parse(args.from)) / 86_400_000 + 1;
    if (days < 1) throw new UserInputError('`from` must be on or before `to`.');
    if (days > MAX_RANGE_DAYS) throw new UserInputError(`The range can be at most ${MAX_RANGE_DAYS} days.`);
    // Totals have no per-record owner to check, so isolation here rests on the tenant's own upstream key.
    const stats = StatsBody.parse(await ctx.upstream.get('/v1/stats/tickets', { query: { from: args.from, to: args.to } }));
    return { from: args.from, to: args.to, ...stats.data };
  },
});

export const updateTicketStatus = defineWriteTool({
  name: 'update_ticket_status',
  title: 'Change a ticket status',
  description:
    "Changes one ticket's status. The user sees the exact change and must confirm it before anything is saved; " +
    'if they decline, nothing changes.',
  input: z.object({ ticket_id: TicketId, status: Status }),
  output: z.object({ id: z.string(), status: Status, updated_at: z.string() }),
  roles: ['editor'],
  idempotent: true,
  upstream: {
    read: [{ method: 'GET', path: '/v1/tickets/:id' }],
    write: [{ method: 'PATCH', path: '/v1/tickets/:id' }],
  },
  async describe(args, ctx) {
    const ticket = await fetchTicket(ctx, args.ticket_id);
    if (ticket.status === args.status) {
      throw new UserInputError(`Ticket ${ticket.id} is already ${ticket.status}. Nothing to change.`);
    }
    return `Change ticket ${ticket.id} ("${truncate(ticket.subject, 80)}") from ${ticket.status} to ${args.status}?`;
  },
  async apply(args, ctx) {
    const body = await notFoundAs(
      `Ticket ${args.ticket_id} was not found.`,
      ctx.writer.request('PATCH', '/v1/tickets/:id', { params: { id: args.ticket_id }, body: { status: args.status } }),
    );
    const ticket = OneTicket.parse(body).data;
    ctx.ensureTenant(ticket.tenant_id);
    return { id: ticket.id, status: ticket.status, updated_at: ticket.updated_at };
  },
});

const MeBody = z.object({
  data: z.object({ id: z.string(), tenant_id: z.string(), name: z.string(), email: z.string(), role: z.string() }),
});

export const getCurrentAccount = defineReadTool({
  name: 'get_current_account',
  title: 'Current account',
  description:
    "Shows who this connection acts as: the helpdesk tenant, the role, and the person's name and email " +
    'when they signed in themselves. A shared API key has no person behind it.',
  input: z.object({}),
  output: z.object({
    tenant_id: z.string(),
    role: z.string(),
    sign_in: z.enum(['personal', 'shared_key']),
    user: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
  }),
  upstream: [{ method: 'GET', path: '/v1/me' }],
  async run(_args, ctx) {
    const { tenantId, role, userId } = ctx.principal;
    const base = { tenant_id: tenantId, role };
    // A shared key belongs to the tenant, not a person, so there's no one to look up.
    if (userId === undefined) return { ...base, sign_in: 'shared_key' as const, user: null };
    const me = MeBody.parse(await ctx.upstream.get('/v1/me')).data;
    ctx.ensureTenant(me.tenant_id);
    return { ...base, sign_in: 'personal' as const, user: { id: me.id, name: me.name, email: me.email } };
  },
});

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const helpdeskTools = [
  listTickets,
  getTicket,
  searchCustomers,
  getCustomer,
  countTickets,
  getCurrentAccount,
  updateTicketStatus,
];
