import { describe, expect, it } from 'vitest';
import { helpdeskTools } from '../../src/example/tools';
import { KEYS, YES, connect, harness, writes } from '../helpers';

const READ_TOOLS = ['list_tickets', 'get_ticket', 'search_customers', 'get_customer', 'count_tickets', 'get_current_account'];

async function toolNames(h: ReturnType<typeof harness>, key: string, era: 'modern' | 'legacy' = 'modern') {
  const { client } = await connect(h.app, key, { era, answer: YES });
  return (await client.listTools()).tools.map((tool) => tool.name).sort();
}

describe('roles', () => {
  it('gives viewers the read tools only, each marked read-only', async () => {
    const h = harness();
    const { client } = await connect(h.app, KEYS.alphaViewer, { answer: YES });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it('adds the write tool for editors, marked as a write', async () => {
    const h = harness();
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const write = (await client.listTools()).tools.find((tool) => tool.name === 'update_ticket_status');
    expect(write?.annotations).toMatchObject({ readOnlyHint: false });
  });

  it("doesn't let a viewer call the write tool by name", async () => {
    const h = harness();
    const { client } = await connect(h.app, KEYS.alphaViewer, { answer: YES });
    const outcome = await client
      .callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1001', status: 'closed' } })
      .then((result) => (result.isError ? 'error' : 'ok'), () => 'rejected');
    expect(outcome).not.toBe('ok');
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it("drops the write tool where a confirmation can't be shown or signed", async () => {
    // 2025-era clients over stateless HTTP can't receive a confirmation prompt.
    expect(await toolNames(harness(), KEYS.alphaEditor, 'legacy')).toEqual([...READ_TOOLS].sort());
    // No signing key configured: writes are off for everyone.
    expect(await toolNames(harness({ env: { CONFIRMATION_KEY: '' } }), KEYS.alphaEditor)).toEqual([...READ_TOOLS].sort());
    // The tenant has no upstream write key.
    const readOnlyUpstream = JSON.stringify({ alpha: { read: 'hd_demo_alpha_read' }, beta: { read: 'hd_demo_beta_read' } });
    expect(await toolNames(harness({ env: { UPSTREAM_KEYS: readOnlyUpstream } }), KEYS.alphaEditor)).toEqual([...READ_TOOLS].sort());
  });

  it('says a shared key has no person behind it, without asking the helpdesk', async () => {
    const h = harness();
    const { client } = await connect(h.app, KEYS.alphaViewer, { answer: YES });
    const result = await client.callTool({ name: 'get_current_account', arguments: {} });
    expect(result.structuredContent).toEqual({ tenant_id: 'alpha', role: 'viewer', sign_in: 'shared_key', user: null });
    expect(h.helpdesk.log).toEqual([]);
  });

  it('declares only GET calls for every read tool', () => {
    for (const tool of helpdeskTools.filter((t) => t.access === 'read')) {
      if (tool.access !== 'read') continue;
      expect(tool.upstream.every((rule) => rule.method === 'GET')).toBe(true);
    }
  });
});
