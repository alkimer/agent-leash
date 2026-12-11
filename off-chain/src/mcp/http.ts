/**
 * C06 — MCP over Streamable HTTP (remote connector), e.g. https://mcp-agentleash.neurentia.tech/mcp
 *
 * Stateless: every POST /mcp builds a fresh MCP server bound to the caller's own agent token
 * (`Authorization: Bearer al_agt_…`). The token is forwarded as-is to the REST API, which already
 * restricts an agent to its own missions (pay/delegate/read). Only agent tokens are accepted:
 * owner and admin tokens are refused, so this endpoint can never act as admin.
 *
 * Env: MCP_HTTP_HOST (127.0.0.1), MCP_HTTP_PORT (3102), AGENT_LEASH_API_URL (http://127.0.0.1:3101/api)
 */

import express, { type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './server.js';

const AGENT_TOKEN_RE = /^al_agt_[A-Za-z0-9_-]{16,}$/;
const VALIDATION_TTL_MS = 60_000;

export interface McpHttpOptions {
  apiUrl: string;
  /** Verify the token against the API (GET /missions); injectable for tests. */
  validateToken?: (token: string) => Promise<boolean>;
}

function bearer(req: Request): string | undefined {
  const header = req.header('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
}

function jsonRpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
}

export function createMcpHttpApp(options: McpHttpOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const cache = new Map<string, number>();
  const validate =
    options.validateToken ??
    (async (token: string) => {
      const res = await fetch(`${options.apiUrl.replace(/\/+$/, '')}/missions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return res.ok;
    });

  const isValid = async (token: string): Promise<boolean> => {
    const until = cache.get(token);
    if (until && until > Date.now()) return true;
    const valid = await validate(token);
    if (valid) cache.set(token, Date.now() + VALIDATION_TTL_MS);
    else cache.delete(token);
    return valid;
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'agent-leash-mcp', transport: 'streamable-http' });
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    const token = bearer(req);
    if (!token || !AGENT_TOKEN_RE.test(token)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="agent-leash-mcp"');
      jsonRpcError(res, 401, 'Agent token required: Authorization: Bearer al_agt_…');
      return;
    }
    try {
      if (!(await isValid(token))) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="agent-leash-mcp", error="invalid_token"');
        jsonRpcError(res, 401, 'Invalid, revoked or archived agent token');
        return;
      }
      const server = createMcpServer({ apiUrl: options.apiUrl, agentToken: token });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[agent-leash-mcp-http] request failed:', error instanceof Error ? error.message : error);
      if (!res.headersSent) jsonRpcError(res, 500, 'Internal error');
    }
  });

  // Stateless server: no SSE stream and no sessions to delete.
  app.all('/mcp', (_req, res) => {
    res.setHeader('Allow', 'POST');
    jsonRpcError(res, 405, 'Method not allowed (stateless MCP: use POST)');
  });

  return app;
}

async function main(): Promise<void> {
  const host = process.env.MCP_HTTP_HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.MCP_HTTP_PORT ?? '3102', 10);
  const apiUrl = process.env.AGENT_LEASH_API_URL?.trim() || 'http://127.0.0.1:3101/api';
  const app = createMcpHttpApp({ apiUrl });
  app.listen(port, host, () => {
    console.error(`[agent-leash-mcp-http] listening on http://${host}:${port}/mcp (api ${apiUrl})`);
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    console.error('[agent-leash-mcp-http] fatal error:', err);
    process.exit(1);
  });
}
