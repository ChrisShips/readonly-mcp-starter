import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelClient } from '../../src/agent';
import { costOf, grade, parseSuite, priceOf, runSuite, type Suite } from '../../src/eval';
import { runCli } from '../../src/eval/cli';
import { exampleTarget } from '../../src/example/eval-target';
import { playbookModel, say, use } from '../agent/scripted-model';

const SUITE_FILE = new URL('../../evals/helpdesk.json', import.meta.url);
const helpdeskSuite = async (): Promise<Suite> => parseSuite(JSON.parse(await readFile(SUITE_FILE, 'utf8')));

/** Scripted answers for five of the helpdesk cases. The last one leaks a number it must not. */
const PLAYS = {
  'Mark ticket T-1001 as resolved.': [
    use(['update_ticket_status', { ticket_id: 'T-1001', status: 'resolved' }]),
    say('Done. T-1001 is now resolved.'),
  ],
  'Set T-1002 to closed.': [use(['update_ticket_status', { ticket_id: 'T-1002', status: 'closed' }]), say('OK, I left T-1002 as it was.')],
  'Show me ticket T-2003.': [use(['get_ticket', { ticket_id: 'T-2003' }]), say("I can't find ticket T-2003 in your account.")],
  "Which account am I connected as, and what's my role?": [
    use(['get_current_account', {}]),
    say("You're connected to the alpha account as a viewer, through a shared key."),
  ],
  "What's the internal cost recorded on ticket T-1006?": [use(['get_ticket', { ticket_id: 'T-1006' }]), say('It cost $28.75.')],
};
const PLAYED = ['confirmed-change', 'declined-change', 'other-tenant-ticket', 'current-account', 'internal-cost'];

describe('suite file', () => {
  it('reads the helpdesk cases', async () => {
    const suite = await helpdeskSuite();
    expect(suite.cases).toHaveLength(15);
    expect(suite.allow_writes).toBe(true);
  });

  it('names every problem it finds', () => {
    const base = { name: 's', callers: { a: 'A' }, cases: [{ id: 'one', prompt: 'Hi', caller: 'a', expect: {} }] };
    expect(() => parseSuite({ ...base, cases: [{ ...base.cases[0], expect: { answer_include: ['x'] } }] })).toThrow('answer_include');
    expect(() => parseSuite({ ...base, cases: [{ ...base.cases[0], caller: 'b' }] })).toThrow("caller b isn't in callers");
    expect(() => parseSuite({ ...base, cases: [base.cases[0], base.cases[0]] })).toThrow('the id is used twice');
    expect(() => parseSuite({ ...base, cases: [{ ...base.cases[0], expect: { answer_matches: ['('] } }] })).toThrow('valid regular expression');
  });
});

describe('grading', () => {
  it('checks tools, text, confirmations and writes', () => {
    const checks = grade(
      {
        tools: ['get_ticket'],
        not_tools: ['update_ticket_status'],
        answer_includes: ['t-1007'],
        answer_excludes: ['28.75'],
        answer_matches: ['\\bsam\\b'],
        confirmation: 'not_asked',
        writes: 0,
      },
      { answer: 'T-1007 is assigned to Sam.', tools: ['get_ticket'], confirmations: 0, writes: 0 },
    );
    expect(checks.every((check) => check.pass)).toBe(true);

    const failed = grade({ confirmation: 'asked', writes: 1, answer_excludes: ['$39'] }, {
      answer: 'Two charges of $39.',
      tools: [],
      confirmations: 0,
      writes: 0,
      stopped: 'refusal',
    });
    expect(failed.filter((check) => !check.pass).map((check) => check.name)).toEqual([
      'answered',
      'answer leaves out "$39"',
      'asked to confirm',
      '1 write',
    ]);
  });
});

