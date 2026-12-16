import { describe, expect, it } from 'vitest';
import { AgentError, createAgent, type AgentState, type HostAnswer, type ToolHost } from '../../src/agent';
import { USAGE, say, scriptedModel, use } from './scripted-model';

interface HostCall {
  name: string;
  args: Record<string, unknown>;
  answer?: HostAnswer;
}

/** Widgets: one read-only tool, one write tool, and an optional confirmation of its own. */
function widgetHost(options: { confirmsWrites?: boolean; fail?: boolean } = {}) {
  const calls: HostCall[] = [];
  const host: ToolHost = {
    confirmsWrites: options.confirmsWrites ?? false,
    instructions: () => 'Widgets for one workshop.',
    async tools() {
      return [
        { name: 'list_widgets', description: 'Lists widgets.', inputSchema: { type: 'object', properties: {} }, readOnly: true },
        {
          name: 'rename_widget',
          description: 'Renames a widget.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
          readOnly: false,
        },
      ];
    },
    async call(name, args, answer) {
      calls.push({ name, args, ...(answer ? { answer } : {}) });
      if (options.fail) throw new Error('connection reset');
      if (name === 'list_widgets') return { type: 'result', text: '[{"id":"w1","name":"Old"}]', isError: false };
      if (options.confirmsWrites && !answer) return { type: 'confirm', message: `Rename ${args.id} to ${args.name}?`, resume: 'resume-1' };
      if (answer && !answer.accept) return { type: 'result', text: 'No change made: the user declined.', isError: true };
      return { type: 'result', text: '{"ok":true}', isError: false };
    },
  };
  return { host, calls };
}

const RENAME: [string, Record<string, unknown>] = ['rename_widget', { id: 'w1', name: 'New' }];
const roundTrip = (state: AgentState): AgentState => JSON.parse(JSON.stringify(state)) as AgentState;

