import { UpstreamBlockedError, UpstreamHttpError, UpstreamTimeoutError } from './errors';

/**
 * The only way tools reach the upstream system. Every request is checked
 * against the calling tool's allowlist before anything leaves the process:
 * the method, the path template, the host, and each path parameter.
 */

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const READ_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>(['GET', 'HEAD']);

export function isReadMethod(method: HttpMethod): boolean {
  return READ_METHODS.has(method);
}

/** One allowed outbound call: an HTTP method plus a path template such as `/v1/tickets/:id`. */
export interface UpstreamRule {
  readonly method: HttpMethod;
  readonly path: string;
}

export type QueryValue = string | number | boolean | undefined;

export interface UpstreamCall {
  /** Values for the `:name` segments of the path template. */
  params?: Record<string, string>;
  query?: Record<string, QueryValue>;
  /** JSON body. Only allowed on write methods. */
  body?: unknown;
}

/** What the audit log records about each outbound request. Never the credential or the body. */
export interface UpstreamEvent {
  method: HttpMethod;
  path: string;
  status?: number;
  blocked?: string;
  failure?: 'timeout' | 'network' | 'too_large' | 'bad_json';
  durationMs: number;
}

export type FetchFn = (request: Request) => Promise<Response>;

export interface UpstreamClientOptions {
  /** Base URL of the upstream API, such as `https://api.example.com` or `https://example.com/api`. */
  baseUrl: string;
  /** Calls this client may make. Anything else is blocked before it's sent. */
  rules: readonly UpstreamRule[];
  /** Bearer credential sent upstream. Use the narrowest key the upstream system offers. */
  credential: string;
  /** A read-only client refuses every method except GET and HEAD, whatever the rules say. */
  readOnly: boolean;
  fetch?: FetchFn;
  timeoutMs?: number;
  maxResponseBytes?: number;
  onEvent?: (event: UpstreamEvent) => void;
}

export interface UpstreamClient {
  get<T = unknown>(path: string, call?: Omit<UpstreamCall, 'body'>): Promise<T>;
  request<T = unknown>(method: HttpMethod, path: string, call?: UpstreamCall): Promise<T>;
}

/** A path template: literal segments and `:name` placeholders, nothing else. */
const TEMPLATE = /^(?:\/(?:[A-Za-z0-9._~-]+|:[A-Za-z][A-Za-z0-9_]*))+$/;
/** A filled-in path segment. No slashes, no percent signs, so no traversal or double encoding. */
const SEGMENT = /^[A-Za-z0-9._~-]{1,128}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export function assertValidRules(rules: readonly UpstreamRule[], readOnly: boolean): void {
  for (const rule of rules) {
    if (!TEMPLATE.test(rule.path) || rule.path.split('/').some((s) => s === '.' || s === '..')) {
      throw new Error(`Invalid upstream path template: ${rule.path}`);
    }
    if (readOnly && !isReadMethod(rule.method)) {
      throw new Error(`A read-only tool can't be allowed to send ${rule.method} ${rule.path}`);
    }
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function createUpstreamClient(options: UpstreamClientOptions): UpstreamClient {
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback(base.hostname))) {
    throw new Error('The upstream base URL must use https');
  }
  if (base.search || base.hash || base.username || base.password) {
    throw new Error('The upstream base URL must not carry a query, fragment, or credentials');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  assertValidRules(options.rules, options.readOnly);
  const doFetch: FetchFn = options.fetch ?? ((request) => fetch(request));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  async function request<T>(method: HttpMethod, template: string, call: UpstreamCall = {}): Promise<T> {
    const started = Date.now();
    const report = (event: Omit<UpstreamEvent, 'method' | 'path' | 'durationMs'>) =>
      options.onEvent?.({ method, path: template, durationMs: Date.now() - started, ...event });
    const block = (reason: string): never => {
      report({ blocked: reason });
      throw new UpstreamBlockedError(reason);
    };

    if (options.readOnly && !isReadMethod(method)) {
      block(`${method} is not allowed from a read-only tool`);
    }
    if (!options.rules.some((rule) => rule.method === method && rule.path === template)) {
      block(`${method} ${template} is not on this tool's allowlist`);
    }
    if (call.body !== undefined && isReadMethod(method)) {
      block(`${method} requests can't carry a body`);
    }

    const used = new Set<string>();
    const path = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (_match, name: string) => {
      const value = call.params?.[name];
      if (value === undefined || !SEGMENT.test(value) || value === '.' || value === '..') {
        return block(`invalid value for path parameter "${name}"`);
      }
      used.add(name);
      return value;
    });
    for (const name of Object.keys(call.params ?? {})) {
      if (!used.has(name)) block(`unknown path parameter "${name}"`);
    }

    const url = new URL(base.origin + basePath + path);
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (url.origin !== base.origin) block('the request left the upstream origin');

    const headers = new Headers({
      accept: 'application/json',
      authorization: `Bearer ${options.credential}`,
    });
    let body: string | undefined;
    if (call.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(call.body);
    }

    let response: Response;
    try {
      response = await doFetch(
        new Request(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }),
      );
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      report({ failure: timedOut ? 'timeout' : 'network' });
      throw timedOut ? new UpstreamTimeoutError() : new UpstreamHttpError(0, 'network error');
    }

    if (!response.ok) {
      await response.body?.cancel();
      report({ status: response.status });
      // Redirects are never followed: a 3xx could point at a host outside the allowlist.
      throw new UpstreamHttpError(response.status);
    }

    let text: string;
    try {
      text = await readLimited(response, maxBytes);
    } catch (error) {
      report({ status: response.status, failure: 'too_large' });
      throw error;
    }
    report({ status: response.status });
    if (method === 'HEAD' || text.length === 0) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      report({ status: response.status, failure: 'bad_json' });
      throw new UpstreamHttpError(response.status, 'response was not JSON');
    }
  }

  return {
    request,
    get: (path, call) => request('GET', path, call),
  };
}

/** Reads a body as text, failing once it passes `maxBytes`. */
export async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new UpstreamHttpError(response.status, `response larger than ${maxBytes} bytes`);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new UpstreamHttpError(response.status, `response larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
