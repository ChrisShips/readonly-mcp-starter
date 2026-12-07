import { describe, expect, it } from 'vitest';
import { ConfigError, bearerToken, parseApiKeys, verifyApiKey } from '../../src/core';
import { sha256 } from '../helpers';

const entry = (id: string, key: string, tenant = 'alpha', role = 'viewer') => ({ id, sha256: sha256(key), tenant, role });

describe('API keys', () => {
  it('maps a key to exactly one tenant and role', async () => {
    const keys = parseApiKeys(JSON.stringify([entry('a', 'key-for-alpha'), entry('b', 'key-for-beta', 'beta', 'editor')]));
    await expect(verifyApiKey('key-for-beta', keys)).resolves.toEqual({ tenantId: 'beta', role: 'editor', keyId: 'b' });
    await expect(verifyApiKey('key-for-gamma', keys)).resolves.toBeUndefined();
  });

  it.each([
    ['missing', undefined],
    ['not JSON', '[{'],
    ['not a hash', JSON.stringify([{ id: 'a', sha256: 'abc', tenant: 't', role: 'viewer' }])],
    ['a bad role', JSON.stringify([{ ...entry('a', 'k1'), role: 'Admin!' }])],
    ['a duplicate id', JSON.stringify([entry('a', 'k1'), entry('a', 'k2')])],
    ['a duplicate key', JSON.stringify([entry('a', 'k1'), entry('b', 'k1')])],
  ])('rejects a config that is %s', (_label, raw) => {
    expect(() => parseApiKeys(raw)).toThrow(ConfigError);
  });

  it('reads only well-formed bearer tokens', () => {
    const request = (authorization?: string) =>
      new Request('https://mcp.test/mcp', authorization ? { headers: { authorization } } : {});
    expect(bearerToken(request('Bearer mcp_abcdefgh'))).toBe('mcp_abcdefgh');
    expect(bearerToken(request('Basic dXNlcjpwYXNz'))).toBeUndefined();
    expect(bearerToken(request('Bearer short'))).toBeUndefined();
    expect(bearerToken(request('Bearer has spaces in it'))).toBeUndefined();
    expect(bearerToken(request())).toBeUndefined();
  });
});
