import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import * as z from 'zod';
import { newRef, type AuditSink } from './audit';
import { sha256Hex } from './auth';
import { TenantMismatchError, mapError } from './errors';
import type { Principal } from './principal';
import type { ReadContext, ReadTool, Tool, WriteTool } from './tools';
import {
  createUpstreamClient,
  type FetchFn,
  type UpstreamClient,
  type UpstreamEvent,
  type UpstreamRule,
} from './upstream';

export interface UpstreamSetup {
  baseUrl: string;
  /** The caller's tenant credentials. Leave `write` out for roles that can't write. */
  credentials: { read: string; write?: string };
  fetch?: FetchFn;
  timeoutMs?: number;
}

export interface BuildServerOptions {
  name: string;
  version: string;
  /** Sent to the client; models read it as general guidance for the server. */
  instructions?: string;
  tools: readonly Tool[];
  principal: Principal;
  upstream: UpstreamSetup;
  /** HMAC key (32+ bytes) that signs pending confirmations. Without it, write tools aren't offered. */
  confirmationKey?: string | Uint8Array;
  /** How long a person has to answer a confirmation prompt. Default 600 seconds. */
  confirmationTtlSeconds?: number;
  /** False when the connection can't carry a confirmation prompt. Write tools are then left out. */
  canConfirm?: boolean;
  audit: AuditSink;
}

/** What a pending confirmation is bound to: one tool and one exact input. */
interface PendingWrite {
  tool: string;
  args: string;
}

const ConfirmAnswer = z.object({
  confirm: z.boolean().meta({ title: 'Yes, make this change' }),
});

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Builds one MCP server instance for one caller. Over HTTP a fresh instance
 * serves every request, so nothing here outlives the request.
 *
 * - The caller sees only the tools their role allows.
 * - Read tools get a read-only upstream client with the tenant's read key.
 * - Write tools return a confirmation request first. The change runs only when
 *   the retry carries the person's "yes" and a signed record of the exact input.
 */
