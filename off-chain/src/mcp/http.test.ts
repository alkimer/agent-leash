import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpHttpApp } from './http.js';

const GOOD = 'al_agt_' + 'a'.repeat(32);
const REVOKED = 'al_agt_' + 'b'.repeat(32);

describe('C06 MCP over Streamable HTTP (remote connector)', () => {
  let url: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const app = createMcpHttpApp({
      apiUrl: 'http://127.0.0.1:9/unused',
      validateToken: async (token) => token === GOOD,
    });
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        close = () => new Promise<void>((r) => server.close(() => r()));
        resolve();
      });
    });
  });

  afterAll(async () => {
    await close();
  });

  const post = (token?: string) =>
    fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  it('refuses requests without an agent token, with admin/owner tokens, or revoked ones', async () => {
    expect((await post()).status).toBe(401);
    expect((await post('al_adm_' + 'c'.repeat(48))).status).toBe(401);
    expect((await post('al_own_' + 'd'.repeat(32))).status).toBe(401);
    expect((await post(REVOKED)).status).toBe(401);
    expect((await fetch(`${url}/mcp`, { method: 'GET' })).status).toBe(405);
  });

  it('serves the agent tools to a real MCP client with a valid agent token', async () => {
    const client = new Client({ name: 'test-agent', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${GOOD}` } },
      }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('get_missions');
    expect(tools).toContain('pay');
    // Never exposed to agents
    for (const forbidden of ['create_root', 'close', 'sign_arbitrary_tx']) {
      expect(tools).not.toContain(forbidden);
    }
    await client.close();
  });
});
