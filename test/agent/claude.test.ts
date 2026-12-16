import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { claudeModel, usageOf } from '../../src/agent';

function fakeClient(reply: unknown) {
  const sent: Array<Record<string, unknown>> = [];
  const client = {
    beta: {
      messages: {
        create: async (params: Record<string, unknown>) => {
          sent.push(params);
          return reply;
        },
      },
    },
  } as unknown as Anthropic;
  return { client, sent };
}

const USAGE = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, iterations: null };

describe('Claude model', () => {
  it('asks for Opus 5.5 at medium effort, with caching and server-side fallback', async () => {
    const { client, sent } = fakeClient({
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'Hi' }],
      stop_reason: 'end_turn',
      usage: USAGE,
    });
    const model = claudeModel({ client });
    const response = await model.create({
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ name: 'list_tickets', description: 'Lists tickets.', inputSchema: { type: 'object', properties: {} } }],
      toolChoice: 'auto',
    });

    expect(sent[0]).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: 16_000,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ name: 'list_tickets', description: 'Lists tickets.', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'auto' },
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(response).toEqual({
      content: [{ type: 'text', text: 'Hi' }],
      stopReason: 'end_turn',
      usage: [{ model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5, cacheWriteTokens: 2, cacheReadTokens: 3 }],
    });
  });

  it('sends no tool choice when there are no tools', async () => {
    const { client, sent } = fakeClient({ model: 'claude-opus-5-5', content: [], stop_reason: 'end_turn', usage: USAGE });
    await claudeModel({ client, model: 'claude-sonnet-5-5', effort: 'low' }).create({
      system: '',
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [],
      toolChoice: 'none',
    });

    expect(sent[0]).not.toHaveProperty('tools');
    expect(sent[0]).not.toHaveProperty('tool_choice');
    expect(sent[0]).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'low' } });
  });

  it('counts each model that ran when the request fell back', () => {
    const usage = usageOf(
      {
        model: 'claude-opus-4-8',
        usage: {
          ...USAGE,
          iterations: [
            { type: 'message', model: null, input_tokens: 100, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
            { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 120, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
          ],
        },
      } as unknown as Parameters<typeof usageOf>[0],
      'claude-opus-5-5',
    );

    expect(usage).toEqual([
      { model: 'claude-opus-5-5', inputTokens: 100, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
      { model: 'claude-opus-4-8', inputTokens: 120, outputTokens: 40, cacheWriteTokens: 0, cacheReadTokens: 0 },
    ]);
  });
});
