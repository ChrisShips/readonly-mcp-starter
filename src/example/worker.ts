import {
  ConfigError,
  KvOAuthStore,
  durableObjectOAuthStore,
  jsonLineSink,
  serveOAuthStoreRequest,
  type DurableObjectNamespaceLike,
  type HttpEntry,
  type KvStorage,
} from '../core';
import { createApp, type AppEnv } from './app';
import { FAKE_HELPDESK_ORIGIN, createFakeHelpdesk } from './fake-helpdesk/api';

/**
 * Cloudflare Workers entry. The demo talks to the in-process fake helpdesk;
 * a real deployment drops `upstreamFetch` so requests go to the real API.
 *
 * Audit lines go to console.log, which Workers Logs and `wrangler tail` collect.
 */

interface WorkerEnv extends AppEnv {
  /** Durable Object namespace that holds sign-in state. Bound in wrangler.jsonc. */
  OAUTH_STORE?: DurableObjectNamespaceLike;
}

/** The fake helpdesk's sign-in page, served on this Worker so a browser can reach it. Demo only. */
const DEMO_SIGN_IN_PATH = '/demo-helpdesk/oauth/authorize';

const helpdesk = createFakeHelpdesk();
const audit = jsonLineSink((line) => console.log(line));
let current: { env: WorkerEnv; app: HttpEntry } | undefined;

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === DEMO_SIGN_IN_PATH) {
        return await helpdesk.fetch(new Request(`${FAKE_HELPDESK_ORIGIN}/oauth/authorize${url.search}`));
      }
      if (current?.env !== env) {
        current = {
          env,
          app: createApp(env, {
            upstreamFetch: helpdesk.fetch,
            audit,
            ...(env.OAUTH_STORE ? { oauthStore: durableObjectOAuthStore(env.OAUTH_STORE) } : {}),
            ...(env.PUBLIC_URL ? { upstreamAuthorizeUrl: new URL(DEMO_SIGN_IN_PATH, env.PUBLIC_URL).href } : {}),
          }),
        };
      }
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

interface DurableObjectStateLike {
  storage: KvStorage & {
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number): Promise<void>;
  };
}

const SWEEP_EVERY_MS = 60 * 60 * 1000;

/**
 * One Durable Object holds all sign-in state, so single-use codes and refresh
 * token rotation hold across every Worker instance. Expired entries are swept
 * hourly while there's anything left to sweep.
 */
export class OAuthStoreObject {
  private readonly store: KvOAuthStore;

  constructor(private readonly state: DurableObjectStateLike) {
    this.store = new KvOAuthStore(state.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const response = await serveOAuthStoreRequest(this.store, request);
    if ((await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
    return response;
  }

  async alarm(): Promise<void> {
    if ((await this.store.sweep()) > 0) await this.state.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }
}
