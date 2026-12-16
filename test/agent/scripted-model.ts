import type { ContentBlock, ModelClient, ModelRequest, ModelResponse, Usage } from '../../src/agent';

export const USAGE: Usage = { model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0 };

let ids = 0;

/** A finished reply with this text. */
export function say(text: string): ModelResponse {
  return { content: [{ type: 'text', text }], stopReason: 'end_turn', usage: [USAGE] };
}

/** A reply that calls these tools, after an empty thinking block like the real model's. */
export function use(...calls: Array<[name: string, input: Record<string, unknown>]>): ModelResponse {
  const blocks: ContentBlock[] = [{ type: 'thinking', thinking: '', signature: `sig-${++ids}` }];
  for (const [name, input] of calls) blocks.push({ type: 'tool_use', id: `toolu_${++ids}`, name, input });
  return { content: blocks, stopReason: 'tool_use', usage: [USAGE] };
}

/** A model that plays the replies in order, and keeps a copy of every request. */
export function scriptedModel(replies: ModelResponse[]): { model: ModelClient; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    model: {
      model: 'claude-opus-5-5',
      async create(request) {
        requests.push(structuredClone(request));
        const reply = replies[requests.length - 1];
        if (!reply) throw new Error(`The script has no reply ${requests.length}`);
        return reply;
      },
    },
  };
}

/**
 * A model that plays a separate script for each prompt: the conversation's
 * first message picks the script, and the number of model replies so far
 * picks the step.
 */
export function playbookModel(plays: Record<string, ModelResponse[]>): ModelClient {
  return {
    model: 'claude-opus-5-5',
    async create(request) {
      const first = request.messages[0];
      const prompt =
        typeof first?.content === 'string'
          ? first.content
          : String(first?.content.find((block) => block.type === 'text')?.text ?? '');
      const step = request.messages.filter((message) => message.role === 'assistant').length;
      const reply = plays[prompt]?.[step];
      if (!reply) throw new Error(`No step ${step} for "${prompt}"`);
      return reply;
    },
  };
}
