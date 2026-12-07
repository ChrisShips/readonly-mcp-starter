import type * as z from 'zod';
import type { Principal } from './principal';
import { findInputSchemaProblems } from './schema-guard';
import { assertValidRules, isReadMethod, type UpstreamClient, type UpstreamRule } from './upstream';

/**
 * Tool definitions. A tool is read-only unless it's defined with
 * defineWriteTool, and a write tool only runs after a person confirms the
 * exact change (see server.ts).
 */

export type InputSchema = z.ZodObject;
export type OutputSchema = z.ZodObject;

export interface ReadContext {
  readonly principal: Principal;
  /** Read-only client limited to this tool's allowlist, holding the tenant's read credential. */
  readonly upstream: UpstreamClient;
  /** Throws if a record from upstream belongs to another tenant. Call it on every record you return. */
  ensureTenant(recordTenantId: unknown): void;
  readonly signal: AbortSignal;
}

export interface WriteContext extends ReadContext {
  /** Client for the confirmed change, limited to the tool's write allowlist and holding the tenant's write credential. */
  readonly writer: UpstreamClient;
}

interface CommonSpec<I extends InputSchema, O extends OutputSchema> {
  /** snake_case, unique per server. */
  name: string;
  title: string;
  /** What the model reads to decide when to call the tool. Say what it returns and its limits. */
  description: string;
  input: I;
  output: O;
  /** Roles that can see and call the tool. Read tools default to every role. */
  roles?: readonly string[];
  /** Input fields allowed to hold free text, such as a search term. They still need a length limit. */
  freeText?: readonly string[];
}

export interface ReadToolSpec<I extends InputSchema, O extends OutputSchema> extends CommonSpec<I, O> {
  /** Upstream calls the tool may make. GET and HEAD only. */
  upstream: readonly UpstreamRule[];
  run(args: z.output<I>, ctx: ReadContext): Promise<z.input<O>>;
}

export interface WriteToolSpec<I extends InputSchema, O extends OutputSchema> extends CommonSpec<I, O> {
  roles: readonly string[];
  upstream: {
    /** Calls allowed while building the confirmation message. GET and HEAD only. */
    read: readonly UpstreamRule[];
    /** Calls allowed after the person confirms. */
    write: readonly UpstreamRule[];
  };
  /** Hint for clients. Defaults to true, the cautious value. */
  destructive?: boolean;
  /** Hint for clients. Defaults to false. */
  idempotent?: boolean;
  /** Returns the question the person sees, such as "Change T-1042 from open to resolved?". Read access only. */
  describe(args: z.output<I>, ctx: ReadContext): Promise<string>;
  /** Makes the change. Runs only after the person confirmed this exact input. */
  apply(args: z.output<I>, ctx: WriteContext): Promise<z.input<O>>;
}

export type ReadTool = ReadToolSpec<InputSchema, OutputSchema> & { readonly access: 'read' };
export type WriteTool = WriteToolSpec<InputSchema, OutputSchema> & { readonly access: 'write' };
export type Tool = ReadTool | WriteTool;

const NAME = /^[a-z][a-z0-9_]{1,63}$/;

function checkCommon(spec: CommonSpec<InputSchema, OutputSchema>): void {
  if (!NAME.test(spec.name)) throw new Error(`Tool name "${spec.name}" must be snake_case`);
  if (spec.roles && spec.roles.length === 0) throw new Error(`Tool ${spec.name} lists no roles`);
  const problems = findInputSchemaProblems(spec.input, spec.freeText ?? []);
  if (problems.length > 0) {
    throw new Error(`Tool ${spec.name} breaks the no-catch-all rule:\n- ${problems.join('\n- ')}`);
  }
}

export function defineReadTool<I extends InputSchema, O extends OutputSchema>(spec: ReadToolSpec<I, O>): ReadTool {
  checkCommon(spec);
  assertValidRules(spec.upstream, true);
  return Object.freeze({ ...spec, access: 'read' as const }) as unknown as ReadTool;
}

export function defineWriteTool<I extends InputSchema, O extends OutputSchema>(spec: WriteToolSpec<I, O>): WriteTool {
  checkCommon(spec);
  if (spec.roles.length === 0) throw new Error(`Write tool ${spec.name} must name the roles that can use it`);
  assertValidRules(spec.upstream.read, true);
  assertValidRules(spec.upstream.write, false);
  if (!spec.upstream.write.some((rule) => !isReadMethod(rule.method))) {
    throw new Error(`Write tool ${spec.name} has no write rule. Define it as a read tool instead.`);
  }
  return Object.freeze({ ...spec, access: 'write' as const }) as unknown as WriteTool;
}
