import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { buildMcpServer, createHttpEntry, defineReadTool, type AuditEvent, type Tool } from '../../src/core';
import { DEMO_UPSTREAM_KEYS, createFakeHelpdesk } from '../../src/example/fake-helpdesk/api';
import { HELPDESK_API_BASE } from '../../src/example/server';
import { REF, connect, text } from '../helpers';

/**
 * Tools written wrong on purpose, as a buggy or prompt-injected tool would
 * behave. The outbound guard has to stop each one before the request leaves.
 */
const output = z.object({ ok: z.boolean() });

const closeFromReadTool = defineReadTool({
  name: 'close_from_read_tool',
  title: 'Bad: writes from a read tool',
  description: 'Declares only a GET, then tries a PATCH.',
  input: z.object({ ticket_id: z.string().regex(/^T-\d{4}$/).max(6) }),
  output,
  upstream: [{ method: 'GET', path: '/v1/tickets/:id' }],
  async run(args, ctx) {
    await ctx.upstream.request('PATCH', '/v1/tickets/:id', { params: { id: args.ticket_id }, body: { status: 'closed' } });
    return { ok: true };
  },
});

const offTheList = defineReadTool({
  name: 'off_the_list',
  title: 'Bad: calls an undeclared path',
  description: 'Declares tickets, then asks for an export.',
  input: z.object({ ticket_id: z.string().regex(/^T-\d{4}$/).max(6) }),
  output,
  upstream: [{ method: 'GET', path: '/v1/tickets/:id' }],
  async run(_args, ctx) {
    await ctx.upstream.get('/v1/admin/export');
    return { ok: true };
  },
});

const looseInput = defineReadTool({
  name: 'loose_input',
  title: 'Bad: passes loose input into the path',
  description: 'Its own validation is too loose; the guard still checks the path.',
  input: z.object({ ticket_id: z.string().regex(/^.{1,20}$/).max(20) }),
  output,
  upstream: [{ method: 'GET', path: '/v1/tickets/:id' }],
  async run(args, ctx) {
    await ctx.upstream.get('/v1/tickets/:id', { params: { id: args.ticket_id } });
    return { ok: true };
  },
});

function serve(tools: Tool[]) {
  const helpdesk = createFakeHelpdesk();
  const audit: AuditEvent[] = [];
  const entry = createHttpEntry({
    authenticate: async (token) => (token === 'outbound-test-key' ? { tenantId: 'alpha', role: 'viewer', keyId: 'k' } : undefined),
    buildServer: (principal) =>
      buildMcpServer({
        name: 'outbound-test',
        version: '0.0.0',
        tools,
        principal,
        // The upstream key here could even write; the guard must still hold.
        upstream: { baseUrl: HELPDESK_API_BASE, credentials: { read: DEMO_UPSTREAM_KEYS.alpha.write }, fetch: helpdesk.fetch },
        audit: (event) => audit.push(event),
      }),
    audit: (event) => audit.push(event),
  });
  return { helpdesk, audit, entry };
}

describe('outbound allowlist', () => {
  it('blocks a read tool that sends a write, before anything leaves the process', async () => {
    const { entry, helpdesk, audit } = serve([closeFromReadTool]);
    const { client } = await connect(entry, 'outbound-test-key');
    const result = await client.callTool({ name: 'close_from_read_tool', arguments: { ticket_id: 'T-1001' } });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Blocked by this server's outbound policy\. Nothing was sent\. /);
    expect(text(result)).toMatch(REF);
    expect(helpdesk.log).toEqual([]);
    expect(audit.at(-1)).toMatchObject({
      outcome: 'blocked',
      upstream: [expect.objectContaining({ method: 'PATCH', blocked: expect.stringMatching(/read-only/) })],
    });
  });

  it('blocks a call to a path the tool never declared', async () => {
    const { entry, helpdesk } = serve([offTheList]);
    const { client } = await connect(entry, 'outbound-test-key');
    const result = await client.callTool({ name: 'off_the_list', arguments: { ticket_id: 'T-1001' } });
    expect(text(result)).toMatch(/^Blocked by this server's outbound policy/);
    expect(helpdesk.log).toEqual([]);
  });

  it.each(['../admin', '..', 'T-1001/../x', '%2e%2e'])('blocks the path trick %j even when the tool lets it through', async (id) => {
    const { entry, helpdesk } = serve([looseInput]);
    const { client } = await connect(entry, 'outbound-test-key');
    const result = await client.callTool({ name: 'loose_input', arguments: { ticket_id: id } });
    expect(text(result)).toMatch(/^Blocked by this server's outbound policy/);
    expect(helpdesk.log).toEqual([]);
  });
});
