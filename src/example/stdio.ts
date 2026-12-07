import { jsonLineSink, type Principal } from '../core';
import { runStdio } from '../core/stdio';
import { createFakeHelpdesk } from './fake-helpdesk/api';
import { EDITOR_ROLE, buildHelpdeskServer } from './server';

/**
 * Local entry for Claude Desktop and other stdio clients. The person who
 * starts the process is the caller, so there's no MCP API key: the
 * environment says which tenant and role to act as, and which upstream keys
 * to use.
 *
 *   HELPDESK_TENANT     tenant id, such as alpha
 *   MCP_ROLE            viewer (default) or editor
 *   HELPDESK_READ_KEY   upstream key that can only read
 *   HELPDESK_WRITE_KEY  upstream key that can write; read only when MCP_ROLE=editor
 */

const env = process.env;
const tenantId = env.HELPDESK_TENANT ?? '';
const role = env.MCP_ROLE ?? 'viewer';
const readKey = env.HELPDESK_READ_KEY ?? '';
const writeKey = role === EDITOR_ROLE ? env.HELPDESK_WRITE_KEY : undefined;

function exit(message: string): never {
  console.error(`helpdesk-readonly: ${message}`);
  process.exit(1);
}

if (!/^[A-Za-z0-9_.-]{1,64}$/.test(tenantId)) exit('set HELPDESK_TENANT, such as alpha');
if (role !== 'viewer' && role !== EDITOR_ROLE) exit('MCP_ROLE must be viewer or editor');
if (readKey.length < 8) exit('set HELPDESK_READ_KEY');

const principal: Principal = { tenantId, role, keyId: `local-${role}` };
const helpdesk = createFakeHelpdesk();
// stdout carries the protocol, so audit lines go to stderr (Claude Desktop keeps them in its MCP log).
const audit = jsonLineSink((line) => process.stderr.write(`${line}\n`));
// A fresh key per process: pending confirmations don't outlive the process.
const confirmationKey = crypto.getRandomValues(new Uint8Array(32));

runStdio(() =>
  buildHelpdeskServer(
    principal,
    {
      upstreamKeys: { [tenantId]: writeKey ? { read: readKey, write: writeKey } : { read: readKey } },
      upstreamFetch: helpdesk.fetch,
      confirmationKey,
      audit,
    },
    { canConfirm: true },
  ),
);
