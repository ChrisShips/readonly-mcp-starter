import { createAgent, type AgentOptions, type CallRecord } from '../agent/agent';
import type { ModelClient, ToolHost, Usage } from '../agent/types';
import { grade, type Check } from './grade';
import { PRICES_AS_OF, costOf, totalTokens } from './pricing';
import type { EvalCase, Suite } from './suite';

/** What the cases run against. */
export interface EvalTarget {
  /** Puts the data back the way it was. Runs before each case. */
  reset?(): Promise<void>;
  /** A tool host that acts as this caller, with the caller's own credentials. */
  connect(caller: string): Promise<ToolHost>;
  /** Writes that reached the connected system since the last reset, if the target can tell. */
  writes?(): Promise<number>;
}

export interface RunOptions {
  suite: Suite;
  target: EvalTarget;
  model: ModelClient;
  /** Stop before a case that could take the total past this many US dollars. Default 2. */
  maxCost?: number;
  /** Run only these case ids. */
  only?: readonly string[];
  /** Passed on to the agent, such as productName or maxSteps. */
  agent?: Partial<Pick<AgentOptions, 'productName' | 'system' | 'maxSteps' | 'maxToolCalls' | 'now'>>;
  /** Called after each case, for progress output. */
  onCase?: (result: CaseResult, done: number, total: number) => void;
}

export interface CaseResult {
  id: string;
  caller: string;
  pass: boolean;
  checks: Check[];
  /** Each tool the agent tried, once, in the order it first tried them. */
  tools: string[];
  /** Every call, with its input and what became of it. */
  calls: CallRecord[];
  confirmations: number;
  writes: number;
  /** Where the write count came from: the connected system, or the agent's own successful write calls. */
  writesFrom: 'target' | 'calls';
  answer: string;
  /** done, stopped: reason, or error. */
  status: string;
  error?: string;
  usage: Usage[];
  usd: number;
  ms: number;
}

export interface Report {
  suite: string;
  model: string;
  started: string;
  finished: string;
  /** Cases picked for this run. */
  cases: number;
  ran: number;
  passed: number;
  /** passed / ran, from 0 to 1. */
  passRate: number;
  /** What the cases that ran cost. A case cut off by an API error isn't counted. */
  usd: number;
  pricesAsOf: string;
  /** Models with no price in the table, so the cost leaves them out. */
  unpriced: string[];
  tokens: { input: number; output: number; cacheWrite: number; cacheRead: number };
  /** Set when the run stopped before the last case. */
  stoppedEarly?: string;
  /** Set when an error stopped the whole run, such as a rejected API key. */
  aborted?: string;
  results: CaseResult[];
}

const MAX_CONFIRMATIONS = 10;

/** Runs the cases one after another and grades each one. */
export async function runSuite(options: RunOptions): Promise<Report> {
  const { suite, target, model } = options;
  const maxCost = options.maxCost ?? 2;
  const only = options.only;
  if (only) {
    const unknown = only.filter((id) => !suite.cases.some((testCase) => testCase.id === id));
    if (unknown.length > 0) throw new Error(`No such case: ${unknown.join(', ')}`);
  }
  const cases = only ? suite.cases.filter((testCase) => only.includes(testCase.id)) : suite.cases;
  const started = new Date().toISOString();
  const results: CaseResult[] = [];
  let spent = 0;
  let priciest = 0;
  let stoppedEarly: string | undefined;
  let aborted: string | undefined;

  for (const testCase of cases) {
    if (results.length > 0 && spent + priciest > maxCost) {
      stoppedEarly = `Stopped before ${testCase.id}: one more case could take the cost past $${maxCost.toFixed(2)}.`;
      break;
    }
    let result: CaseResult;
    try {
      result = await runCase(testCase, options);
    } catch (error) {
      aborted = `Stopped at ${testCase.id}: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    results.push(result);
    spent += result.usd;
    priciest = Math.max(priciest, result.usd);
    options.onCase?.(result, results.length, cases.length);
  }

  const usage = results.flatMap((result) => result.usage);
  const cost = costOf(usage);
  const passed = results.filter((result) => result.pass).length;
  return {
    suite: suite.name,
    model: model.model,
    started,
    finished: new Date().toISOString(),
    cases: cases.length,
    ran: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    usd: cost.usd,
    pricesAsOf: PRICES_AS_OF,
    unpriced: cost.unpriced,
    tokens: totalTokens(usage),
    ...(stoppedEarly ? { stoppedEarly } : {}),
    ...(aborted ? { aborted } : {}),
    results,
  };
}

/**
 * Runs one case. Throws only for problems that would sink every case, such
 * as a target that won't connect or an API that refuses the key.
 */
async function runCase(testCase: EvalCase, options: RunOptions): Promise<CaseResult> {
  const { suite, target, model } = options;
  const started = Date.now();
  await target.reset?.();
  const host = await target.connect(testCase.caller);
  const texts: string[] = [];
  const calls: CallRecord[] = [];
  const usage: Usage[] = [];
  let confirmations = 0;
  let status = 'error';
  let error: string | undefined;
  try {
    const agent = createAgent({
      ...options.agent,
      model,
      host,
      owner: testCase.caller,
      allowWrites: suite.allow_writes === true,
    });
    let reply = await agent.send(undefined, testCase.prompt);
    for (;;) {
      texts.push(reply.text);
      calls.push(...reply.calls);
      usage.push(...reply.usage);
      if (reply.status !== 'confirm') {
        status = reply.status === 'done' ? 'done' : `stopped: ${reply.reason}`;
        break;
      }
      confirmations += 1;
      if (confirmations > MAX_CONFIRMATIONS) {
        status = 'stopped: too many confirmations';
        break;
      }
      reply = await agent.answer(reply.state, testCase.confirm === 'accept');
    }
  } catch (caught) {
    if (isApiFailure(caught)) throw caught;
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    await host.close?.();
  }

  const writesFrom = target.writes ? 'target' : 'calls';
  const writes = target.writes
    ? await target.writes()
    : calls.filter((call) => !call.readOnly && call.outcome === 'ok').length;
  const answer = texts.filter(Boolean).join('\n\n');
  const checks: Check[] = error
    ? [{ name: 'ran', pass: false, detail: error }]
    : grade(testCase.expect, {
        answer,
        tools: calls.map((call) => call.tool),
        confirmations,
        writes,
        ...(status === 'done' ? {} : { stopped: status.replace(/^stopped: /, '') }),
      });
  return {
    id: testCase.id,
    caller: testCase.caller,
    pass: checks.every((check) => check.pass),
    checks,
    tools: [...new Set(calls.map((call) => call.tool))],
    calls,
    confirmations,
    writes,
    writesFrom,
    answer,
    status,
    ...(error ? { error } : {}),
    usage,
    usd: costOf(usage).usd,
    ms: Date.now() - started,
  };
}

/** An HTTP error from the model's API, after the SDK's own retries. It would fail every case the same way. */
function isApiFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && typeof (error as { status?: unknown }).status === 'number';
}
