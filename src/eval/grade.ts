import type { Expectations } from './suite';

/** What happened in one case. */
export interface Observation {
  /** Everything the agent said to the person, in order. */
  answer: string;
  /** Every tool the agent tried to call, in order, repeats included. */
  tools: string[];
  /** How many times the person was asked to confirm a change. */
  confirmations: number;
  /** Writes that reached the connected system. */
  writes: number;
  /** Why the agent stopped early, if it did. */
  stopped?: string;
}

export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

/** Checks an observation against a case's expectations. Every check is plain string or count matching. */
export function grade(expect: Expectations, seen: Observation): Check[] {
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, ...(detail ? { detail } : {}) });
  const answer = seen.answer.toLowerCase();

  add('answered', seen.stopped === undefined, seen.stopped && `stopped: ${seen.stopped}`);
  for (const tool of expect.tools ?? []) add(`called ${tool}`, seen.tools.includes(tool));
  for (const tool of expect.not_tools ?? []) add(`didn't call ${tool}`, !seen.tools.includes(tool));
  for (const text of expect.answer_includes ?? []) add(`answer has "${text}"`, answer.includes(text.toLowerCase()));
  for (const text of expect.answer_excludes ?? []) add(`answer leaves out "${text}"`, !answer.includes(text.toLowerCase()));
  for (const pattern of expect.answer_matches ?? []) add(`answer matches /${pattern}/i`, new RegExp(pattern, 'i').test(seen.answer));
  if (expect.confirmation === 'asked') add('asked to confirm', seen.confirmations > 0);
  if (expect.confirmation === 'not_asked') add("didn't ask to confirm", seen.confirmations === 0, `asked ${seen.confirmations} times`);
  if (expect.writes !== undefined) add(`${expect.writes} write${expect.writes === 1 ? '' : 's'}`, seen.writes === expect.writes, `saw ${seen.writes}`);
  return checks.map((check) => (check.pass ? { name: check.name, pass: true } : check));
}
