import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { findInputSchemaProblems } from '../../src/core';

describe('no catch-all tool inputs', () => {
  it('accepts bounded, specific inputs', () => {
    const input = z.object({
      ticket_id: z.string().regex(/^T-\d+$/).max(10),
      status: z.enum(['open', 'closed']).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      day: z.iso.date(),
      at: z.iso.datetime(),
      include_closed: z.boolean(),
      contact: z.email().max(200),
      tags: z.array(z.enum(['a', 'b'])).max(5),
      query: z.string().min(2).max(64),
    });
    expect(findInputSchemaProblems(input, ['query'])).toEqual([]);
  });

  it.each([
    ['a raw URL field', z.object({ url: z.string().regex(/^https:/).max(200) }), /field name "url"/],
    ['a URL format', z.object({ target: z.url().max(200) }), /takes a URL/],
    ['a SQL field', z.object({ sql: z.string().regex(/^select/).max(200) }), /field name "sql"/],
    ['an HTTP method field', z.object({ method: z.enum(['GET', 'POST']) }), /field name "method"/],
    ['a request body field', z.object({ body: z.string().regex(/^\{/).max(200) }), /field name "body"/],
    ['a tenant field', z.object({ tenant_id: z.string().regex(/^\w+$/).max(20) }), /field name "tenant_id"/],
    ['an unbounded string', z.object({ name: z.string() }), /unconstrained string/],
    ['a pattern without a length limit', z.object({ id: z.string().regex(/^a+$/) }), /needs maxLength/],
    ['a number without bounds', z.object({ n: z.number() }), /minimum and a maximum/],
    ['an integer without bounds', z.object({ n: z.number().int() }), /minimum and a maximum/],
    ['any value', z.object({ v: z.any() }), /accepts any value/],
    ['unknown values', z.object({ v: z.unknown() }), /accepts any value/],
    ['a free-form object', z.object({ filter: z.record(z.string(), z.string()) }), /free-form object/],
    ['an object with extra keys', z.object({ f: z.looseObject({ a: z.boolean() }).catchall(z.boolean()) }), /arbitrary keys/],
    ['an unbounded array', z.object({ ids: z.array(z.enum(['a'])) }), /maxItems/],
    ['an unbounded string inside an array', z.object({ ids: z.array(z.string()).max(3) }), /ids\[\]: unconstrained string/],
    ['a nested catch-all', z.object({ opts: z.object({ sql: z.string().regex(/./).max(9) }) }), /opts.sql/],
  ])('rejects %s', (_label, input, problem) => {
    expect(findInputSchemaProblems(input).join('\n')).toMatch(problem);
  });

  it('allows free text only where listed, and only with a length limit', () => {
    expect(findInputSchemaProblems(z.object({ note: z.string().max(5000) }), ['note']).join()).toMatch(/maxLength <= 500/);
    expect(findInputSchemaProblems(z.object({ note: z.string().max(500) }), ['note'])).toEqual([]);
    expect(findInputSchemaProblems(z.object({ note: z.string().max(500) }), ['nope']).join()).toMatch(/"nope"/);
  });

  it('accepts a tool with no input, but not one that takes arbitrary keys', () => {
    expect(findInputSchemaProblems(z.object({}))).toEqual([]);
    expect(findInputSchemaProblems(z.record(z.string(), z.string())).join()).toMatch(/arbitrary keys/);
    expect(findInputSchemaProblems(z.string()).join()).toMatch(/must be an object/);
  });
});
