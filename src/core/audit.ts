/**
 * One JSON line per event. On Workers, console.log lands in Workers Logs and
 * `wrangler tail`. On stdio it must go to stderr, because stdout carries the
 * protocol; Claude Desktop keeps stderr in its MCP server log.
 *
 * Events carry ids, tool names, outcomes, and upstream paths. They never carry
 * keys, tokens, request bodies, or the data tools return.
 */
export type AuditEvent = { event: string } & Record<string, unknown>;

export type AuditSink = (event: AuditEvent) => void;

export function jsonLineSink(write: (line: string) => void): AuditSink {
  return (event) => write(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

/** Short random id that ties a tool error the model sees to its audit line. */
export function newRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
