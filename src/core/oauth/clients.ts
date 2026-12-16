import * as z from 'zod';
import { ConfigError } from '../errors';
import { readLimited, type FetchFn } from '../upstream';
import { sha256Base64Url, type Keyring } from './crypto';

/**
 * Who may ask for tokens, and where codes may be sent.
 *
 * Three kinds of client are accepted:
 * - Registered: set up ahead of time in config. Their redirect URIs are trusted as listed.
 * - Metadata document: the client id is an https URL that serves the client's
 *   metadata (CIMD). Claude and ChatGPT use this. The consent page names the host.
 * - Dynamic: registered through /oauth/register (RFC 7591). Nothing is stored:
 *   the client id is the sealed registration itself.
 *
 * Metadata-document and dynamic clients may only use redirect URIs the policy
 * allows: Claude's and ChatGPT's callbacks, loopback addresses, and any exact
 * URIs added in config.
 */

export type ClientKind = 'registered' | 'metadata_document' | 'dynamic';

export interface OAuthClient {
  readonly clientId: string;
  readonly kind: ClientKind;
  /** Name for the consent page. Only the host of a metadata document is verified. */
  readonly name: string;
  readonly redirectUris: readonly string[];
  /** Hex SHA-256 of the client secret, for registered confidential clients. */
  readonly secretSha256?: string;
  /** Short, non-secret id for logs. */
  readonly label: string;
}

/** Callbacks of the hosted Claude and ChatGPT apps. */
export const DEFAULT_REDIRECT_URIS: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
];

/** ChatGPT's older per-connector callback, used when the server doesn't send `iss`. */
const CHATGPT_CONNECTOR_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

const MAX_REDIRECT_URI_LENGTH = 512;

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Parses a redirect URI: https, or http on a loopback address, with no fragment or credentials. */
export function parseRedirectUri(raw: string): URL | undefined {
  if (raw.length > MAX_REDIRECT_URI_LENGTH || raw.includes('#')) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url;
  return undefined;
}

/** Whether a redirect URI is on the built-in allowlist. */
export function isDefaultRedirectUri(raw: string): boolean {
  if (DEFAULT_REDIRECT_URIS.includes(raw) || CHATGPT_CONNECTOR_CALLBACK.test(raw)) return true;
  const url = parseRedirectUri(raw);
  return url !== undefined && isLoopbackHost(url.hostname);
}

/**
 * Whether `requested` matches one of the registered URIs: exactly, or for a
 * loopback address, with any port (RFC 8252 section 7.3). Claude Code relies
 * on that: it registers `http://localhost/callback` and listens on a random port.
 */
export function matchesRegisteredRedirect(requested: string, registered: readonly string[]): boolean {
  if (registered.includes(requested)) return true;
  const url = parseRedirectUri(requested);
  if (!url || !isLoopbackHost(url.hostname)) return false;
  return registered.some((candidate) => {
    const listed = parseRedirectUri(candidate);
    return (
      listed !== undefined &&
      listed.protocol === url.protocol &&
      listed.hostname === url.hostname &&
      listed.pathname === url.pathname &&
      listed.search === url.search
    );
  });
}

const RegisteredClientSchema = z.object({
  client_id: z
    .string()
    .regex(/^[A-Za-z0-9._~-]{1,128}$/)
    .refine((id) => !id.startsWith('dcr.'), 'client ids starting with "dcr." are reserved'),
  client_name: z.string().min(1).max(100),
  redirect_uris: z.array(z.string()).min(1).max(10),
  /** Hex SHA-256 of the secret. Leave out for a public client, which must use PKCE alone. */
  client_secret_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

export type RegisteredClient = z.infer<typeof RegisteredClientSchema>;

/** Parses a JSON array of registered clients, such as the `OAUTH_CLIENTS` secret. */
export function parseRegisteredClients(raw: string | undefined): RegisteredClient[] {
  if (!raw) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError('OAUTH_CLIENTS is not valid JSON');
  }
  const parsed = z.array(RegisteredClientSchema).safeParse(json);
  if (!parsed.success) throw new ConfigError('OAUTH_CLIENTS has an invalid entry');
  const ids = new Set(parsed.data.map((client) => client.client_id));
  if (ids.size !== parsed.data.length) throw new ConfigError('OAUTH_CLIENTS has a duplicate client_id');
  for (const client of parsed.data) {
    if (!client.redirect_uris.every((uri) => parseRedirectUri(uri))) {
      throw new ConfigError(`OAUTH_CLIENTS entry ${client.client_id} has an invalid redirect URI`);
    }
  }
  return parsed.data;
}

/** Parses a comma-separated list of exact redirect URIs, such as `OAUTH_REDIRECT_URIS`. */
export function parseRedirectUriList(raw: string | undefined): string[] {
  const uris = (raw ?? '')
    .split(',')
    .map((uri) => uri.trim())
    .filter(Boolean);
  for (const uri of uris) {
    if (!parseRedirectUri(uri)) throw new ConfigError(`Invalid redirect URI in OAUTH_REDIRECT_URIS: ${uri}`);
  }
  return uris;
}

export interface ClientRegistryOptions {
  keyring: Keyring;
  registered?: readonly RegisteredClient[];
  /** Exact redirect URIs allowed on top of the defaults, for metadata-document and dynamic clients. */
  extraRedirectUris?: readonly string[];
  /** Accept https URLs as client ids. Default true. */
  metadataDocuments?: boolean;
  /** Accept dynamic registration. Default true. */
  dynamicRegistration?: boolean;
  /** Fetch for metadata documents. Default: the platform fetch. */
  fetch?: FetchFn;
  now: () => number;
}

export type RegisterResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; description: string };

