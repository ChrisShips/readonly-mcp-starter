import * as z from 'zod';

/**
 * The "no catch-all tools" rule, as code. Every tool's input schema is checked
 * when the tool is defined, so a tool that takes a raw URL, a SQL string, an
 * HTTP method, a tenant id, or an unbounded value fails at startup and in tests.
 *
 * Free text is allowed only for fields the tool lists in `freeText` (a search
 * term, a note), and those still need a length limit.
 */

const BANNED_NAMES =
  /^(url|uri|href|link|endpoint|host|hostname|domain|path|method|verb|headers?|body|payload|raw|sql|graphql|gql|command|cmd|shell|script|code|expression|expr|eval|template|tenant|tenant_?id|org|org_?id|organization_?id)$/i;

const ALLOWED_FORMATS = new Set(['date', 'date-time', 'email']);
const MAX_STRING = 1000;
const MAX_FREE_TEXT = 500;
const MAX_ITEMS = 100;

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  format?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

export function findInputSchemaProblems(input: z.ZodType, freeText: readonly string[] = []): string[] {
  const schema = z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  const problems: string[] = [];
  const allowedFreeText = new Set(freeText);
  if (schema.type !== 'object') return ['input must be an object'];
  const fields = schema.properties ?? {};
  if (Object.keys(fields).length === 0) {
    // A tool with no input is fine; one that takes arbitrary keys is not.
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      problems.push('input: accepts arbitrary keys');
    }
  } else {
    walk(schema, '', problems, allowedFreeText);
  }
  for (const field of allowedFreeText) {
    if (!(field in fields)) problems.push(`freeText lists "${field}", which isn't an input field`);
  }
  return problems;
}

function walk(schema: JsonSchema, at: string, problems: string[], freeText: ReadonlySet<string>): void {
  const label = at || 'input';
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
    walk(branch, at, problems, freeText);
  }
  if (schema.anyOf || schema.oneOf || schema.allOf) return;
  if (schema.enum !== undefined || schema.const !== undefined) return;

  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length === 0) {
    problems.push(`${label}: accepts any value`);
    return;
  }
  for (const type of types) {
    switch (type) {
      case 'object': {
        if (!schema.properties || Object.keys(schema.properties).length === 0) {
          problems.push(`${label}: free-form object`);
          break;
        }
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          problems.push(`${label}: accepts arbitrary keys`);
        }
        for (const [name, child] of Object.entries(schema.properties)) {
          const childAt = at ? `${at}.${name}` : name;
          if (BANNED_NAMES.test(name)) {
            problems.push(`${childAt}: field name "${name}" suggests a catch-all or tenant input`);
          }
          walk(child, childAt, problems, freeText);
        }
        break;
      }
      case 'string': {
        if (schema.format === 'uri' || schema.format === 'url') {
          problems.push(`${label}: takes a URL`);
          break;
        }
        if (freeText.has(at)) {
          if (schema.maxLength === undefined || schema.maxLength > MAX_FREE_TEXT) {
            problems.push(`${label}: free text needs maxLength <= ${MAX_FREE_TEXT}`);
          }
        } else if (schema.format === 'date' || schema.format === 'date-time') {
          // Dates are bounded by their format.
        } else if (schema.pattern === undefined && !(schema.format && ALLOWED_FORMATS.has(schema.format))) {
          problems.push(`${label}: unconstrained string (add an enum, a pattern, or list it in freeText)`);
        } else if (schema.maxLength === undefined || schema.maxLength > MAX_STRING) {
          problems.push(`${label}: needs maxLength <= ${MAX_STRING}`);
        }
        break;
      }
      case 'number':
      case 'integer': {
        // zod gives every .int() the safe-integer range, which is no real bound.
        const bounded = (value: number | undefined) => value !== undefined && Math.abs(value) < Number.MAX_SAFE_INTEGER;
        const hasMin = bounded(schema.minimum) || bounded(schema.exclusiveMinimum);
        const hasMax = bounded(schema.maximum) || bounded(schema.exclusiveMaximum);
        if (!hasMin || !hasMax) problems.push(`${label}: numbers need a minimum and a maximum`);
        break;
      }
      case 'array': {
        if (schema.maxItems === undefined || schema.maxItems > MAX_ITEMS) {
          problems.push(`${label}: arrays need maxItems <= ${MAX_ITEMS}`);
        }
        if (schema.items) walk(schema.items, `${at}[]`, problems, freeText);
        else problems.push(`${label}: array of anything`);
        break;
      }
      case 'boolean':
      case 'null':
        break;
      default:
        problems.push(`${label}: unsupported type ${type}`);
    }
  }
}
