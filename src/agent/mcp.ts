import {
  Client,
  StreamableHTTPClientTransport,
  isInputRequiredResult,
  type CallToolResult,
  type InputRequiredResult,
  type Tool,
} from '@modelcontextprotocol/client';
import type { CallOutcome, HostTool, ToolHost } from './types';

export interface McpHostOptions {
  /** The server's MCP endpoint, such as `https://mcp.example.com/mcp`. */
  url: string | URL;
  /**
   * The bearer token for this person or tenant: an MCP API key, or the access
   * token from their own sign-in. Never share a host between people.
   */
  token: string;
  /**
   * True for servers built from this starter: they ask the person to confirm
   * each write and save nothing without the answer. Leave it off for other
   * servers, and the agent asks before every write instead.
   */
  serverConfirmsWrites?: boolean;
  /** Reaches the server some other way, such as in-process in tests. */
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  /** How the server's logs name this client. */
  clientName?: string;
}

interface Resume {
  state?: string;
  /** For each question the server asked: the yes-or-no fields to tick on "yes". */
  fields: Record<string, string[]>;
}

/**
 * Connects to an MCP server over Streamable HTTP, as one person.
 *
 * Confirmations use MCP 2026-07-28: the server answers a write with a
 * question and a signed state, and the call is retried with the person's
 * answer, so nothing is held open while they decide. On a server that only
 * speaks an older version, the host offers read-only tools only.
 */
export async function connectMcp(options: McpHostOptions): Promise<ToolHost & { close(): Promise<void> }> {
  const client = new Client(
    { name: options.clientName ?? 'in-app-assistant', version: '0.1.0' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: 'auto' },
      inputRequired: { autoFulfill: false },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(options.url), {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      requestInit: { headers: { authorization: `Bearer ${options.token}` } },
    }),
  );
  const modern = client.getProtocolEra() === 'modern';
  let listed: Promise<{ tools: HostTool[]; definitions: Map<string, Tool> }> | undefined;
  const list = () =>
    (listed ??= client.listTools().then(({ tools }) => {
      const offered = tools.filter((tool) => tool.annotations?.readOnlyHint === true || modern);
      return {
        tools: offered.map((tool) => ({
          name: tool.name,
          description: tool.description ?? tool.title ?? tool.name,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          readOnly: tool.annotations?.readOnlyHint === true,
        })),
        // Without the output schema: the SDK checks a result against it even
        // when the server asks a question instead, and then throws.
        definitions: new Map(offered.map(({ outputSchema: _ignored, ...tool }) => [tool.name, tool])),
      };
    }));

  return {
    confirmsWrites: options.serverConfirmsWrites === true,
    instructions: () => client.getInstructions(),

    async tools() {
      return (await list()).tools;
    },

    async call(name, args, answer) {
      const definition = (await list()).definitions.get(name);
      if (!definition) return { type: 'result', isError: true, text: `Not run: the server has no tool named ${name}.` };
      const resume = answer ? parseResume(answer.resume) : undefined;
      const params = {
        name,
        arguments: args,
        ...(resume && answer
          ? {
              inputResponses: respond(resume, answer.accept),
              ...(resume.state !== undefined ? { requestState: resume.state } : {}),
            }
          : {}),
      };
      const result: unknown = await client.callTool(params, { allowInputRequired: true, toolDefinition: definition });
      return isInputRequiredResult(result) ? question(result) : outcome(result as CallToolResult);
    },

    close: () => client.close(),
  };
}

function question(result: InputRequiredResult): CallOutcome {
  const requests = Object.entries(result.inputRequests ?? {});
  const fields: Record<string, string[]> = {};
  const messages: string[] = [];
  for (const [key, request] of requests) {
    const params = request.params as {
      mode?: string;
      message?: unknown;
      requestedSchema?: { properties?: Record<string, { type?: unknown }> };
    };
    const names = request.method === 'elicitation/create' && (params.mode ?? 'form') === 'form' ? yesNoFields(params.requestedSchema) : undefined;
    if (!names || typeof params.message !== 'string') {
      return { type: 'result', isError: true, text: "Not run: the server asked for input this assistant can't collect." };
    }
    fields[key] = names;
    messages.push(params.message);
  }
  if (requests.length === 0) {
    return { type: 'result', isError: true, text: 'Not run: the server asked to continue without saying what for.' };
  }
  const resume: Resume = { ...(result.requestState !== undefined ? { state: result.requestState } : {}), fields };
  return { type: 'confirm', message: messages.join('\n\n'), resume: JSON.stringify(resume) };
}

/** The field names of a form that only asks yes or no, or undefined for any other form. */
function yesNoFields(schema: { properties?: Record<string, { type?: unknown }> } | undefined): string[] | undefined {
  const properties = Object.entries(schema?.properties ?? {});
  if (properties.some(([, property]) => property.type !== 'boolean')) return undefined;
  return properties.map(([name]) => name);
}

function respond(resume: Resume, accept: boolean): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(resume.fields).map(([key, names]) => [
      key,
      accept ? { action: 'accept', content: Object.fromEntries(names.map((name) => [name, true])) } : { action: 'decline' },
    ]),
  );
}

function parseResume(raw: string): Resume {
  const value: unknown = JSON.parse(raw);
  const resume = value as Partial<Resume> | null;
  const fieldsOk =
    resume !== null &&
    typeof resume === 'object' &&
    typeof resume.fields === 'object' &&
    resume.fields !== null &&
    Object.values(resume.fields).every((names) => Array.isArray(names) && names.every((name) => typeof name === 'string'));
  if (!fieldsOk || (resume.state !== undefined && typeof resume.state !== 'string')) {
    throw new Error('The saved confirmation is damaged.');
  }
  return resume as Resume;
}

function outcome(result: CallToolResult): CallOutcome {
  let text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type} left out]`)).join('\n');
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  return { type: 'result', text, isError: result.isError === true };
}
