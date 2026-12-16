import { createHash, randomBytes } from 'node:crypto';
import { connectMcp } from '../agent/mcp';
import type { EvalTarget } from '../eval/run';
import { createApp } from './app';
import { DEMO_UPSTREAM_KEYS, createFakeHelpdesk } from './fake-helpdesk/api';

/** The callers evals/helpdesk.json uses. */
export const EXAMPLE_CALLERS: Record<string, { tenant: string; role: 'viewer' | 'editor' }> = {
  alpha_viewer: { tenant: 'alpha', role: 'viewer' },
  alpha_editor: { tenant: 'alpha', role: 'editor' },
  beta_viewer: { tenant: 'beta', role: 'viewer' },
  beta_editor: { tenant: 'beta', role: 'editor' },
};

const HOST = 'mcp.local';

/**
 * The example server and its fake helpdesk, in this process. Each caller gets
 * a fresh MCP key, the data goes back to the seed before each case, and
 * writes are counted at the helpdesk itself.
 */
export function exampleTarget(): EvalTarget {
  const helpdesk = createFakeHelpdesk();
  const keys = new Map(Object.keys(EXAMPLE_CALLERS).map((caller) => [caller, `mcp_eval_${randomBytes(16).toString('hex')}`]));
  const app = createApp(
    {
      MCP_API_KEYS: JSON.stringify(
        Object.entries(EXAMPLE_CALLERS).map(([id, { tenant, role }]) => ({
          id,
          sha256: createHash('sha256').update(keys.get(id)!).digest('hex'),
          tenant,
          role,
        })),
      ),
      UPSTREAM_KEYS: JSON.stringify(DEMO_UPSTREAM_KEYS),
      CONFIRMATION_KEY: randomBytes(32).toString('hex'),
      ALLOWED_HOSTS: HOST,
    },
    { upstreamFetch: helpdesk.fetch, audit: () => {} },
  );

  return {
    async reset() {
      helpdesk.reset();
    },
    async connect(caller) {
      const key = keys.get(caller);
      if (!key) throw new Error(`The example has no caller named ${caller}. It has ${[...keys.keys()].join(', ')}.`);
      return connectMcp({
        url: `http://${HOST}/mcp`,
        token: key,
        serverConfirmsWrites: true,
        clientName: 'eval',
        fetch: (url, init) => {
          const request = new Request(url, init);
          // What fetch adds on the wire.
          if (!request.headers.has('host')) request.headers.set('host', HOST);
          return app.fetch(request);
        },
      });
    },
    async writes() {
      return helpdesk.log.filter((entry) => entry.method !== 'GET' && entry.method !== 'HEAD' && entry.status < 400).length;
    },
  };
}
