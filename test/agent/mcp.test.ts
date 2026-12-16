import { afterEach, describe, expect, it } from 'vitest';
import { connectMcp, type ToolHost } from '../../src/agent';
import { KEYS, asReceived, harness, writes, type Harness } from '../helpers';

let open: Array<ToolHost & { close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(open.map((host) => host.close()));
  open = [];
});

async function hostFor(h: Harness, key: string) {
  const host = await connectMcp({
    url: 'http://mcp.test/mcp',
    token: key,
    serverConfirmsWrites: true,
    fetch: (url, init) => h.app.fetch(asReceived(new Request(url, init))),
  });
  open.push(host);
  return host;
}

describe('MCP host', () => {
  it("lists the caller's tools, marks which only read, and passes on the server's instructions", async () => {
    const h = harness();
    const editor = await hostFor(h, KEYS.alphaEditor);
    const tools = await editor.tools();

    expect(tools.filter((tool) => !tool.readOnly).map((tool) => tool.name)).toEqual(['update_ticket_status']);
    expect(tools.find((tool) => tool.name === 'list_tickets')).toMatchObject({ readOnly: true, inputSchema: { type: 'object' } });
    expect(editor.instructions?.()).toContain('Read access to one helpdesk account');
    expect(editor.confirmsWrites).toBe(true);

    const viewer = await hostFor(h, KEYS.alphaViewer);
    expect((await viewer.tools()).every((tool) => tool.readOnly)).toBe(true);
  });

  it('returns what a read tool returns', async () => {
    const h = harness();
    const host = await hostFor(h, KEYS.alphaViewer);
    const outcome = await host.call('get_ticket', { ticket_id: 'T-1007' });

    expect(outcome).toMatchObject({ type: 'result', isError: false });
    expect(outcome.type === 'result' && JSON.parse(outcome.text)).toMatchObject({ id: 'T-1007', assignee: 'Sam' });
  });

  it("passes on the server's question, and the ticket changes only after yes", async () => {
    const h = harness();
    const host = await hostFor(h, KEYS.alphaEditor);
    await host.tools();
    const args = { ticket_id: 'T-1001', status: 'resolved' };

    const asked = await host.call('update_ticket_status', args);
    expect(asked.type).toBe('confirm');
    expect(asked.type === 'confirm' && asked.message).toMatch(/T-1001.*open.*resolved/);
    expect(writes(h.helpdesk)).toHaveLength(0);

    const done = await host.call('update_ticket_status', args, { resume: asked.type === 'confirm' ? asked.resume : '', accept: true });
    expect(done).toMatchObject({ type: 'result', isError: false });
    expect(writes(h.helpdesk)).toHaveLength(1);
  });

  it('changes nothing when the person says no', async () => {
    const h = harness();
    const host = await hostFor(h, KEYS.alphaEditor);
    const args = { ticket_id: 'T-1002', status: 'closed' };
    const asked = await host.call('update_ticket_status', args);
    const declined = await host.call('update_ticket_status', args, { resume: asked.type === 'confirm' ? asked.resume : '', accept: false });

    expect(declined).toEqual({ type: 'result', isError: true, text: 'No change made: the user declined.' });
    expect(writes(h.helpdesk)).toHaveLength(0);
  });

  it('asks again when a yes is sent with different input', async () => {
    const h = harness();
    const host = await hostFor(h, KEYS.alphaEditor);
    const asked = await host.call('update_ticket_status', { ticket_id: 'T-1001', status: 'resolved' });
    const swapped = await host.call(
      'update_ticket_status',
      { ticket_id: 'T-1006', status: 'closed' },
      { resume: asked.type === 'confirm' ? asked.resume : '', accept: true },
    );

    expect(swapped.type).toBe('confirm');
    expect(writes(h.helpdesk)).toHaveLength(0);
  });

  it("doesn't call a tool the server didn't list", async () => {
    const h = harness();
    const viewer = await hostFor(h, KEYS.alphaViewer);
    expect(await viewer.call('update_ticket_status', { ticket_id: 'T-1001', status: 'resolved' })).toEqual({
      type: 'result',
      isError: true,
      text: 'Not run: the server has no tool named update_ticket_status.',
    });
    expect(h.helpdesk.log).toEqual([]);
  });

  it('refuses a damaged confirmation', async () => {
    const h = harness();
    const host = await hostFor(h, KEYS.alphaEditor);
    await expect(
      host.call('update_ticket_status', { ticket_id: 'T-1001', status: 'resolved' }, { resume: '{"fields":"x"}', accept: true }),
    ).rejects.toThrow('damaged');
  });
});
