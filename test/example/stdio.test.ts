import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { text, type Answer } from '../helpers';

const ENTRY = fileURLToPath(new URL('../../dist/stdio.mjs', import.meta.url));

const open: Client[] = [];

async function start(options: { era: 'modern' | 'legacy'; role?: string; answer?: Answer }): Promise<{ client: Client; prompts: string[] }> {
  const prompts: string[] = [];
  const client = new Client(
    { name: 'stdio-test', version: '1.0.0' },
    {
      ...(options.answer ? { capabilities: { elicitation: { form: {} } } } : {}),
      ...(options.era === 'modern' ? { versionNegotiation: { mode: 'auto' as const } } : {}),
    },
  );
  const answer = options.answer;
  if (answer) {
    client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      return answer;
    });
  }
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY],
      env: {
        PATH: process.env.PATH ?? '',
        HELPDESK_TENANT: 'alpha',
        MCP_ROLE: options.role ?? 'editor',
        HELPDESK_READ_KEY: 'hd_demo_alpha_read',
        HELPDESK_WRITE_KEY: 'hd_demo_alpha_write',
      },
      stderr: 'pipe',
    }),
  );
  open.push(client);
  return { client, prompts };
}

beforeAll(() => {
  if (!existsSync(ENTRY)) throw new Error('Run `npm run build` first: dist/stdio.mjs is missing');
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

describe.each(['legacy', 'modern'] as const)('stdio, %s client', (era) => {
  it('reads tickets', async () => {
    const { client } = await start({ era });
    const result = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'T-1002' } });
    expect(result.structuredContent).toMatchObject({ id: 'T-1002', status: 'pending' });
  });

  it('changes a ticket only after a yes', async () => {
    const { client, prompts } = await start({ era, answer: { action: 'accept', content: { confirm: true } } });
    const result = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1002', status: 'resolved' } });
    expect(prompts).toEqual(['Change ticket T-1002 ("Order A-5512 has not shipped") from pending to resolved?']);
    expect(result.structuredContent).toMatchObject({ id: 'T-1002', status: 'resolved' });
  });

  it('leaves the ticket alone after a no', async () => {
    const { client } = await start({ era, answer: { action: 'decline' } });
    const result = await client.callTool({ name: 'update_ticket_status', arguments: { ticket_id: 'T-1002', status: 'resolved' } });
    expect(text(result)).toMatch(/^No change made: the user declined\./);
    const after = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: 'T-1002' } });
    expect(after.structuredContent).toMatchObject({ status: 'pending' });
  });
});

describe('stdio settings', () => {
  it('gives a viewer no write tool, even with a write key in the environment', async () => {
    const { client } = await start({ era: 'modern', role: 'viewer', answer: { action: 'accept', content: { confirm: true } } });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('update_ticket_status');
  });

  it('exits with a clear message when misconfigured', () => {
    const run = spawnSync(process.execPath, [ENTRY], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 10_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/HELPDESK_TENANT/);
  });
});
