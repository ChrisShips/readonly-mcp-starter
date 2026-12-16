import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MODEL, claudeModel, type Effort } from '../agent/claude';
import { connectMcp } from '../agent/mcp';
import type { ModelClient } from '../agent/types';
import { runSuite, type CaseResult, type EvalTarget, type Report } from './run';
import { parseSuite } from './suite';

const HELP = `Runs the agreed test cases through the agent and reports the pass rate and the cost.

  npm run eval -- [options]

  --suite <file>      the cases (default evals/helpdesk.json)
  --url <url>         run against this MCP server. Each caller's token comes
                      from EVAL_TOKEN_<CALLER>, such as EVAL_TOKEN_ALPHA_VIEWER.
                      Leave it out to run against the example in this process.
  --agent-confirms    the server doesn't confirm writes itself, so the agent asks
  --model <id>        default ${DEFAULT_MODEL}
  --effort <level>    low, medium, high, xhigh or max (default medium)
  --max-cost <usd>    stop before a case that could take the total past this (default 2)
  --only <ids>        comma-separated case ids
  --out <dir>         where the JSON report goes (default eval-results)

Calls to Claude are billed to the account the Anthropic SDK finds: the sign-in
from \`ant auth login\`, or ANTHROPIC_API_KEY.`;

export interface CliDeps {
  /** The target to use when there's no --url, such as the example in this process. */
  local?: () => EvalTarget | Promise<EvalTarget>;
  /** For tests: a model to use instead of Claude. */
  model?: ModelClient;
  log?: (line: string) => void;
}

/** Returns the exit code: 0 when every case passed, 1 when some failed, 2 when the run couldn't finish. */
export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        suite: { type: 'string', default: 'evals/helpdesk.json' },
        url: { type: 'string' },
        'agent-confirms': { type: 'boolean', default: false },
        model: { type: 'string', default: DEFAULT_MODEL },
        effort: { type: 'string', default: 'medium' },
        'max-cost': { type: 'string', default: '2' },
        only: { type: 'string' },
        out: { type: 'string', default: 'eval-results' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }).values;
  } catch (error) {
    log(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  if (args.help) {
    log(HELP);
    return 0;
  }
  const maxCost = Number(args['max-cost']);
  const effort = args.effort as Effort;
  if (!Number.isFinite(maxCost) || maxCost <= 0) return usage(log, '--max-cost must be a positive number of US dollars');
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return usage(log, '--effort must be low, medium, high, xhigh or max');

  const suite = parseSuite(JSON.parse(await readFile(args.suite, 'utf8')));
  let target: EvalTarget;
  if (args.url) {
    target = remoteTarget(args.url, { serverConfirmsWrites: !args['agent-confirms'] });
  } else if (deps.local) {
    target = await deps.local();
  } else {
    return usage(log, 'Pass --url with the MCP server to test.');
  }
  const model = deps.model ?? claudeModel({ model: args.model, effort });
  const only = args.only?.split(',').map((id) => id.trim()).filter(Boolean);

  log(`${suite.name}: ${only?.length ?? suite.cases.length} cases on ${model.model}, effort ${effort}, cost cap $${maxCost.toFixed(2)}`);
  const report = await runSuite({
    suite,
    target,
    model,
    maxCost,
    ...(only ? { only } : {}),
    onCase: (result, done, total) => log(line(result, done, total)),
  });

  await mkdir(args.out, { recursive: true });
  const file = join(args.out, `${report.started.replace(/[:.]/g, '-')}-${suite.name}.json`);
  await writeFile(file, `${JSON.stringify({ ...report, effort }, null, 2)}\n`);
  log('');
  for (const text of summary(report, effort)) log(text);
  log(`Report: ${file}`);
  if (report.aborted) return 2;
  return report.passed === report.cases ? 0 : 1;
}

function usage(log: (line: string) => void, problem: string): number {
  log(`${problem}\n\n${HELP}`);
  return 2;
}

/** Each caller's token comes from EVAL_TOKEN_<CALLER>. The target can't reset data or count writes at the source. */
export function remoteTarget(url: string, options: { serverConfirmsWrites: boolean }): EvalTarget {
  return {
    async connect(caller) {
      const name = `EVAL_TOKEN_${caller.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      const token = process.env[name];
      if (!token) throw new Error(`Set ${name} to the MCP API key or access token for ${caller}.`);
      return connectMcp({ url, token, serverConfirmsWrites: options.serverConfirmsWrites, clientName: 'eval' });
    },
  };
}

function line(result: CaseResult, done: number, total: number): string {
  const head = `${result.pass ? 'PASS' : 'FAIL'}  ${String(done).padStart(String(total).length)}/${total}  ${result.id}`;
  const facts = `${result.tools.join(', ') || 'no tools'}  ${(result.ms / 1000).toFixed(1)} s  $${result.usd.toFixed(3)}`;
  const failed = result.checks.filter((check) => !check.pass).map((check) => `      ${check.name}${check.detail ? ` (${check.detail})` : ''}`);
  return [`${head}  ${facts}`, ...failed].join('\n');
}

export function summary(report: Report, effort?: string): string[] {
  const rate = `${(report.passRate * 100).toFixed(1)}%`;
  const lines = [
    `Passed ${report.passed} of ${report.ran} (${rate}). Model ${report.model}${effort ? `, effort ${effort}` : ''}.`,
    `Cost $${report.usd.toFixed(2)} at list prices as of ${report.pricesAsOf}: ` +
      `${report.tokens.input} input, ${report.tokens.cacheWrite} cache write, ${report.tokens.cacheRead} cache read, ${report.tokens.output} output tokens.`,
  ];
  if (report.unpriced.length > 0) lines.push(`No price for ${report.unpriced.join(', ')}, so the cost leaves those tokens out.`);
  if (report.ran < report.cases) lines.push(`Ran ${report.ran} of ${report.cases} cases.`);
  if (report.stoppedEarly) lines.push(report.stoppedEarly);
  if (report.aborted) lines.push(report.aborted);
  return lines;
}
