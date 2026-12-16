import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryOAuthStore, type HttpEntry } from '../src/core';
import { createApp } from '../src/example/app';
import { createFakeHelpdesk } from '../src/example/fake-helpdesk/api';
import { KEYS, testEnv } from './helpers';

const run = promisify(execFile);
const SCRIPT = 'scripts/listing.mjs';

type RunResult = { code: number; stdout: string };

async function listing(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, timeout: 15_000 });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? '' };
  }
}

/** Reads a ZIP the way any unzip tool would: local headers, then deflated data. */
function unzip(zip: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  let at = 0;
  while (zip.readUInt32LE(at) === 0x04034b50) {
    const size = zip.readUInt32LE(at + 18);
    const nameLength = zip.readUInt16LE(at + 26);
    const extraLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 30, at + 30 + nameLength);
    const start = at + 30 + nameLength + extraLength;
    files[name] = inflateRawSync(zip.subarray(start, start + size)).toString('utf8');
    at = start + size;
  }
  return files;
}

describe('listing build', () => {
  it('packs the manifest, the MCP config and the icon, with 5 positive and 3 negative cases', async () => {
    const result = await listing([]);
    expect(result.code, result.stdout).toBe(0);
    const files = unzip(readFileSync('dist/listing/helpdesk-demo.zip'));
    expect(Object.keys(files).sort()).toEqual(['assets/logo.svg', 'mcp.json', 'plugin.json']);

    const plugin = JSON.parse(files['plugin.json']!);
    const openai = plugin.extensions['com.openai'];
    expect(openai.review.test_cases.positive).toHaveLength(5);
    expect(openai.review.test_cases.negative).toHaveLength(3);
    expect(openai.review.test_cases.positive[0]).toEqual({
      description: 'Find open urgent tickets',
      prompt: 'Which urgent tickets are open right now?',
      tools_triggered: 'list_tickets',
      expected_behavior: expect.stringContaining('T-1006'),
    });
    expect(JSON.stringify(plugin)).not.toMatch(/test_credentials|reviewer_instructions/);

    const server = JSON.parse(files['mcp.json']!).mcpServers['helpdesk-demo'];
    expect(server).toEqual({
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      extensions: {
        'com.openai': {
          auth: {
            type: 'oauth',
            authorizationUrl: 'https://mcp.example.com/oauth/authorize',
            tokenUrl: 'https://mcp.example.com/oauth/token',
            client: { mode: 'cimd' },
          },
        },
      },
    });
  });

  it('takes the server URL from the command line', async () => {
    const result = await listing(['--url', 'https://helpdesk-mcp.acme.dev/mcp']);
    expect(result.code, result.stdout).toBe(0);
    const files = unzip(readFileSync('dist/listing/helpdesk-demo.zip'));
    expect(files['mcp.json']).toContain('https://helpdesk-mcp.acme.dev/oauth/token');
  });

  it('stops on placeholders with --strict', async () => {
    const result = await listing(['--strict']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('placeholder');
  });
});

describe('listing check', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const helpdesk = createFakeHelpdesk();
    let app: HttpEntry | undefined;
    server = createServer((req, res) => {
      void (async () => {
        const response = await app!.fetch(await toRequest(req));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      })();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    app = createApp(
      testEnv({
        ALLOWED_HOSTS: '127.0.0.1',
        PUBLIC_URL: base,
        OAUTH_TOKEN_KEY: 'test-oauth-token-key-0123456789abcdef',
        UPSTREAM_OAUTH_CLIENT_ID: 'demo-mcp-server',
        UPSTREAM_OAUTH_CLIENT_SECRET: 'demo-mcp-server-secret',
        OPENAI_APPS_CHALLENGE: 'oa-test-token-123',
      }),
      { upstreamFetch: helpdesk.fetch, audit: () => {}, oauthStore: createMemoryOAuthStore() },
    );
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
  });

  it('passes everything but HTTPS on a local server, and explains each hint', async () => {
    const result = await listing(['--check', `${base}/mcp`], { MCP_KEY: KEYS.alphaEditor });
    const failed = result.stdout.split('\n').filter((line) => line.startsWith('FAIL'));
    expect(failed).toEqual([expect.stringContaining('Public HTTPS on port 443')]);
    expect(result.code).toBe(1);
    for (const line of [
      'PASS  No token: 401 with WWW-Authenticate',
      'PASS  Authorization server: client ID metadata documents (CIMD)',
      'PASS  Token endpoint: takes a form body',
      'PASS  OpenAI domain token: plain text',
      'PASS  count_tickets: starts with a verb',
      'PASS  get_current_account: read-only tool marked true / false / false',
      'PASS  update_ticket_status: readOnlyHint, destructiveHint and openWorldHint all set',
    ]) {
      expect(result.stdout).toContain(line);
    }
    const tools = readFileSync('dist/listing/tools.md', 'utf8');
    expect(tools).toContain('| update_ticket_status | Change a ticket status | readOnlyHint | false |');
  });
});

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers,
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  });
}