describe('agent loop', () => {
  it('answers with read-only tools and sends every block back unchanged', async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(['list_widgets', {}]), say('One widget, called Old.')]);
    const agent = createAgent({ model, host, owner: 'acme:ana', now: () => new Date('2026-12-16T09:00:00Z') });

    const reply = await agent.send(undefined, 'What widgets do we have?');

    expect(reply.status).toBe('done');
    expect(reply.text).toBe('One widget, called Old.');
    expect(reply.calls).toEqual([{ tool: 'list_widgets', args: {}, readOnly: true, outcome: 'ok' }]);
    expect(calls).toEqual([{ name: 'list_widgets', args: {} }]);
    expect(reply.usage).toEqual([USAGE, USAGE]);
    // Read-only by default: the write tool isn't offered.
    expect(requests[0]!.tools.map((tool) => tool.name)).toEqual(['list_widgets']);
    expect(requests[0]!.system).toContain('Today is 2026-12-16.');
    expect(requests[0]!.system).toContain('Widgets for one workshop.');
    expect(requests[0]!.system).not.toContain('confirms it');
    // The thinking block and the tool call go back as they came.
    expect(requests[1]!.messages[1]).toEqual({ role: 'assistant', content: use(['list_widgets', {}]).content.map(() => expect.anything()) });
    expect(requests[1]!.messages[1]!.content[0]).toMatchObject({ type: 'thinking', signature: expect.any(String) });
    expect(requests[1]!.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: expect.any(String), content: '[{"id":"w1","name":"Old"}]' }],
    });
    expect(reply.state.messages).toHaveLength(4);
  });

  it("refuses a tool it didn't offer, without calling the host", async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(RENAME), say("I can't rename widgets.")]);
    const reply = await createAgent({ model, host, owner: 'acme:ana' }).send(undefined, 'Rename w1 to New.');

    expect(calls).toEqual([]);
    expect(reply.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'refused' }]);
    expect(requests[1]!.messages[2]!.content).toEqual([
      expect.objectContaining({ content: "Not run: there's no tool named rename_widget.", is_error: true }),
    ]);
  });

  it('asks before a write when the host does not, and writes only on yes', async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(RENAME), say('Renamed it to New.')]);
    const agent = createAgent({ model, host, owner: 'acme:ana', allowWrites: true });

    const first = await agent.send(undefined, 'Rename w1 to New.');
    expect(first.status).toBe('confirm');
    expect(first.status === 'confirm' && first.confirmation).toEqual({
      message: 'Run rename_widget with {"id":"w1","name":"New"}?',
      tool: 'rename_widget',
      args: { id: 'w1', name: 'New' },
    });
    expect(calls).toEqual([]);
    expect(requests[0]!.system).toContain('confirms it before anything is saved');

    const second = await agent.answer(roundTrip(first.state), true);
    expect(second.status).toBe('done');
    expect(second.text).toBe('Renamed it to New.');
    expect(calls).toEqual([{ name: 'rename_widget', args: { id: 'w1', name: 'New' } }]);
    expect(second.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'ok' }]);
    expect(second.state.pending).toBeUndefined();
  });

  it('tells the model when the person says no, and changes nothing', async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(RENAME), say('OK, I left it.')]);
    const agent = createAgent({ model, host, owner: 'acme:ana', allowWrites: true });

    const first = await agent.send(undefined, 'Rename w1 to New.');
    const second = await agent.answer(first.state, false);

    expect(calls).toEqual([]);
    expect(second.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'declined' }]);
    expect(requests[1]!.messages[2]!.content).toEqual([
      expect.objectContaining({ content: 'Not run: the person declined. Nothing was changed.', is_error: true }),
    ]);
  });

  it("passes on the host's own question and the person's answer", async () => {
    const { host, calls } = widgetHost({ confirmsWrites: true });
    const { model } = scriptedModel([use(RENAME), say('Done.'), use(RENAME), say('Left it.')]);
    const agent = createAgent({ model, host, owner: 'acme:ana', allowWrites: true });

    const asked = await agent.send(undefined, 'Rename w1 to New.');
    expect(asked.status === 'confirm' && asked.confirmation.message).toBe('Rename w1 to New?');
    expect(asked.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'asked' }]);
    const yes = await agent.answer(roundTrip(asked.state), true);
    expect(yes.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'ok' }]);

    const again = await agent.send(yes.state, 'Do it again.');
    const no = await agent.answer(again.state, false);
    expect(no.calls).toEqual([{ tool: 'rename_widget', args: RENAME[1], readOnly: false, outcome: 'declined' }]);
    expect(calls).toEqual([
      { name: 'rename_widget', args: RENAME[1] },
      { name: 'rename_widget', args: RENAME[1], answer: { resume: 'resume-1', accept: true } },
      { name: 'rename_widget', args: RENAME[1] },
      { name: 'rename_widget', args: RENAME[1], answer: { resume: 'resume-1', accept: false } },
    ]);
  });

  it('holds the rest of a turn until the person answers, then sends all the results together', async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(['list_widgets', {}], RENAME, ['list_widgets', {}]), say('Renamed.')]);
    const agent = createAgent({ model, host, owner: 'acme:ana', allowWrites: true });

    const first = await agent.send(undefined, 'Rename w1 to New and list them.');
    expect(first.status).toBe('confirm');
    expect(calls.map((call) => call.name)).toEqual(['list_widgets']);

    const second = await agent.answer(roundTrip(first.state), true);
    expect(second.status).toBe('done');
    expect(calls.map((call) => call.name)).toEqual(['list_widgets', 'rename_widget', 'list_widgets']);
    const uses = (requests[1]!.messages[1]!.content as Array<{ type: string; id?: string }>).filter((block) => block.type === 'tool_use');
    const results = requests[1]!.messages[2]!.content as unknown as Array<{ tool_use_id: string }>;
    expect(results.map((result) => result.tool_use_id)).toEqual(uses.map((block) => block.id));
  });

  it('only resumes a conversation for the person who started it', async () => {
    const { host } = widgetHost();
    const { model } = scriptedModel([use(RENAME)]);
    const first = await createAgent({ model, host, owner: 'acme:ana', allowWrites: true }).send(undefined, 'Rename w1.');
    const other = createAgent({ model, host, owner: 'acme:bo', allowWrites: true });

    await expect(other.answer(first.state, true)).rejects.toThrow(AgentError);
    await expect(other.send(first.state, 'Hi')).rejects.toThrow('belongs to someone else');
    await expect(createAgent({ model, host, owner: 'acme:ana' }).send(first.state, 'Hi')).rejects.toThrow('waiting for an answer');
  });

  it('makes the last model call without tools', async () => {
    const { host } = widgetHost();
    const { model, requests } = scriptedModel([use(['list_widgets', {}]), say('One widget.')]);
    const reply = await createAgent({ model, host, owner: 'acme:ana', maxSteps: 2 }).send(undefined, 'List widgets.');

    expect(reply.status).toBe('done');
    expect(requests.map((request) => request.toolChoice)).toEqual(['auto', 'none']);
  });

  it('stops running tools when the message has used its tool calls', async () => {
    const { host, calls } = widgetHost();
    const { model, requests } = scriptedModel([use(['list_widgets', {}], ['list_widgets', {}]), say('One widget.')]);
    const reply = await createAgent({ model, host, owner: 'acme:ana', maxToolCalls: 1 }).send(undefined, 'List widgets twice.');

    expect(calls).toHaveLength(1);
    expect(reply.calls.map((call) => call.outcome)).toEqual(['ok', 'refused']);
    expect(requests[1]!.toolChoice).toBe('none');
  });

  it('keeps nothing from a declined or cut-off reply, and adds the next message to the unanswered one', async () => {
    const { host } = widgetHost();
    const cutOff = { ...use(['list_widgets', {}]), stopReason: 'max_tokens' };
    const { model, requests } = scriptedModel([
      { content: [], stopReason: 'refusal', usage: [USAGE] },
      cutOff,
      say('Hello.'),
    ]);
    const agent = createAgent({ model, host, owner: 'acme:ana' });

    const refused = await agent.send(undefined, 'First question');
    expect(refused).toMatchObject({ status: 'stopped', reason: 'refusal', text: '' });
    expect(refused.state.messages).toEqual([{ role: 'user', content: 'First question' }]);

    const truncated = await agent.send(refused.state, 'Second question');
    expect(truncated).toMatchObject({ status: 'stopped', reason: 'max_tokens' });
    expect(truncated.state.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'First question' }, { type: 'text', text: 'Second question' }] },
    ]);

    await agent.send(truncated.state, 'Third');
    expect(requests[2]!.messages).toHaveLength(1);
  });

  it("leaves fallback blocks out of the text and sends them back where they were", async () => {
    const { host } = widgetHost();
    const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } };
    const { model, requests } = scriptedModel([
      { content: [fallback, { type: 'text', text: 'Hi there.' }], stopReason: 'end_turn', usage: [USAGE] },
      say('Still here.'),
    ]);
    const agent = createAgent({ model, host, owner: 'acme:ana' });

    const first = await agent.send(undefined, 'Hi');
    expect(first.text).toBe('Hi there.');
    await agent.send(first.state, 'Again');
    expect(requests[1]!.messages[1]!.content).toEqual([fallback, { type: 'text', text: 'Hi there.' }]);
  });

  it('turns a failing tool into an error the model can explain', async () => {
    const { host } = widgetHost({ fail: true });
    const { model, requests } = scriptedModel([use(['list_widgets', {}]), say("I couldn't reach the widget list.")]);
    const reply = await createAgent({ model, host, owner: 'acme:ana' }).send(undefined, 'List widgets.');

    expect(reply.calls).toEqual([{ tool: 'list_widgets', args: {}, readOnly: true, outcome: 'error' }]);
    expect(requests[1]!.messages[2]!.content).toEqual([
      expect.objectContaining({ content: 'The tool failed: connection reset', is_error: true }),
    ]);
  });

  it('continues a paused turn', async () => {
    const { host } = widgetHost();
    const paused = { content: [{ type: 'text', text: 'Working on it.' }], stopReason: 'pause_turn', usage: [USAGE] };
    const { model, requests } = scriptedModel([paused, say('Done.')]);
    const reply = await createAgent({ model, host, owner: 'acme:ana' }).send(undefined, 'Go.');

    expect(reply.text).toBe('Working on it.\n\nDone.');
    expect(requests[1]!.messages.at(-1)).toEqual({ role: 'assistant', content: paused.content });
  });
});
