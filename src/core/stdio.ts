import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

/**
 * stdio entry for local clients such as Claude Desktop. Node only, so it's
 * kept out of index.ts and the Workers bundle.
 *
 * Log with console.error: stdout carries the protocol.
 */
export function runStdio(buildServer: () => McpServer): void {
  const handle = serveStdio(() => buildServer());
  const stop = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
