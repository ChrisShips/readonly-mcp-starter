import { ConfigError, jsonLineSink, type HttpEntry } from '../core';
import { createApp, type AppEnv } from './app';
import { createFakeHelpdesk } from './fake-helpdesk/api';

/**
 * Cloudflare Workers entry. The demo talks to the in-process fake helpdesk;
 * a real deployment drops `upstreamFetch` so requests go to the real API.
 *
 * Audit lines go to console.log, which Workers Logs and `wrangler tail` collect.
 */

const helpdesk = createFakeHelpdesk();
const audit = jsonLineSink((line) => console.log(line));
let current: { env: AppEnv; app: HttpEntry } | undefined;

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    try {
      if (current?.env !== env) current = { env, app: createApp(env, { upstreamFetch: helpdesk.fetch, audit }) };
      return await current.app.fetch(request);
    } catch (error) {
      audit({
        event: 'server_error',
        detail: error instanceof ConfigError ? error.message : error instanceof Error ? error.name : 'unknown',
      });
      return new Response(JSON.stringify({ error: 'server_error', message: 'The server is misconfigured or failed.' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  },
};