export interface ClientRegistry {
  /** The client for this id, or undefined if it's unknown or its metadata can't be used. */
  resolve(clientId: string): Promise<OAuthClient | undefined>;
  /** Whether this client may send codes to `redirectUri`. */
  allowsRedirect(client: OAuthClient, redirectUri: string): boolean;
  register(body: unknown): Promise<RegisterResult>;
  /** Hex SHA-256 of a registered client's secret, if it has one. Such a client must authenticate. */
  secretSha256(clientId: string): string | undefined;
  readonly hasConfidentialClients: boolean;
  readonly metadataDocuments: boolean;
  readonly dynamicRegistration: boolean;
}

const METADATA_TIMEOUT_MS = 5_000;
const METADATA_MAX_BYTES = 32 * 1024;
const METADATA_CACHE_LIMIT = 100;
const METADATA_DEFAULT_TTL_MS = 60 * 60 * 1000;
const DCR_MAX_REGISTRATION_LENGTH = 1500;

interface SealedRegistration {
  /** Name. */
  n: string;
  /** Redirect URIs. */
  r: string[];
  /** Issued at, in seconds. */
  t: number;
}

export function createClientRegistry(options: ClientRegistryOptions): ClientRegistry {
  const registered = new Map((options.registered ?? []).map((client) => [client.client_id, client]));
  const extraRedirectUris = options.extraRedirectUris ?? [];
  const metadataDocuments = options.metadataDocuments ?? true;
  const dynamicRegistration = options.dynamicRegistration ?? true;
  const doFetch: FetchFn = options.fetch ?? ((request) => fetch(request));
  const cache = new Map<string, { client: OAuthClient; until: number }>();

  function allowedByPolicy(uri: string): boolean {
    return isDefaultRedirectUri(uri) || extraRedirectUris.includes(uri);
  }

  async function fromMetadataDocument(clientId: string): Promise<OAuthClient | undefined> {
    const cached = cache.get(clientId);
    if (cached && cached.until > options.now()) return cached.client;
    cache.delete(clientId);

    let response: Response;
    try {
      response = await doFetch(
        new Request(clientId, {
          headers: { accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        }),
      );
    } catch {
      return undefined;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return undefined;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(await readLimited(response, METADATA_MAX_BYTES));
    } catch {
      return undefined;
    }
    const client = clientFromMetadataDocument(clientId, doc);
    if (!client) return undefined;

    const ttl = cacheTtlMs(response.headers.get('cache-control'));
    if (ttl > 0) {
      if (cache.size >= METADATA_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(clientId, { client, until: options.now() + ttl });
    }
    return client;
  }

  async function fromRegistration(clientId: string): Promise<OAuthClient | undefined> {
    const registration = await options.keyring.open<SealedRegistration>('client', clientId.slice(4));
    if (!registration || typeof registration.n !== 'string' || !Array.isArray(registration.r)) return undefined;
    return {
      clientId,
      kind: 'dynamic',
      name: registration.n,
      redirectUris: registration.r,
      label: `dcr:${(await sha256Base64Url(clientId)).slice(0, 12)}`,
    };
  }

  return {
    hasConfidentialClients: [...registered.values()].some((client) => client.client_secret_sha256),
    metadataDocuments,
    dynamicRegistration,

    async resolve(clientId) {
      const known = registered.get(clientId);
      if (known) {
        return {
          clientId,
          kind: 'registered',
          name: known.client_name,
          redirectUris: known.redirect_uris,
          ...(known.client_secret_sha256 ? { secretSha256: known.client_secret_sha256 } : {}),
          label: clientId,
        };
      }
      if (dynamicRegistration && clientId.startsWith('dcr.')) return fromRegistration(clientId);
      if (metadataDocuments && isMetadataDocumentUrl(clientId)) return fromMetadataDocument(clientId);
      return undefined;
    },

    secretSha256(clientId) {
      return registered.get(clientId)?.client_secret_sha256;
    },

    allowsRedirect(client, redirectUri) {
      if (!matchesRegisteredRedirect(redirectUri, client.redirectUris)) return false;
      return client.kind === 'registered' || allowedByPolicy(redirectUri);
    },

    async register(body) {
      if (!dynamicRegistration) {
        return { ok: false, error: 'invalid_client_metadata', description: 'Dynamic registration is turned off.' };
      }
      const metadata = isRecord(body) ? body : {};
      const redirectUris = metadata.redirect_uris;
      if (
        !Array.isArray(redirectUris) ||
        redirectUris.length === 0 ||
        redirectUris.length > 5 ||
        !redirectUris.every((uri): uri is string => typeof uri === 'string' && parseRedirectUri(uri) !== undefined)
      ) {
        return { ok: false, error: 'invalid_redirect_uri', description: 'Send 1 to 5 https or loopback redirect URIs.' };
      }
      const blocked = redirectUris.find((uri) => !allowedByPolicy(uri));
      if (blocked) {
        return { ok: false, error: 'invalid_redirect_uri', description: `This server doesn't allow ${blocked}.` };
      }
      if (!listIncludes(metadata.grant_types, 'authorization_code') || !listIncludes(metadata.response_types, 'code')) {
        return { ok: false, error: 'invalid_client_metadata', description: 'Only the authorization code flow is supported.' };
      }
      const name = cleanName(metadata.client_name) ?? new URL(redirectUris[0]!).host;
      const issuedAt = Math.floor(options.now() / 1000);
      const registration: SealedRegistration = { n: name, r: redirectUris, t: issuedAt };
      if (JSON.stringify(registration).length > DCR_MAX_REGISTRATION_LENGTH) {
        return { ok: false, error: 'invalid_client_metadata', description: 'The registration is too long.' };
      }
      return {
        ok: true,
        body: {
          client_id: `dcr.${await options.keyring.seal('client', registration)}`,
          client_id_issued_at: issuedAt,
          client_name: name,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          // Always a public client: PKCE protects the code, and there's no secret to leak.
          token_endpoint_auth_method: 'none',
        },
      };
    },
  };
}

/**
 * Whether a client id can be a metadata document URL: https on the default
 * port, a real host name, a path, and nothing that would change on parsing.
 * IP literals and single-label hosts are refused, so the fetch can't be aimed
 * at a private address by number.
 */
export function isMetadataDocumentUrl(clientId: string): boolean {
  if (clientId.length > 512) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  return (
    url.href === clientId &&
    url.protocol === 'https:' &&
    url.port === '' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname !== '/' &&
    url.hostname.includes('.') &&
    !/^[\d.]+$/.test(url.hostname) &&
    !url.hostname.startsWith('[') &&
    !isLoopbackHost(url.hostname)
  );
}

/** Builds a client from a fetched metadata document, or undefined if the document can't be used. */
export function clientFromMetadataDocument(clientId: string, doc: unknown): OAuthClient | undefined {
  if (!isRecord(doc) || doc.client_id !== clientId) return undefined;
  const name = cleanName(doc.client_name);
  const redirectUris = doc.redirect_uris;
  if (
    !name ||
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > 20 ||
    !redirectUris.every((uri): uri is string => typeof uri === 'string' && parseRedirectUri(uri) !== undefined)
  ) {
    return undefined;
  }
  // This server only takes public clients from documents. ChatGPT lists
  // ["none", "private_key_jwt"] and picks from what both sides support.
  const methods = doc.token_endpoint_auth_methods_supported;
  const single = doc.token_endpoint_auth_method;
  const canUseNone = Array.isArray(methods) ? methods.includes('none') : single === undefined || single === 'none';
  if (!canUseNone) return undefined;
  if (!listIncludes(doc.grant_types, 'authorization_code') || !listIncludes(doc.response_types, 'code')) return undefined;
  return { clientId, kind: 'metadata_document', name, redirectUris, label: clientId };
}

function cacheTtlMs(cacheControl: string | null): number {
  if (!cacheControl) return METADATA_DEFAULT_TTL_MS;
  if (/\bno-store\b|\bno-cache\b/i.test(cacheControl)) return 0;
  const maxAge = /\bmax-age=(\d+)/i.exec(cacheControl);
  if (!maxAge) return METADATA_DEFAULT_TTL_MS;
  return Math.min(Math.max(Number(maxAge[1]), 60), 24 * 60 * 60) * 1000;
}

/** True when the field is absent, or is a list containing `value`. */
function listIncludes(field: unknown, value: string): boolean {
  return field === undefined || (Array.isArray(field) && field.includes(value));
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Control characters and line breaks are dropped; HTML is escaped when shown.
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name.length > 0 && name.length <= 100 ? name : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
