import { beforeEach, describe, expect, it } from 'vitest';
import { KEYS, REF, connect, harness, text, type Harness } from '../helpers';

type Listed = { tickets: { id: string }[] };

describe('tenant isolation', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("lists only the caller's tenant", async () => {
    const alpha = (await connect(h.app, KEYS.alphaViewer)).client;
    const beta = (await connect(h.app, KEYS.betaViewer)).client;
    const alphaIds = ((await alpha.callTool({ name: 'list_tickets', arguments: { limit: 50 } })).structuredContent as Listed).tickets.map(
      (t) => t.id,
    );
    const betaIds = ((await beta.callTool({ name: 'list_tickets', arguments: { limit: 50 } })).structuredContent as Listed).tickets.map(
      (t) => t.id,
    );
    expect(alphaIds).toHaveLength(7);
    expect(alphaIds.every((id) => id.startsWith('T-1'))).toBe(true);
    expect(betaIds).toHaveLength(4);
    expect(betaIds.every((id) => id.startsWith('T-2'))).toBe(true);
  });

  it("can't read another tenant's record by id", async () => {
    const { client } = await connect(h.app, KEYS.alphaViewer);
    const ticket = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'T-2001' } });
    expect(ticket.isError).toBe(true);
    expect(text(ticket)).toMatch(/^Ticket T-2001 was not found\./);
    const customer = await client.callTool({ name: 'get_customer', arguments: { customer_id: 'C-2001' } });
    expect(text(customer)).toMatch(/^Customer C-2001 was not found\./);
  });

  it("calls upstream with the caller's tenant key, and the read-only one", async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor);
    await client.callTool({ name: 'list_tickets', arguments: {} });
    await client.callTool({ name: 'get_customer', arguments: { customer_id: 'C-1001' } });
    expect(h.helpdesk.log.length).toBeGreaterThan(0);
    expect(h.helpdesk.log.every((entry) => entry.key === 'alpha_read')).toBe(true);
  });

  it('fails closed if the upstream returns another tenant’s data', async () => {
    h.helpdesk.leakAcrossTenants = true;
    const { client } = await connect(h.app, KEYS.alphaViewer);

    const ticket = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'T-2001' } });
    expect(ticket.isError).toBe(true);
    expect(text(ticket)).toMatch(/^Internal error\. /);
    expect(text(ticket)).toMatch(REF);
    expect(JSON.stringify(ticket)).not.toContain('Subscription box');
    expect(h.audit.at(-1)).toMatchObject({ event: 'tool_call', tool: 'get_ticket', outcome: 'tenant_mismatch' });

    // A list with one foreign record fails as a whole instead of being filtered quietly.
    const list = await client.callTool({ name: 'list_tickets', arguments: { limit: 50 } });
    expect(list.isError).toBe(true);
    expect(JSON.stringify(list)).not.toMatch(/T-2\d{3}/);
  });

  it('takes the tenant from the key, never from tool input', async () => {
    const { client } = await connect(h.app, KEYS.alphaViewer);
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {}).filter((name) => /tenant|org/i.test(name))).toEqual([]);
    }
    const smuggled = await client
      .callTool({ name: 'list_tickets', arguments: { tenant_id: 'beta', limit: 50 } })
      .catch((error: unknown) => ({ rejected: String(error) }));
    expect(JSON.stringify(smuggled)).not.toMatch(/T-2\d{3}/);
  });
});
