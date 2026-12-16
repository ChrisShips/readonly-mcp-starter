import * as z from 'zod';
import { ConfigError } from './errors';
import type { Principal } from './principal';

/**
 * API keys for the HTTP endpoint. The server stores only SHA-256 hashes, so a
 * leaked config doesn't leak working keys. Each key maps to exactly one tenant
 * and one role.
 */

const Id = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

export const ApiKeyEntrySchema = z.object({
  /** Stable name for the key, used in logs. Not secret. */
  id: Id,
  /** Hex SHA-256 of the key. `npm run new-key` prints it. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  tenant: Id,
  role: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
});

export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>;

/** Parses the `MCP_API_KEYS` secret: a JSON array of key entries. */
export function parseApiKeys(raw: string | undefined): ApiKeyEntry[] {
  if (!raw) throw new ConfigError('MCP_API_KEYS is not set');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError('MCP_API_KEYS is not valid JSON');
  }
  const parsed = z.array(ApiKeyEntrySchema).safeParse(json);
  if (!parsed.success) throw new ConfigError('MCP_API_KEYS has an invalid entry');
  const ids = new Set(parsed.data.map((entry) => entry.id));
  const hashes = new Set(parsed.data.map((entry) => entry.sha256));
  if (ids.size !== parsed.data.length || hashes.size !== parsed.data.length) {
    throw new ConfigError('MCP_API_KEYS has a duplicate id or key');
  }
  return parsed.data;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Reads `Authorization: Bearer <token>`. Returns undefined for anything else.
 * OAuth access tokens carry the sealed upstream token, so they can run to a few kilobytes.
 */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  const match = header?.match(/^Bearer[ ]+([A-Za-z0-9._~+/=-]{8,8192})$/);
  return match?.[1];
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Finds the principal for a presented key. Compares against every entry so timing doesn't reveal which one matched. */
export async function verifyApiKey(token: string, entries: readonly ApiKeyEntry[]): Promise<Principal | undefined> {
  const hash = await sha256Hex(token);
  let match: ApiKeyEntry | undefined;
  for (const entry of entries) {
    if (constantTimeEqual(hash, entry.sha256)) match = entry;
  }
  return match && { tenantId: match.tenant, role: match.role, keyId: match.id };
}