export function buildMcpServer(options: BuildServerOptions): McpServer {
  const { principal, audit } = options;
  const writeCredential = options.upstream.credentials.write;
  const writesEnabled =
    options.confirmationKey !== undefined && options.canConfirm !== false && writeCredential !== undefined;
  const codec = writesEnabled
    ? createRequestStateCodec<PendingWrite>({
        key: options.confirmationKey!,
        ttlSeconds: options.confirmationTtlSeconds ?? 600,
        // A confirmation minted for one key can't be replayed under another.
        bind: () => `${principal.tenantId}\u0000${principal.keyId}`,
      })
    : undefined;

  const server = new McpServer(
    { name: options.name, version: options.version },
    {
      ...(options.instructions ? { instructions: options.instructions } : {}),
      ...(codec ? { requestState: { verify: codec.verify } } : {}),
    },
  );

  for (const tool of options.tools) {
    if (tool.roles && !tool.roles.includes(principal.role)) continue;
    if (tool.access === 'write' && !codec) continue;
    const annotations: ToolAnnotations =
      tool.access === 'read'
        ? READ_ANNOTATIONS
        : {
            readOnlyHint: false,
            destructiveHint: tool.destructive ?? true,
            idempotentHint: tool.idempotent ?? false,
            openWorldHint: false,
          };
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        outputSchema: tool.output,
        annotations,
      },
      async (args: Record<string, unknown>, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> =>
        tool.access === 'read' ? runRead(tool, args, ctx) : runWrite(tool, args, ctx),
    );
  }
  return server;

  function client(rules: readonly UpstreamRule[], credential: string, readOnly: boolean, calls: UpstreamEvent[]) {
    return createUpstreamClient({
      baseUrl: options.upstream.baseUrl,
      rules,
      credential,
      readOnly,
      ...(options.upstream.fetch ? { fetch: options.upstream.fetch } : {}),
      ...(options.upstream.timeoutMs ? { timeoutMs: options.upstream.timeoutMs } : {}),
      onEvent: (event) => calls.push(event),
    });
  }

  function readContext(upstream: UpstreamClient, ctx: ServerContext): ReadContext {
    return {
      principal,
      upstream,
      signal: ctx.mcpReq.signal,
      ensureTenant(recordTenantId: unknown) {
        if (recordTenantId !== principal.tenantId) throw new TenantMismatchError();
      },
    };
  }

  function baseEvent(tool: Tool) {
    return {
      event: 'tool_call',
      tool: tool.name,
      access: tool.access,
      tenant: principal.tenantId,
      role: principal.role,
      key: principal.keyId,
      ...(principal.userId ? { user: principal.userId } : {}),
    };
  }

  function succeed(output: unknown): CallToolResult {
    return {
      content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
      structuredContent: output as Record<string, unknown>,
    };
  }

  function refuse(text: string): CallToolResult {
    return { isError: true, content: [{ type: 'text', text }] };
  }

  function fail(tool: Tool, error: unknown, started: number, calls: UpstreamEvent[]): CallToolResult {
    const ref = newRef();
    const mapped = mapError(error);
    audit({
      ...baseEvent(tool),
      outcome: mapped.outcome,
      ref,
      detail: mapped.detail,
      durationMs: Date.now() - started,
      upstream: calls,
    });
    return refuse(`${mapped.message} (ref ${ref})`);
  }

  async function runRead(tool: ReadTool, args: Record<string, unknown>, ctx: ServerContext): Promise<CallToolResult> {
    const started = Date.now();
    const calls: UpstreamEvent[] = [];
    try {
      const upstream = client(tool.upstream, options.upstream.credentials.read, true, calls);
      // Only fields declared in the output schema leave the server.
      const output = tool.output.parse(await tool.run(args, readContext(upstream, ctx)));
      audit({ ...baseEvent(tool), outcome: 'ok', durationMs: Date.now() - started, upstream: calls });
      return succeed(output);
    } catch (error) {
      return fail(tool, error, started, calls);
    }
  }

  async function runWrite(
    tool: WriteTool,
    args: Record<string, unknown>,
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    const started = Date.now();
    const calls: UpstreamEvent[] = [];
    const done = (outcome: string, extra: Record<string, unknown> = {}) =>
      audit({ ...baseEvent(tool), outcome, durationMs: Date.now() - started, upstream: calls, ...extra });
    try {
      const argsHash = await sha256Hex(canonicalJson(args));
      const pending = ctx.mcpReq.requestState<PendingWrite>();
      const answer = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
      const reader = client(tool.upstream.read, options.upstream.credentials.read, true, calls);

      // First round, or a retry whose input differs from what was confirmed: ask.
      if (pending?.tool !== tool.name || pending.args !== argsHash || answer.kind !== 'elicit') {
        if (supportsFormElicitation(ctx, server) === false) {
          done('confirmation_unavailable');
          return refuse(
            `This client can't show a confirmation prompt, so ${tool.name} can't run here. Nothing was changed.`,
          );
        }
        const message = await tool.describe(args, readContext(reader, ctx));
        done('confirmation_requested');
        return inputRequired({
          inputRequests: { confirm: inputRequired.elicit({ message, requestedSchema: ConfirmAnswer }) },
          requestState: await codec!.mint({ tool: tool.name, args: argsHash }, ctx),
        });
      }

      if (answer.action !== 'accept') {
        done(answer.action === 'decline' ? 'declined' : 'cancelled');
        return refuse(
          answer.action === 'decline'
            ? 'No change made: the user declined.'
            : 'No change made: the user dismissed the confirmation.',
        );
      }
      const confirmed = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', ConfirmAnswer);
      if (confirmed?.confirm !== true) {
        done('not_confirmed');
        return refuse('No change made: the confirmation box was left unchecked.');
      }

      const writer = client(tool.upstream.write, writeCredential!, false, calls);
      const output = tool.output.parse(await tool.apply(args, { ...readContext(reader, ctx), writer }));
      done('ok', { confirmed: true });
      return succeed(output);
    } catch (error) {
      return fail(tool, error, started, calls);
    }
  }
}

/**
 * Whether the client said it can show a form. Undefined when the transport
 * doesn't tell us; the SDK still refuses to send a prompt the client can't show.
 */
function supportsFormElicitation(ctx: ServerContext, server: McpServer): boolean | undefined {
  const meta = ctx.mcpReq._meta as Record<string, unknown> | undefined;
  const capabilities = (meta?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as
    | { elicitation?: Record<string, unknown> }
    | undefined;
  if (!capabilities) return undefined;
  if (!capabilities.elicitation) return false;
  return Object.keys(capabilities.elicitation).length === 0 || 'form' in capabilities.elicitation;
}

/** JSON with sorted keys, so the same input always hashes the same way. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}
