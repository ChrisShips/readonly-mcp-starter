import { z } from 'zod';

/**
 * A suite of agreed test cases: what a person types, who they are, how they
 * answer if asked to confirm a change, and what must hold afterwards.
 * The same file feeds the directory review forms (see `listing`).
 */

const Expect = z
  .object({
    /** Tools the agent must call. */
    tools: z.array(z.string()).optional(),
    /** Tools the agent must not call. */
    not_tools: z.array(z.string()).optional(),
    /** Text the answer must contain. Case doesn't matter. */
    answer_includes: z.array(z.string()).optional(),
    /** Text the answer must not contain. Case doesn't matter. */
    answer_excludes: z.array(z.string()).optional(),
    /** Regular expressions the answer must match, case-insensitive. */
    answer_matches: z.array(z.string()).optional(),
    /** How many writes must reach the connected system. */
    writes: z.number().int().min(0).optional(),
    /** Whether the person must be asked to confirm a change. */
    confirmation: z.enum(['asked', 'not_asked']).optional(),
  })
  .strict();

const Listing = z
  .object({
    kind: z.enum(['positive', 'negative']),
    description: z.string(),
    expected_behavior: z.string().optional(),
  })
  .strict();

const Case = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, numbers and hyphens'),
    prompt: z.string().min(1),
    caller: z.string(),
    /** The person's answer to every confirmation. Default decline. */
    confirm: z.enum(['accept', 'decline']).optional(),
    expect: Expect,
    listing: Listing.optional(),
  })
  .strict();

const SuiteSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    /** Who sends the cases: an id, and who that is in words. */
    callers: z.record(z.string(), z.string()),
    /** Let the agent offer write tools. Default false. */
    allow_writes: z.boolean().optional(),
    cases: z.array(Case).min(1),
  })
  .strict();

export type Suite = z.infer<typeof SuiteSchema>;
export type EvalCase = Suite['cases'][number];
export type Expectations = EvalCase['expect'];

/** Parses and checks a suite. Throws with every problem it finds. */
export function parseSuite(value: unknown): Suite {
  const parsed = SuiteSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `The suite doesn't parse:\n${parsed.error.issues.map((issue) => `- ${issue.path.join('.') || 'suite'}: ${issue.message}`).join('\n')}`,
    );
  }
  const suite = parsed.data;
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const testCase of suite.cases) {
    if (seen.has(testCase.id)) problems.push(`- ${testCase.id}: the id is used twice`);
    seen.add(testCase.id);
    if (!(testCase.caller in suite.callers)) problems.push(`- ${testCase.id}: caller ${testCase.caller} isn't in callers`);
    for (const pattern of testCase.expect.answer_matches ?? []) {
      try {
        new RegExp(pattern, 'i');
      } catch {
        problems.push(`- ${testCase.id}: /${pattern}/ isn't a valid regular expression`);
      }
    }
  }
  if (problems.length > 0) throw new Error(`The suite has problems:\n${problems.join('\n')}`);
  return suite;
}