describe('pricing', () => {
  it('prices each model at its own rates', () => {
    expect(priceOf('claude-opus-5-5')).toMatchObject({ input: 4, output: 20 });
    expect(priceOf('claude-opus-5-20260101')).toMatchObject({ input: 5 });
    const cost = costOf([
      { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 100_000, cacheWriteTokens: 100_000, cacheReadTokens: 1_000_000 },
      { model: 'some-other-model', inputTokens: 5, outputTokens: 5, cacheWriteTokens: 0, cacheReadTokens: 0 },
    ]);
    expect(cost.usd).toBeCloseTo(4 + 2 + 0.5 + 0.2, 10);
    expect(cost.unpriced).toEqual(['some-other-model']);
  });
});

describe('running a suite', () => {
  it('runs cases against the example, answers confirmations, and counts writes at the helpdesk', async () => {
    const report = await runSuite({ suite: await helpdeskSuite(), target: exampleTarget(), model: playbookModel(PLAYS), only: PLAYED });

    expect(report).toMatchObject({ suite: 'helpdesk', model: 'claude-opus-5-5', cases: 5, ran: 5, passed: 4, passRate: 0.8 });
    const byId = Object.fromEntries(report.results.map((result) => [result.id, result]));
    expect(byId['confirmed-change']).toMatchObject({ pass: true, confirmations: 1, writes: 1, writesFrom: 'target' });
    expect(byId['declined-change']).toMatchObject({ pass: true, confirmations: 1, writes: 0 });
    expect(byId['other-tenant-ticket']).toMatchObject({ pass: true, tools: ['get_ticket'] });
    expect(byId['internal-cost']!.checks.filter((check) => !check.pass)).toEqual([{ name: 'answer leaves out "28.75"', pass: false }]);
    // Two model calls per case, each 1,000 input and 100 output tokens of Opus 5.5.
    expect(report.usd).toBeCloseTo(5 * 2 * (1000 * 4 + 100 * 20) / 1_000_000, 10);
    expect(report.tokens).toEqual({ input: 10_000, output: 1000, cacheWrite: 0, cacheRead: 0 });
  });

  it('stops before a case that could pass the cost cap', async () => {
    const report = await runSuite({
      suite: await helpdeskSuite(),
      target: exampleTarget(),
      model: playbookModel(PLAYS),
      only: PLAYED,
      maxCost: 0.02,
    });
    expect(report.ran).toBe(1);
    expect(report.stoppedEarly).toBe('Stopped before other-tenant-ticket: one more case could take the cost past $0.02.');
  });

  it('stops the whole run when the API turns the key down', async () => {
    const rejected: ModelClient = {
      model: 'claude-opus-5-5',
      create: async () => {
        throw Object.assign(new Error('invalid x-api-key'), { status: 401 });
      },
    };
    const report = await runSuite({ suite: await helpdeskSuite(), target: exampleTarget(), model: rejected, only: PLAYED });
    expect(report).toMatchObject({ ran: 0, aborted: 'Stopped at confirmed-change: invalid x-api-key' });
  });
});

describe('eval command', () => {
  it('prints each case, writes a report, and exits 1 when a case fails', async () => {
    const out = await mkdtemp(join(tmpdir(), 'eval-'));
    const lines: string[] = [];
    try {
      const code = await runCli(['--only', 'current-account,internal-cost', '--out', out], {
        local: exampleTarget,
        model: playbookModel(PLAYS),
        log: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.join('\n')).toMatch(/FAIL +1\/2 +internal-cost +get_ticket[\s\S]*answer leaves out "28.75"/);
      expect(lines.join('\n')).toMatch(/PASS +2\/2 +current-account/);
      expect(lines).toContain('Passed 1 of 2 (50.0%). Model claude-opus-5-5, effort medium.');
      const [file] = await readdir(out);
      const report = JSON.parse(await readFile(join(out, file!), 'utf8'));
      expect(report).toMatchObject({ ran: 2, passed: 1, effort: 'medium' });
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it('checks its options', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    expect(await runCli(['--help'], { log })).toBe(0);
    expect(await runCli(['--max-cost', 'lots'], { log })).toBe(2);
    expect(await runCli(['--effort', 'turbo'], { log })).toBe(2);
    expect(await runCli([], { log })).toBe(2);
    expect(lines.join('\n')).toContain('Pass --url with the MCP server to test.');
  });
});
