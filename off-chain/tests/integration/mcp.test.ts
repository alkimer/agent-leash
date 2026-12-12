import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  TEST_DISTRIBUTOR,
  registerTestActorFixtures,
} from '../../src/chain/index.js';
import { DEFAULT_FUTURE_EXPIRY_MS, TEST_ACTORS } from '../../src/cli/fixtures.js';
import type { MissionView, Operation, Result } from '../../src/shared/index.js';
import { SqliteMissionStore } from '../../src/storage/index.js';

function parseToolJson<T>(res: { content: Array<{ type: string; text?: string }> }): Result<T> {
  const first = res.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('Expected text content from MCP tool');
  }
  return JSON.parse(first.text) as Result<T>;
}

describe('Integration: C06 MCP stdio Server + Agent-Leash API', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let mcpClient: Client;
  let transport: StdioClientTransport;
  let rootMissionId = '';

  beforeAll(async () => {
    const chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });
    chain.seedAddressUtxo(TEST_ACTORS.O.address, '200000000000');
    chain.seedAddressUtxo(TEST_DISTRIBUTOR.address, '500000000000');
    for (let i = 0; i < 8; i += 1) {
      chain.seedAddressUtxo(TEST_ACTORS.S0.address, '50000000000');
    }

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);

    store = new SqliteMissionStore(':memory:');
    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain,
      store,
      registry,
    });

    await new Promise<void>((resolvePromise) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () => new Promise((res) => server.close(() => res()));
        resolvePromise();
      });
    });

    // Seed a 100 tADA root mission via REST API (owner-initiated)
    const rootRes = await fetch(`${baseUrl}/api/missions/root`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: randomUUID(),
        ownerAddress: TEST_ACTORS.O.address,
        agentId: 'A',
        amount: '100000000',
        policy: {
          maxPayment: '10000000',
          recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
          expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
          mayDelegate: true,
          maxDepth: 3,
        },
      }),
    });
    const rootJson = (await rootRes.json()) as {
      ok: boolean;
      data: { mission: MissionView };
    };
    rootMissionId = rootJson.data.mission.id;

    // Connect real MCP Client over StdioClientTransport spawning src/mcp/index.ts
    const offChainDir = resolve(import.meta.dirname, '../..');
    transport = new StdioClientTransport({
      command: resolve(offChainDir, 'node_modules/.bin/tsx'),
      args: [resolve(offChainDir, 'src/mcp/index.ts')],
      env: {
        ...process.env,
        AGENT_LEASH_API_URL: `${baseUrl}/api`,
        X402_ENABLED: 'false',
      },
    });
    mcpClient = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    await mcpClient.connect(transport);
  });

  afterAll(async () => {
    await mcpClient?.close();
    if (closeServer) await closeServer();
    store?.close();
  });

  it('lists allowed MCP tools and excludes owner/admin tools', async () => {
    const listed = await mcpClient.listTools();
    const names = listed.tools.map((t) => t.name);

    expect(names).toContain('get_missions');
    expect(names).toContain('get_mission');
    expect(names).toContain('get_exposure');
    expect(names).toContain('delegate_budget');
    expect(names).toContain('pay');
    expect(names).toContain('get_operation');

    // ADR-003 §2.1 (amends ADR-002 §2.1/§2.4): the mission toolset includes `close_mission`,
    // bound by REST to the caller's own mission (self-close = agent autonomy).
    expect(names).toContain('close_mission');
    // Decision 6 of 12/12/2026: `purchase_service` (x402) and `consolidate_treasury` stay hidden
    // while they are disabled, so they cannot look operative to an agent.
    expect(names).not.toContain('purchase_service');
    expect(names).not.toContain('consolidate_treasury');
    expect(names).not.toContain('create_mission');
    expect(names).not.toContain('create_root');
    expect(names).not.toContain('close');
    expect(names).not.toContain('sign_arbitrary_tx');
  });

  it('queries missions, delegates budget, pays with private description, and inspects operation', async () => {
    const listRes = await mcpClient.callTool({
      name: 'get_missions',
      arguments: { rootId: rootMissionId },
    });
    const listParsed = parseToolJson<{ missions: MissionView[] }>(
      listRes as { content: Array<{ type: string; text?: string }> },
    );
    expect(listParsed.ok).toBe(true);
    if (!listParsed.ok) return;
    expect(listParsed.data.missions).toHaveLength(1);

    const delegateRes = await mcpClient.callTool({
      name: 'delegate_budget',
      arguments: {
        missionId: rootMissionId,
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: '30000000',
            policy: {
              maxPayment: '8000000',
              recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: true,
            },
          },
          {
            agentId: 'C',
            amount: '20000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    const delegateParsed = parseToolJson<Operation>(
      delegateRes as { content: Array<{ type: string; text?: string }> },
    );
    expect(delegateParsed.ok).toBe(true);
    if (!delegateParsed.ok) return;
    expect(delegateParsed.data.childIds).toHaveLength(2);
    const childBId = delegateParsed.data.childIds![0]!;

    const payOpId = randomUUID();
    const payRes = await mcpClient.callTool({
      name: 'pay',
      arguments: {
        missionId: childBId,
        operationId: payOpId,
        recipient: TEST_ACTORS.V2.address,
        amount: '3000000',
        details: {
          description: 'Compra de datos satelitales',
          category: 'Data',
        },
      },
    });
    const payParsed = parseToolJson<Operation>(
      payRes as { content: Array<{ type: string; text?: string }> },
    );
    expect(payParsed.ok).toBe(true);
    if (!payParsed.ok) return;
    expect(payParsed.data.paymentState).toBe('CONFIRMED');
    expect(payParsed.data.publicationState).toBe('NOT_REQUESTED');

    const opRes = await mcpClient.callTool({
      name: 'get_operation',
      arguments: { operationId: payOpId },
    });
    const opParsed = parseToolJson<Operation>(
      opRes as { content: Array<{ type: string; text?: string }> },
    );
    expect(opParsed.ok).toBe(true);
    if (!opParsed.ok) return;
    expect(opParsed.data.details?.description).toBe('Compra de datos satelitales');
  });

  it('returns structured isError on cap violation and does not expose the disabled x402 purchase tool', async () => {
    const badPay = await mcpClient.callTool({
      name: 'pay',
      arguments: {
        missionId: rootMissionId,
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: '50000000',
      },
    });
    expect(badPay.isError).toBe(true);
    const badParsed = parseToolJson<unknown>(
      badPay as { content: Array<{ type: string; text?: string }> },
    );
    expect(badParsed.ok).toBe(false);
    if (!badParsed.ok) {
      expect(badParsed.error.code).toBe('MAX_PAYMENT_EXCEEDED');
    }

    // Decision 6 of 12/12/2026: x402 is out of scope for this delivery, so the tool is not
    // registered at all — calling it is a protocol error ("not found"), not a business answer
    // that could be mistaken for a feature waiting to be enabled.
    const x402Res = await mcpClient.callTool({
      name: 'purchase_service',
      arguments: {
        missionId: rootMissionId,
        operationId: randomUUID(),
        serviceId: 'hello',
        maxAmount: '5000000',
        input: { name: 'Ada' },
      },
    });
    expect(x402Res.isError).toBe(true);
    const x402Text = (x402Res as { content: Array<{ type: string; text?: string }> }).content[0]
      ?.text;
    expect(x402Text).toMatch(/purchase_service not found/);
  });

  it('supports end-to-end TOKEN_CLIENTE -> create_mission -> TOKEN_MISSION -> pay/delegate_budget over stdio', async () => {
    const offChainDir = resolve(import.meta.dirname, '../..');
    // Provision a client org via REST
    const orgRes = await fetch(`${baseUrl}/api/orgs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: 'mcp-client-e2e', name: 'MCP E2E' }),
    });
    const orgJson = (await orgRes.json()) as {
      ok: boolean;
      data: {
        org: { treasuryAddress: string; sponsorAddress: string };
        clientCredential: { token: string };
      };
    };
    expect(orgJson.ok).toBe(true);
    const clientToken = orgJson.data.clientCredential.token;
    expect(clientToken).toMatch(/^al_cli_/);

    // Seed funds via REST client wallets? Access chain via test-topups or direct?
    // Wait: we can call POST /api/admin/test-topups in memory mode!
    const topupRes = await fetch(`${baseUrl}/api/admin/test-topups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topupId: randomUUID(),
        orgId: 'mcp-client-e2e',
        totalLovelace: '200000000',
      }),
    });
    const topupJson = (await topupRes.json()) as { ok: boolean };
    expect(topupJson.ok).toBe(true);

    // 1. Connect Client MCP with TOKEN_CLIENTE
    const clientTransport = new StdioClientTransport({
      command: resolve(offChainDir, 'node_modules/.bin/tsx'),
      args: [resolve(offChainDir, 'src/mcp/index.ts')],
      env: {
        ...process.env,
        AGENT_LEASH_API_URL: `${baseUrl}/api`,
        AGENT_LEASH_TOKEN: clientToken,
        X402_ENABLED: 'false',
      },
    });
    const clientMcp = new Client({ name: 'client-orch', version: '1.0.0' });
    await clientMcp.connect(clientTransport);

    try {
      const clientTools = (await clientMcp.listTools()).tools.map((t) => t.name);
      expect(clientTools).toContain('create_mission');
      expect(clientTools).toContain('delegate_budget');
      expect(clientTools).toContain('pay');
      expect(clientTools).toContain('close_mission');
      expect(clientTools).toContain('list_providers');
      expect(clientTools).toContain('list_operations');
      expect(clientTools).toContain('revoke_mission_token');

      const providersRes = await clientMcp.callTool({
        name: 'list_providers',
        arguments: {},
      });
      const providersParsed = parseToolJson<Array<{ providerId: string }>>(
        providersRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(providersParsed.ok).toBe(true);

      const createdRes = await clientMcp.callTool({
        name: 'create_mission',
        arguments: {
          name: 'Misión MCP E2E',
          amount: '50000000',
          maxPayment: '10000000',
          recipients: [TEST_ACTORS.V.address],
          expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
          mayDelegate: true,
          maxDepth: 2,
        },
      });
      const created = parseToolJson<{
        mission: MissionView;
        missionToken: string;
      }>(createdRes as { content: Array<{ type: string; text?: string }> });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.data.missionToken).toMatch(/^al_msn_/);
      expect(created.data.mission.name).toBe('Misión MCP E2E');

      // Client token can also delegate_budget directly in the same MCP session
      const clientDelegateRes = await clientMcp.callTool({
        name: 'delegate_budget',
        arguments: {
          missionId: created.data.mission.id,
          operationId: randomUUID(),
          children: [
            {
              amount: '15000000',
              policy: {
                maxPayment: '5000000',
                recipients: [TEST_ACTORS.V.address],
                expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
                mayDelegate: false,
              },
            },
          ],
        },
      });
      const clientDelegated = parseToolJson<Operation & { childIds?: string[] }>(
        clientDelegateRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(clientDelegated.ok).toBe(true);
      if (!clientDelegated.ok) return;
      const childId = clientDelegated.data.childIds![0]!;

      // Client token can also pay directly from the child mission
      const clientPayRes = await clientMcp.callTool({
        name: 'pay',
        arguments: {
          missionId: childId,
          operationId: randomUUID(),
          recipient: TEST_ACTORS.V.address,
          amount: '2000000',
        },
      });
      const clientPaid = parseToolJson<Operation>(
        clientPayRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(clientPaid.ok).toBe(true);

      const opsRes = await clientMcp.callTool({
        name: 'list_operations',
        arguments: { missionId: childId },
      });
      const opsParsed = parseToolJson<Operation[]>(
        opsRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(opsParsed.ok).toBe(true);
      if (opsParsed.ok) {
        expect(opsParsed.data.length).toBeGreaterThanOrEqual(1);
      }

      // 2. Connect Mission MCP with TOKEN_MISSION
      const missionTransport = new StdioClientTransport({
        command: resolve(offChainDir, 'node_modules/.bin/tsx'),
        args: [resolve(offChainDir, 'src/mcp/index.ts')],
        env: {
          ...process.env,
          AGENT_LEASH_API_URL: `${baseUrl}/api`,
          AGENT_LEASH_TOKEN: created.data.missionToken,
          AGENT_LEASH_AGENT_LABEL: 'mcp-worker-1',
          X402_ENABLED: 'false',
        },
      });
      const missionMcp = new Client({ name: 'mission-worker', version: '1.0.0' });
      await missionMcp.connect(missionTransport);
      try {
        const payRes = await missionMcp.callTool({
          name: 'pay',
          arguments: {
            missionId: created.data.mission.id,
            operationId: randomUUID(),
            recipient: TEST_ACTORS.V.address,
            amount: '3000000',
          },
        });
        const paid = parseToolJson<Operation>(
          payRes as { content: Array<{ type: string; text?: string }> },
        );
        expect(paid.ok).toBe(true);
        if (!paid.ok) return;
        expect(paid.data.paymentState).toBe('CONFIRMED');
        expect(paid.data.agentLabel).toBe('mcp-worker-1');

        // Close policy — ADR-003 §2.1/§2.2 (amends ADR-002 §2.1 and §2.4), team clarification of
        // 12/12/2026: self-close by the mission's own TOKEN_MISSION is deliberate (the agent ends
        // its own mission and releases the remainder without a human). The token can only specify
        // its own mission as direct target, the service cascades to pending descendants bottom-up,
        // and the remainder always returns to `owner_return_address`.
        // Mandatory adversarial cases live in tests/security/authorization.test.ts (ADR-003 §4).

        // A mission token cannot close a mission that is not its own (here, its own child).
        const forbiddenCloseRes = await missionMcp.callTool({
          name: 'close_mission',
          arguments: { missionId: childId },
        });
        expect(forbiddenCloseRes.isError).toBe(true);
        const forbiddenParsed = parseToolJson<unknown>(
          forbiddenCloseRes as { content: Array<{ type: string; text?: string }> },
        );
        expect(forbiddenParsed.ok).toBe(false);
        if (!forbiddenParsed.ok) expect(forbiddenParsed.error.code).toBe('FORBIDDEN');

        // Mission token CAN close its own mission (ADR-003 §2.1), cascading to its child (§2.2).
        const closeOwnRes = await missionMcp.callTool({
          name: 'close_mission',
          arguments: { missionId: created.data.mission.id },
        });
        const closedOwn = parseToolJson<Operation>(
          closeOwnRes as { content: Array<{ type: string; text?: string }> },
        );
        expect(closedOwn.ok).toBe(true);
        if (closedOwn.ok) {
          expect(closedOwn.data.paymentState).toBe('CONFIRMED');
          expect(closedOwn.data.result?.cascade).toMatchObject({
            totalNodes: 2,
            completedNodes: 2,
            pendingNodes: 0,
          });
        }

        // ADR-003 §2.2: the service cascaded to the delegated child, closing it and returning its balance.
        const childAfterClose = await fetch(`${baseUrl}/api/missions/${childId}`, {
          headers: { Authorization: `Bearer ${clientToken}` },
        });
        const childAfterCloseJson = (await childAfterClose.json()) as {
          ok: boolean;
          data: MissionView;
        };
        expect(childAfterClose.status).toBe(200);
        expect(childAfterCloseJson.data.status).toBe('CLOSED');
        expect(childAfterCloseJson.data.reserved).toBe('0');

        // ADR-003 §2.4: the closed mission's token is revoked and can no longer pay (T04 keeps
        // the *active* mission credential able to pay; a closed one must not).
        const payAfterClose = await missionMcp.callTool({
          name: 'pay',
          arguments: {
            missionId: created.data.mission.id,
            operationId: randomUUID(),
            recipient: TEST_ACTORS.V.address,
            amount: '1000000',
          },
        });
        expect(payAfterClose.isError).toBe(true);
      } finally {
        await missionMcp.close();
      }
    } finally {
      await clientMcp.close();
    }
  });
});
