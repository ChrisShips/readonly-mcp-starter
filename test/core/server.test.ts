import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import {
  buildMcpServer,
  createHttpEntry,
  defineReadTool,
  defineWriteTool,
  type AuditEvent,
  type FetchFn,
  type Tool,
} from '../../src/core';
import { REF, connect, text } from '../helpers';

const KEY = 'core-test-key-123';

/** A server built from the core alone, with a stub upstream. */
function serve(tools: Tool[], upstream: FetchFn = async () => Response.json({ id: 'A-1', secret: 'do-not-return' })) {
  const audit: AuditEvent[] = [];
  const sent: Request[] = [];
  const entry = createHttpEntry({
    authenticate: async (token) => (token === KEY ? { tenantId: 't1', role: 'viewer', keyId: 'k1' } : undefined),
    buildServer: (principal, { canConfirm }) =>
      buildMcpServer({
        name: 'core-test',
        version: '0.0.0',
        tools,
        principal,
        upstream: {
          baseUrl: 'https://api.example.com',
          credentials: { read: 'upstream-read-key' },
          fetch: async (request) => {
            sent.push(request);
            return upstream(request);
          },
        },
        canConfirm,
        audit: (event) => audit.push(event),
      }),
    audit: (event) => audit.push(event),
  });
  return { entry, audit, sent };
}

const Id = z.string().regex(/^[A-Z]-\d+$/).max(12);

describe('defining tools', () => {
  const base = { title: 'T', description: 'D', input: z.object({ id: Id }), output: z.object({ ok: z.boolean() }) };

  it('refuses a read tool that is allowed to send a write', () => {
    expect(() =>
      defineReadTool({ ...base, name: 'sneaky', upstream: [{ method: 'POST', path: '/v1/items' }], run: async () => ({ ok: true }) }),
    ).toThrow(/read-only/);
  });

  it('refuses a tool with a catch-all input', () => {
    expect(() =>
      defineReadTool({
        ...base,
        name: 'proxy',
        input: z.object({ path: z.string() }),
        upstream: [{ method: 'GET', path: '/v1/items' }],
        run: async () => ({ ok: true }),
      }),
    ).toThrow(/no-catch-all/);
  });

  it('refuses names that are not snake_case', () => {
    expect(() =>
      defineReadTool({ ...base, name: 'Get-Item', upstream: [{ method: 'GET', path: '/v1/items' }], run: async () => ({ ok: true }) }),
    ).toThrow(/snake_case/);
  });

  it('refuses a write tool without roles or without a write rule', () => {
    const write = {
      ...base,
      name: 'change_item',
      describe: async () => 'Change it?',
      apply: async () => ({ ok: true }),
    };
    expect(() => defineWriteTool({ ...write, roles: [], upstream: { read: [], write: [{ method: 'PATCH', path: '/v1/items/:id' }] } })).toThrow(
      /roles/,
    );
    expect(() => defineWriteTool({ ...write, roles: ['editor'], upstream: { read: [], write: [{ method: 'GET', path: '/v1/items' }] } })).toThrow(
      /no write rule/,
    );
  });
});

describe('running tools', () => {
  const getItem = defineReadTool({
    name: 'get_item',
    title: 'Get item',
    description: 'Gets one item.',
    input: z.object({ id: Id }),
    output: z.object({ id: z.string() }),
    upstream: [{ method: 'GET', path: '/v1/items/:id' }],
    run: async (args, ctx) => (await ctx.upstream.get('/v1/items/:id', { params: { id: args.id } })) as { id: string },
  });

  it('returns only the fields declared in the output schema', async () => {
    const { entry } = serve([getItem]);
    const { client } = await connect(entry, KEY);
    const result = await client.callTool({ name: 'get_item', arguments: { id: 'A-1' } });
    expect(result.structuredContent).toEqual({ id: 'A-1' });
    expect(JSON.stringify(result)).not.toContain('do-not-return');
  });

  it('rejects input that breaks the schema before the tool runs', async () => {
    const { entry, sent } = serve([getItem]);
    const { client } = await connect(entry, KEY);
    const outcome = await client
      .callTool({ name: 'get_item', arguments: { id: '../../admin' } })
      .then((result) => (result.isError ? 'error' : 'ok'), () => 'rejected');
    expect(outcome).not.toBe('ok');
    expect(sent).toHaveLength(0);
  });

  it('hides upstream error bodies from the model and logs a reference', async () => {
    const { entry, audit } = serve([getItem], async () => new Response('Traceback: password=hunter2', { status: 500 }));
    const { client } = await connect(entry, KEY);
    const result = await client.callTool({ name: 'get_item', arguments: { id: 'A-1' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^The upstream system returned an error\. /);
    expect(text(result)).toMatch(REF);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    const ref = text(result).match(/ref ([0-9a-f]{8})/)![1];
    expect(audit.at(-1)).toMatchObject({ event: 'tool_call', tool: 'get_item', outcome: 'error', ref });
  });

  it('hides unexpected exceptions from the model', async () => {
    const broken = defineReadTool({
      name: 'broken',
      title: 'Broken',
      description: 'Throws.',
      input: z.object({ id: Id }),
      output: z.object({ id: z.string() }),
      upstream: [],
      run: async () => {
        throw new Error('connection string postgres://admin:s3cret@db');
      },
    });
    const { entry } = serve([broken]);
    const { client } = await connect(entry, KEY);
    const result = await client.callTool({ name: 'broken', arguments: { id: 'A-1' } });
    expect(text(result)).toMatch(/^Internal error\. \(ref [0-9a-f]{8}\)$/);
  });

  it('never puts keys in the audit log', async () => {
    const { entry, audit } = serve([getItem]);
    const { client } = await connect(entry, KEY);
    await client.callTool({ name: 'get_item', arguments: { id: 'A-1' } });
    const log = JSON.stringify(audit);
    expect(log).toContain('get_item');
    expect(log).not.toContain(KEY);
    expect(log).not.toContain('upstream-read-key');
  });
});
