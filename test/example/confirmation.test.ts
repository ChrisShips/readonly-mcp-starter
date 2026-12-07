import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import { KEYS, YES, connect, harness, text, writes, type Harness } from '../helpers';

interface InputRequiredShape {
  resultType: 'input_required';
  inputRequests: Record<string, { method: string; params: { message: string; requestedSchema: unknown } }>;
  requestState: string;
}

const CHANGE = { ticket_id: 'T-1001', status: 'resolved' } as const;

describe('a person confirms before data changes', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('shows the exact change, then saves it after a yes', async () => {
    const { client, prompts } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const result = await client.callTool({ name: 'update_ticket_status', arguments: CHANGE });

    expect(prompts).toEqual(['Change ticket T-1001 ("Chain slips after first ride") from open to resolved?']);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ id: 'T-1001', status: 'resolved' });
    // One write, sent with the write key; every read used the read-only key.
    expect(writes(h.helpdesk)).toEqual([
      expect.objectContaining({ method: 'PATCH', path: '/v1/tickets/T-1001', key: 'alpha_write', status: 200 }),
    ]);
    expect(h.helpdesk.log.filter((entry) => entry.method === 'GET').every((entry) => entry.key === 'alpha_read')).toBe(true);
    expect(h.audit.filter((event) => event.tool === 'update_ticket_status').map((event) => event.outcome)).toEqual([
      'confirmation_requested',
      'ok',
    ]);
  });

  it.each([
    ['declines', { action: 'decline' } as const, /^No change made: the user declined\./],
    ['dismisses the prompt', { action: 'cancel' } as const, /^No change made: the user dismissed the confirmation\./],
    ['accepts without ticking the box', { action: 'accept', content: { confirm: false } } as const, /left unchecked/],
    ['accepts an empty form', { action: 'accept' } as const, /left unchecked/],
  ])('changes nothing when the person %s', async (_label, answer, message) => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer });
    const result = await client.callTool({ name: 'update_ticket_status', arguments: CHANGE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it("refuses to write through a client that can't show a prompt", async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor); // no elicitation capability declared
    const result = await client.callTool({ name: 'update_ticket_status', arguments: CHANGE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/can't show a confirmation prompt/);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it("doesn't ask when there is nothing to change", async () => {
    const { client, prompts } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const result = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1003', status: 'resolved' } });
    expect(text(result)).toMatch(/^Ticket T-1003 is already resolved\. Nothing to change\./);
    expect(prompts).toEqual([]);
    expect(writes(h.helpdesk)).toEqual([]);
  });
});

describe('a confirmation covers one exact change', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const yes = { confirm: { action: 'accept', content: { confirm: true } } };

  async function ask(client: Client, args: Record<string, unknown>): Promise<InputRequiredShape> {
    const first = (await client.callTool(
      { name: 'update_ticket_status', arguments: args },
      { allowInputRequired: true },
    )) as unknown as InputRequiredShape;
    expect(first.resultType).toBe('input_required');
    return first;
  }

  function retry(client: Client, args: Record<string, unknown>, extra: { inputResponses?: unknown; requestState?: string }) {
    return client.callTool({ name: 'update_ticket_status', arguments: args, ...extra } as never, {
      allowInputRequired: true,
    }) as Promise<unknown>;
  }

  it('asks again if the input changed after the person said yes', async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const first = await ask(client, CHANGE);
    expect(first.inputRequests.confirm!.params.message).toMatch(/from open to resolved\?$/);

    const swapped = (await retry(client, { ticket_id: 'T-1001', status: 'closed' }, {
      inputResponses: yes,
      requestState: first.requestState,
    })) as InputRequiredShape;
    expect(swapped.resultType).toBe('input_required');
    expect(swapped.inputRequests.confirm!.params.message).toMatch(/from open to closed\?$/);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it('needs the signed state, not just a yes', async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const result = (await retry(client, CHANGE, { inputResponses: yes })) as InputRequiredShape;
    expect(result.resultType).toBe('input_required');
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it('rejects a tampered state', async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const first = await ask(client, CHANGE);
    const tampered = `${first.requestState.slice(0, -2)}${first.requestState.endsWith('AA') ? 'BB' : 'AA'}`;
    await expect(retry(client, CHANGE, { inputResponses: yes, requestState: tampered })).rejects.toThrow(/requestState/);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it('rejects a confirmation replayed with another key', async () => {
    const first = await ask((await connect(h.app, KEYS.alphaEditor, { answer: YES })).client, CHANGE);
    const other = (await connect(h.app, KEYS.alphaEditor2, { answer: YES })).client;
    await expect(retry(other, CHANGE, { inputResponses: yes, requestState: first.requestState })).rejects.toThrow(/requestState/);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it('expires after ten minutes', async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const first = await ask(client, CHANGE);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    await expect(retry(client, CHANGE, { inputResponses: yes, requestState: first.requestState })).rejects.toThrow(/requestState/);
    expect(writes(h.helpdesk)).toEqual([]);
  });

  it('saves with the signed state and a yes', async () => {
    const { client } = await connect(h.app, KEYS.alphaEditor, { answer: YES });
    const first = await ask(client, CHANGE);
    const done = (await retry(client, CHANGE, { inputResponses: yes, requestState: first.requestState })) as {
      structuredContent?: unknown;
    };
    expect(done.structuredContent).toMatchObject({ id: 'T-1001', status: 'resolved' });
    expect(writes(h.helpdesk)).toHaveLength(1);
  });
});
