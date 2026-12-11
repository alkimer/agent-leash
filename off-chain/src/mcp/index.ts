/**
 * C06 — MCP stdio Entrypoint & Exports.
 * Stdout is reserved strictly for MCP JSON-RPC frames; logs go to stderr.
 */

import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server.js';

export { AgentLeashApiClient, type McpApiClientConfig } from './client.js';
export { createMcpServer, type CreateMcpServerOptions } from './server.js';

async function main(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[agent-leash-mcp] stdio server connected');
}

const isDirectExecution =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  main().catch((err) => {
    console.error('[agent-leash-mcp] fatal error:', err);
    process.exit(1);
  });
}
