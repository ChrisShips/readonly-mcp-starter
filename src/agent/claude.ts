import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaMessage,
  BetaMessageParam,
  BetaTool,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ContentBlock, ModelClient, ModelRequest, ModelResponse, Usage } from './types';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ClaudeModelOptions {
  /** Default: a client that finds the API key or the `ant auth login` sign-in by itself. */
  client?: Anthropic;
  /** Default claude-opus-5-5. */
  model?: string;
  /** How hard the model thinks. Default medium, which is also the model's own default. */
  effort?: Effort;
  /** Default 16,000. */
  maxTokens?: number;
}

export const DEFAULT_MODEL = 'claude-opus-5-5';

/**
 * Claude through the Messages API. Replies come back whole: the assistant's
 * answers are short. Stream them instead if your product shows text as it
 * arrives.
 */
export function claudeModel(options: ClaudeModelOptions = {}): ModelClient {
  const client = options.client ?? new Anthropic();
  const model = options.model ?? DEFAULT_MODEL;
  return {
    model,
    async create(request: ModelRequest): Promise<ModelResponse> {
      const message = await client.beta.messages.create({
        model,
        max_tokens: options.maxTokens ?? 16_000,
        system: request.system,
        messages: request.messages as BetaMessageParam[],
        ...(request.tools.length > 0
          ? {
              tools: request.tools.map(
                (tool): BetaTool => ({
                  name: tool.name,
                  description: tool.description,
                  input_schema: tool.inputSchema as BetaTool.InputSchema,
                }),
              ),
              tool_choice: { type: request.toolChoice },
            }
          : {}),
        output_config: { effort: options.effort ?? 'medium' },
        // Caches the system prompt, the tools and the conversation so far.
        cache_control: { type: 'ephemeral' },
        // When the model declines on policy grounds, the API retries on a fallback model it picks.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
      return {
        content: message.content as unknown as ContentBlock[],
        stopReason: message.stop_reason,
        usage: usageOf(message, model),
      };
    },
  };
}

/** Tokens per model. With a fallback, each model that ran is billed at its own rates. */
export function usageOf(message: Pick<BetaMessage, 'model' | 'usage'>, requested: string): Usage[] {
  const attempts = (message.usage.iterations ?? []).flatMap((entry) =>
    entry.type === 'message' || entry.type === 'fallback_message'
      ? [
          {
            model: entry.model ?? requested,
            inputTokens: entry.input_tokens,
            outputTokens: entry.output_tokens,
            cacheWriteTokens: entry.cache_creation_input_tokens,
            cacheReadTokens: entry.cache_read_input_tokens,
          },
        ]
      : [],
  );
  if (attempts.length > 0) return attempts;
  const { usage } = message;
  return [
    {
      model: message.model,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    },
  ];
}
