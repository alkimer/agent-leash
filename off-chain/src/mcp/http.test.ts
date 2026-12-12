import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpHttpApp } from './http.js';

const GOOD_MISSION = 'al_msn_' + 'a'.repeat(32);
const GOOD_CLIENT = 'al_cli_' + 'c'.repeat(32);
const REVOKED_MISSION = 'al_msn_' + 'b'.repeat(32);

describe('C06 MCP over Streamable HTTP (remote connector)', () => {
  let url: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const app = createMcpHttpApp({
      apiUrl: 'http://127.0.0.1:9/unused',
      validateToken: async (token) => token === GOOD_MISSION || token === GOOD_CLIENT,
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

  it('refuses requests without a valid client/mission token, legacy tokens, admin tokens, or revoked ones', async () => {
    expect((await post()).status).toBe(401);
    expect((await post('al_adm_' + 'c'.repeat(48))).status).toBe(401);
    expect((await post('al_own_' + 'd'.repeat(32))).status).toBe(401);
    expect((await post('al_agt_' + 'e'.repeat(32))).status).toBe(401);
    expect((await post(REVOKED_MISSION)).status).toBe(401);
    expect((await fetch(`${url}/mcp`, { method: 'GET' })).status).toBe(405);
  });

  // Catalogue aligned with the REST authorization matrix (ADR-003 + decision 6 of 12/12/2026):
  // a mission token reads its own subtree, pays, delegates and may close ITS OWN mission
  // (ADR-003 §2.1 — REST binds the close target to the token identity). Client/admin tools and
  // the disabled features (`purchase_service`, `consolidate_treasury`) are never offered.
  it('serves mission tools to a TOKEN_MISSION client and excludes client/admin tools', async () => {
    const client = new Client({ name: 'test-mission-agent', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${GOOD_MISSION}` } },
      }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('get_missions');
    expect(tools).toContain('get_mission');
    expect(tools).toContain('pay');
    expect(tools).toContain('delegate_budget');
    expect(tools).toContain('close_mission');
    expect(tools).toContain('get_operation');
    expect(tools).toContain('list_operations');
    expect(tools).toContain('list_providers');
    // Never exposed to mission tokens
    for (const forbidden of [
      'create_mission',
      'revoke_mission_token',
      'rotate_mission_token',
      'get_balance',
      'consolidate_treasury',
      'purchase_service',
      'sign_arbitrary_tx',
    ]) {
      expect(tools).not.toContain(forbidden);
    }
    await client.close();
  });

  it('serves client orchestrator tools (including delegate_budget and pay) to a TOKEN_CLIENTE client', async () => {
    const client = new Client({ name: 'test-client-orchestrator', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${GOOD_CLIENT}` } },
      }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('create_mission');
    expect(tools).toContain('list_missions');
    expect(tools).toContain('get_mission');
    expect(tools).toContain('get_exposure');
    expect(tools).toContain('delegate_budget');
    expect(tools).toContain('pay');
    expect(tools).toContain('close_mission');
    expect(tools).toContain('revoke_mission_token');
    expect(tools).toContain('rotate_mission_token');
    expect(tools).toContain('get_balance');
    expect(tools).toContain('list_operations');
    expect(tools).toContain('list_providers');
    // Disabled for this delivery (decision 6 of 12/12/2026): never advertised as operative.
    expect(tools).not.toContain('consolidate_treasury');
    expect(tools).not.toContain('purchase_service');
    expect(tools).not.toContain('sign_arbitrary_tx');
    await client.close();
  });
});
