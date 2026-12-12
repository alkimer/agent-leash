/**
 * C06 — MCP over Streamable HTTP (remote connector), e.g. https://mcp-agentleash.neurentia.tech/mcp
 *
 * Stateless: every POST /mcp builds a fresh MCP server bound to the caller's token:
 *  - `Authorization: Bearer al_cli_…` (TOKEN_CLIENTE) → client orchestrator tools
 *  - `Authorization: Bearer al_msn_…` (TOKEN_MISSION) → mission execution/delegation tools
 *
 * Admin (`al_adm_…`), legacy (`al_own_…` / `al_agt_…`), and missing tokens are refused.
 * Optional header `x-agent-label` is forwarded for operation audit logs.
 *
 * Env: MCP_HTTP_HOST (127.0.0.1), MCP_HTTP_PORT (3102), AGENT_LEASH_API_URL (http://127.0.0.1:3101/api)
 */

import { createHash } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer, type McpTokenKind } from './server.js';

const CLIENT_TOKEN_RE = /^al_cli_[A-Za-z0-9_-]{16,}$/;
const MISSION_TOKEN_RE = /^al_msn_[A-Za-z0-9_-]{16,}$/;
const VALIDATION_TTL_MS = 30_000;
const VALIDATION_TIMEOUT_MS = 5_000;
/** Bounded positive cache: never keep more entries than this (AL-24). */
const VALIDATION_CACHE_MAX = 256;

export interface McpHttpOptions {
  apiUrl: string;
  /** Verify the token against the API (`GET /auth/whoami`); injectable for tests. */
  validateToken?: (token: string) => Promise<boolean>;
}

function bearer(req: Request): string | undefined {
  const header = req.header('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
}

function resolveTokenKind(token: string): McpTokenKind | null {
  if (CLIENT_TOKEN_RE.test(token)) return 'client';
  if (MISSION_TOKEN_RE.test(token)) return 'mission';
  return null;
}

function jsonRpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
}

export function createMcpHttpApp(options: McpHttpOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // The cache keys are SHA-256 digests, never the bearer itself, it is bounded in size and it
  // only caches a positive answer for VALIDATION_TTL_MS. The API re-authenticates every action,
  // so a revocation takes effect immediately for the operation itself; only this handshake can
  // lag by at most the TTL (AL-24).
  const cache = new Map<string, { until: number; orgId?: string; missionId?: string }>();
  const cacheKey = (token: string): string => createHash('sha256').update(token).digest('hex');

  const purgeExpired = (now: number): void => {
    for (const [key, entry] of cache) {
      if (entry.until <= now) cache.delete(key);
    }
  };

  const validate = async (
    token: string,
  ): Promise<{ valid: boolean; orgId?: string; missionId?: string }> => {
    if (options.validateToken) {
      return { valid: await options.validateToken(token) };
    }
    const res = await fetch(`${options.apiUrl.replace(/\/+$/, '')}/auth/whoami`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
    });
    if (!res.ok) return { valid: false };
    const body = (await res.json()) as {
      ok?: boolean;
      data?: { kind?: string; orgId?: string; missionId?: string };
    };
    const valid =
      body?.ok === true &&
      (body.data?.kind === 'client' || body.data?.kind === 'mission');
    return {
      valid,
      ...(body.data?.orgId ? { orgId: body.data.orgId } : {}),
      ...(body.data?.missionId ? { missionId: body.data.missionId } : {}),
    };
  };

  const resolveAuth = async (
    token: string,
  ): Promise<{ valid: boolean; orgId?: string; missionId?: string }> => {
    const key = cacheKey(token);
    const now = Date.now();
    const cached = cache.get(key);
    if (cached && cached.until > now) {
      return { valid: true, orgId: cached.orgId, missionId: cached.missionId };
    }
    cache.delete(key);
    const info = await validate(token);
    if (!info.valid) return { valid: false };
    purgeExpired(now);
    if (cache.size >= VALIDATION_CACHE_MAX) {
      // Drop the oldest insertion to keep the cache bounded.
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, {
      until: now + VALIDATION_TTL_MS,
      ...(info.orgId ? { orgId: info.orgId } : {}),
      ...(info.missionId ? { missionId: info.missionId } : {}),
    });
    return info;
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'agent-leash-mcp', transport: 'streamable-http' });
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    const token = bearer(req);
    const tokenKind = token ? resolveTokenKind(token) : null;
    if (!token || !tokenKind) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="agent-leash-mcp"');
      jsonRpcError(
        res,
        401,
        'Client or mission token required: Authorization: Bearer al_cli_… | al_msn_…',
      );
      return;
    }
    try {
      const authInfo = await resolveAuth(token);
      if (!authInfo.valid) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="agent-leash-mcp", error="invalid_token"');
        jsonRpcError(res, 401, 'Invalid, revoked or expired token');
        return;
      }
      const agentLabel = req.header('x-agent-label')?.trim() || undefined;
      const server = createMcpServer({
        apiUrl: options.apiUrl,
        token,
        tokenKind,
        ...(authInfo.orgId ? { orgId: authInfo.orgId } : {}),
        ...(authInfo.missionId ? { missionId: authInfo.missionId } : {}),
        ...(agentLabel ? { agentLabel } : {}),
      });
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
