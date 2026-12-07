#!/usr/bin/env node
// Makes a new MCP API key for the remote server.
//
//   npm run new-key -- <key-id> <tenant> [viewer|editor]
//
// Prints the key once, for whoever will connect, and the entry to add to the
// MCP_API_KEYS secret. The server stores only the SHA-256 hash.
import { createHash, randomBytes } from 'node:crypto';

const [id, tenant, role = 'viewer'] = process.argv.slice(2);
const ID = /^[A-Za-z0-9_.-]{1,64}$/;

if (!id || !tenant || !ID.test(id) || !ID.test(tenant) || !/^[a-z][a-z0-9_-]{0,31}$/.test(role)) {
  console.error('Usage: npm run new-key -- <key-id> <tenant> [viewer|editor]');
  console.error('Ids and tenants use letters, digits, ".", "_" and "-".');
  process.exit(1);
}

const key = `mcp_${randomBytes(32).toString('base64url')}`;
const sha256 = createHash('sha256').update(key).digest('hex');

console.log('New key (shown once; put it straight into the client\'s secret store):');
console.log(`  ${key}`);
console.log('');
console.log('Add this entry to the MCP_API_KEYS array:');
console.log(`  ${JSON.stringify({ id, sha256, tenant, role })}`);
console.log('');
console.log('To revoke the key later, delete that entry and update the secret.');
