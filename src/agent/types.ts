/**
 * Types shared by the agent loop, its tool hosts, and its model clients.
 * Messages use the shape of Claude's Messages API, so a conversation goes
 * back to the API exactly as it came out.
 */

/** Any content block, as the model returned it. The loop passes blocks back unchanged. */
export type ContentBlock = { type: string } & Record<string, unknown>;

export type TextBlock = {
  type: 'text';
  text: string;
};

export type ToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export type ToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

export interface Message {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

export function isText(block: ContentBlock): block is ContentBlock & TextBlock {
  return block.type === 'text' && typeof block.text === 'string';
}

export function isToolUse(block: ContentBlock): block is ContentBlock & ToolUseBlock {
  return block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string';
}

// ---------------------------------------------------------------- model

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  /** `none` asks for an answer with no more tool calls. */
  toolChoice: 'auto' | 'none';
}

/** Tokens one model used on one call. A call can run more than one model when it falls back. */
export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export interface ModelResponse {
  content: ContentBlock[];
  stopReason: string | null;
  usage: Usage[];
}

export interface ModelClient {
  /** The model asked for, for reports. */
  readonly model: string;
  create(request: ModelRequest): Promise<ModelResponse>;
}

// ---------------------------------------------------------------- tools

export interface HostTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** True only for a tool that can't change anything. Every other tool counts as a write. */
  readOnly: boolean;
}

export type CallOutcome =
  | { type: 'result'; text: string; isError: boolean }
  /**
   * The host wants the person to confirm before anything is saved. Pass
   * `resume` back unchanged with their answer.
   */
  | { type: 'confirm'; message: string; resume: string };

export interface HostAnswer {
  resume: string;
  accept: boolean;
}

/** Where the tools come from: an MCP server, or functions in your own backend. */
export interface ToolHost {
  tools(): Promise<HostTool[]>;
  call(name: string, args: Record<string, unknown>, answer?: HostAnswer): Promise<CallOutcome>;
  /**
   * True when the host asks the person to confirm each write itself and saves
   * nothing without their answer, as servers built from this starter do. When
   * false, the agent asks before it calls any write tool.
   */
  readonly confirmsWrites: boolean;
  /** Guidance for the model, such as an MCP server's instructions. */
  instructions?(): string | undefined;
  close?(): Promise<void>;
}
