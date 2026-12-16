/**
 * Where the OAuth layer keeps what must be used once or kept in step:
 * consent flows waiting for the upstream login, authorization codes, and
 * grants (one per connected client and person, holding the refresh state).
 *
 * Access tokens aren't stored: they're sealed and checked without a lookup,
 * so MCP requests never touch the store.
 */
export interface OAuthStore {
  /** Creates or overwrites a value. */
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<string | undefined>;
  /** Returns the value and deletes it in one step, so only one caller can ever get it. */
  take(key: string): Promise<string | undefined>;
  /** Replaces the value only if it still equals `expected`. False if someone changed it first. */
  swap(key: string, expected: string, next: string, ttlSeconds: number): Promise<boolean>;
  delete(key: string): Promise<void>;
}

/**
 * The part of a key-value storage API that KvOAuthStore needs. A Cloudflare
 * Durable Object's `ctx.storage` has this shape; so does createMemoryStorage().
 */
export interface KvStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(): Promise<Map<string, T>>;
}

interface Entry {
  v: string;
  /** Expiry, in milliseconds since the epoch. */
  exp: number;
}

/**
 * OAuthStore over a key-value storage. Operations run one at a time, so a
 * take or swap can't interleave with another operation on the same store.
 * That makes it safe in one process; across processes, put it behind one
 * owner, such as a single Durable Object (see durableObjectOAuthStore).
 */
export class KvOAuthStore implements OAuthStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: KvStorage,
    private readonly now: () => number = () => Date.now(),
  ) {}

  put(key: string, value: string, ttlSeconds: number): Promise<void> {
    return this.serial(() => this.storage.put<Entry>(key, { v: value, exp: this.now() + ttlSeconds * 1000 }));
  }

  get(key: string): Promise<string | undefined> {
    return this.serial(async () => (await this.read(key))?.v);
  }

  take(key: string): Promise<string | undefined> {
    return this.serial(async () => {
      const entry = await this.read(key);
      if (!entry) return undefined;
      await this.storage.delete(key);
      return entry.v;
    });
  }

  swap(key: string, expected: string, next: string, ttlSeconds: number): Promise<boolean> {
    return this.serial(async () => {
      const entry = await this.read(key);
      if (!entry || entry.v !== expected) return false;
      await this.storage.put<Entry>(key, { v: next, exp: this.now() + ttlSeconds * 1000 });
      return true;
    });
  }

  delete(key: string): Promise<void> {
    return this.serial(async () => {
      await this.storage.delete(key);
    });
  }

  /** Deletes expired entries. Returns how many entries are left. */
  sweep(): Promise<number> {
    return this.serial(async () => {
      const now = this.now();
      let left = 0;
      for (const [key, entry] of await this.storage.list<Entry>()) {
        if (entry.exp <= now) await this.storage.delete(key);
        else left++;
      }
      return left;
    });
  }

  private async read(key: string): Promise<Entry | undefined> {
    const entry = await this.storage.get<Entry>(key);
    if (!entry) return undefined;
    if (entry.exp <= this.now()) {
      await this.storage.delete(key);
      return undefined;
    }
    return entry;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** In-memory KvStorage for tests and local runs. Everything is lost when the process ends. */
export function createMemoryStorage(): KvStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.has(key) ? (structuredClone(map.get(key)) as T) : undefined;
    },
    async put<T>(key: string, value: T) {
      map.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return map.delete(key);
    },
    async list<T>() {
      return new Map([...map].map(([key, value]) => [key, structuredClone(value) as T]));
    },
  };
}

export function createMemoryOAuthStore(now?: () => number): KvOAuthStore {
  return new KvOAuthStore(createMemoryStorage(), now);
}

/** The part of a Durable Object namespace binding the store client needs. */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

type StoreCall =
  | { op: 'put'; key: string; value: string; ttl: number }
  | { op: 'get' | 'take' | 'delete'; key: string }
  | { op: 'swap'; key: string; expected: string; value: string; ttl: number };

/**
 * OAuthStore backed by one Durable Object. Every call goes to the same object,
 * which runs them one at a time, so take and swap hold across all Worker
 * instances. The object side is serveOAuthStoreRequest.
 */
export function durableObjectOAuthStore(namespace: DurableObjectNamespaceLike, name = 'oauth'): OAuthStore {
  async function call(body: StoreCall): Promise<{ value?: string; ok?: boolean }> {
    const stub = namespace.get(namespace.idFromName(name));
    const response = await stub.fetch(
      new Request('https://oauth-store.internal/', { method: 'POST', body: JSON.stringify(body) }),
    );
    if (!response.ok) throw new Error(`OAuth store call failed: HTTP ${response.status}`);
    return (await response.json()) as { value?: string; ok?: boolean };
  }
  return {
    put: async (key, value, ttl) => {
      await call({ op: 'put', key, value, ttl });
    },
    get: async (key) => (await call({ op: 'get', key })).value,
    take: async (key) => (await call({ op: 'take', key })).value,
    swap: async (key, expected, value, ttl) => (await call({ op: 'swap', key, expected, value, ttl })).ok === true,
    delete: async (key) => {
      await call({ op: 'delete', key });
    },
  };
}

/** Answers one durableObjectOAuthStore call. Use it as the Durable Object's fetch handler. */
export async function serveOAuthStoreRequest(store: OAuthStore, request: Request): Promise<Response> {
  let body: Partial<StoreCall> & Record<string, unknown>;
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return new Response('bad request', { status: 400 });
  }
  const key = typeof body.key === 'string' && body.key.length <= 512 ? body.key : undefined;
  const ttl = typeof body.ttl === 'number' && body.ttl > 0 ? body.ttl : undefined;
  if (!key) return new Response('bad request', { status: 400 });
  switch (body.op) {
    case 'put':
      if (typeof body.value !== 'string' || !ttl) break;
      await store.put(key, body.value, ttl);
      return Response.json({ ok: true });
    case 'get':
      return Response.json({ value: await store.get(key) });
    case 'take':
      return Response.json({ value: await store.take(key) });
    case 'delete':
      await store.delete(key);
      return Response.json({ ok: true });
    case 'swap':
      if (typeof body.expected !== 'string' || typeof body.value !== 'string' || !ttl) break;
      return Response.json({ ok: await store.swap(key, body.expected, body.value, ttl) });
  }
  return new Response('bad request', { status: 400 });
}
