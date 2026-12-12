import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  registerTestActorFixtures,
} from '../chain/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';

describe('C04 Express REST API', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;

  beforeAll(async () => {
    const ownerAddress =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient1 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const recipient2 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f4';

    const chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });
    chain.seedAddressUtxo(ownerAddress, '500000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddress,
      keyTag: 'test-owner',
    });

    store = new SqliteMissionStore(':memory:');
    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain,
      store,
      registry,
    });

    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res())),
          );
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeServer();
    store.close();
  });

  it('handles full mission lifecycle: root -> delegate -> pay -> close -> exposure & operations', async () => {
    const ownerAddress =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient1 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const recipient2 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f4';

    // 1. Health & Manifest
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; data: { ok: boolean; network: string } };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.ok).toBe(true);
    expect(healthJson.data.network).toBe('devnet');

    const manifestRes = await fetch(`${baseUrl}/api/manifest`);
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as { ok: boolean; data: { network: string; policyId: string } };
    expect(manifestJson.ok).toBe(true);
    expect(manifestJson.data.network).toBe('devnet');
    expect(manifestJson.data.policyId).toHaveLength(56);

    // 2. Create Root Mission
    const rootOpId = randomUUID();
    const rootPayload = {
      operationId: rootOpId,
      ownerAddress,
      agentId: 'A',
      amount: '50000000',
      policy: {
        maxPayment: '20000000',
        recipients: [recipient1, recipient2],
        expiryMs: 1_800_000_000_000,
        mayDelegate: true,
        maxDepth: 2,
      },
    };

    const rootRes = await fetch(`${baseUrl}/api/missions/root`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rootPayload),
    });
    const rootBody = await rootRes.json();
    expect(rootRes.status, JSON.stringify(rootBody)).toBe(201);
    const rootJson = rootBody as {
      ok: boolean;
      data: { operation: { paymentState: string }; mission: { id: string; reserved: string } };
    };
    expect(rootJson.ok).toBe(true);
    expect(rootJson.data.operation.paymentState).toBe('CONFIRMED');
    const rootId = rootJson.data.mission.id;
    expect(rootId).toHaveLength(64);

    // Idempotent replay returns same mission & operation
    const rootReplay = await fetch(`${baseUrl}/api/missions/root`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rootPayload),
    });
    expect(rootReplay.status).toBe(200);
    const replayJson = (await rootReplay.json()) as {
      ok: boolean;
      data: { mission: { id: string } };
    };
    expect(replayJson.data.mission.id).toBe(rootId);

    // 3. GET /api/missions and /api/missions/:id
    const listRes = await fetch(`${baseUrl}/api/missions`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      data: { missions: Array<{ id: string }>; tree: unknown[] };
    };
    expect(listJson.data.missions).toHaveLength(1);
    expect(listJson.data.tree).toHaveLength(1);

    const singleRes = await fetch(`${baseUrl}/api/missions/${rootId}`);
    expect(singleRes.status).toBe(200);

    // 4. Delegate 2 children
    const delegateOpId = randomUUID();
    const delegateRes = await fetch(`${baseUrl}/api/missions/${rootId}/delegate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: delegateOpId,
        children: [
          {
            agentId: 'B',
            amount: '15000000',
            policy: {
              maxPayment: '10000000',
              recipients: [recipient1],
              expiryMs: 1_750_000_000_000,
              mayDelegate: false,
            },
          },
          {
            agentId: 'C',
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient2],
              expiryMs: 1_750_000_000_000,
              mayDelegate: false,
            },
          },
        ],
      }),
    });
    expect(delegateRes.status).toBe(200);
    const delegateJson = (await delegateRes.json()) as {
      ok: boolean;
      data: { paymentState: string; childIds: string[] };
    };
    expect(delegateJson.ok).toBe(true);
    expect(delegateJson.data.paymentState).toBe('CONFIRMED');
    expect(delegateJson.data.childIds).toHaveLength(2);
    const childBId = delegateJson.data.childIds[0]!;

    // 5. Pay from child B
    const payOpId = randomUUID();
    const payRes = await fetch(`${baseUrl}/api/missions/${childBId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: payOpId,
        recipient: recipient1,
        amount: '5000000',
      }),
    });
    expect(payRes.status).toBe(200);
    const payJson = (await payRes.json()) as {
      ok: boolean;
      data: { paymentState: string };
    };
    expect(payJson.data.paymentState).toBe('CONFIRMED');

    // 6. Exposure check (50M - 5M = 45M totalReserved across root 25M + B 10M + C 10M)
    const expRes = await fetch(`${baseUrl}/api/exposure`);
    expect(expRes.status).toBe(200);
    const expJson = (await expRes.json()) as {
      ok: boolean;
      data: { totalReserved: string; activeMissionCount: number };
    };
    expect(expJson.data.totalReserved).toBe('45000000');
    expect(expJson.data.activeMissionCount).toBe(3);

    // 7. Close child B
    const closeOpId = randomUUID();
    const closeRes = await fetch(`${baseUrl}/api/missions/${childBId}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationId: closeOpId }),
    });
    expect(closeRes.status).toBe(200);
    const closeJson = (await closeRes.json()) as {
      ok: boolean;
      data: { paymentState: string };
    };
    expect(closeJson.data.paymentState).toBe('CONFIRMED');

    // 8. Operations list & single lookup
    const opsRes = await fetch(`${baseUrl}/api/operations`);
    expect(opsRes.status).toBe(200);
    const opsJson = (await opsRes.json()) as { ok: boolean; data: unknown[] };
    expect(opsJson.data).toHaveLength(4);

    const opRes = await fetch(`${baseUrl}/api/operations/${payOpId}`);
    expect(opRes.status).toBe(200);
    const opJson = (await opRes.json()) as { ok: boolean; data: { operationId: string } };
    expect(opJson.data.operationId).toBe(payOpId);
  });

  it('enforces Operation Metadata, CIP-20 audit verification, org policy, and idempotency', async () => {
    const ownerAddress =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient1 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

    // 1. Create root mission for metadata tests
    const rootOpId = randomUUID();
    const rootRes = await fetch(`${baseUrl}/api/missions/root`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: rootOpId,
        ownerAddress,
        agentId: 'A',
        amount: '30000000',
        policy: {
          maxPayment: '15000000',
          recipients: [recipient1],
          expiryMs: 1_800_000_000_000,
          mayDelegate: true,
          maxDepth: 2,
        },
        details: {
          description: 'Root campaign budget',
          category: 'Marketing',
          publishOnChain: true,
          publicDescription: 'Campaign root',
        },
      }),
    });
    expect(rootRes.status).toBe(201);
    const rootJson = (await rootRes.json()) as {
      ok: boolean;
      data: {
        operation: {
          orgId?: string;
          publicationRequested?: boolean;
          publicationState?: string;
          confirmedFeeLovelace?: string;
          metadataVerifiedAt?: string;
          publishedMetadata?: { '674': { msg: string[] } };
          details?: { description: string; category?: string };
        };
        mission: { id: string };
      };
    };
    expect(rootJson.data.operation.publicationRequested).toBe(true);
    expect(rootJson.data.operation.publicationState).toBe('VERIFIED');
    expect(rootJson.data.operation.confirmedFeeLovelace).toBeDefined();
    expect(rootJson.data.operation.metadataVerifiedAt).toBeDefined();
    expect(rootJson.data.operation.publishedMetadata?.['674']?.msg).toEqual([
      'Agent-Leash',
      `operation:${rootOpId}`,
      'type:CREATE_ROOT',
      'description:Campaign root',
      'category:Marketing',
    ]);
    const missionId = rootJson.data.mission.id;
    const orgId = rootJson.data.operation.orgId ?? 'default';

    // 2. Private-by-default PAY (publishOnChain omitted/false)
    const privatePayOpId = randomUUID();
    const privatePayPayload = {
      operationId: privatePayOpId,
      recipient: recipient1,
      amount: '2000000',
      details: {
        description: 'Private satellite imagery analysis',
        category: 'Data Processing',
        reference: 'TASK-0042',
        provider: 'Satellite API',
        invoiceId: 'INV-2026-001',
      },
    };
    const privRes = await fetch(`${baseUrl}/api/missions/${missionId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(privatePayPayload),
    });
    expect(privRes.status).toBe(200);
    const privJson = (await privRes.json()) as {
      ok: boolean;
      data: {
        publicationRequested?: boolean;
        publicationState?: string;
        confirmedFeeLovelace?: string;
        publishedMetadata?: unknown;
        details?: { invoiceId?: string; description: string };
      };
    };
    expect(privJson.data.publicationRequested).toBe(false);
    expect(privJson.data.publicationState).toBe('NOT_REQUESTED');
    expect(privJson.data.confirmedFeeLovelace).toBeDefined();
    expect(privJson.data.publishedMetadata).toBeUndefined();
    expect(privJson.data.details?.invoiceId).toBe('INV-2026-001');

    // 3. Idempotency conflict when details.description changes for same operationId
    const conflictRes = await fetch(`${baseUrl}/api/missions/${missionId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...privatePayPayload,
        details: {
          ...privatePayPayload.details,
          description: 'Modified description',
        },
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as {
      ok: boolean;
      error: { code: string };
    };
    expect(conflictJson.ok).toBe(false);
    expect(conflictJson.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // 4. Public CIP-20 PAY verifies description + optional details on-chain
    const publicPayOpId = randomUUID();
    const pubRes = await fetch(`${baseUrl}/api/missions/${missionId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: publicPayOpId,
        recipient: recipient1,
        amount: '1500000',
        details: {
          description: 'Internal note never leaked',
          category: 'Data',
          reference: 'REF-01',
          invoiceId: 'INV-PUBLIC-99',
          provider: 'PublicVendor',
          publishOnChain: true,
          publicDescription: 'Satellite analysis',
        },
      }),
    });
    expect(pubRes.status).toBe(200);
    const pubJson = (await pubRes.json()) as {
      ok: boolean;
      data: {
        publicationRequested?: boolean;
        publicationState?: string;
        metadataVerifiedAt?: string;
        publishedMetadata?: { '674': { msg: string[] } };
      };
    };
    expect(pubJson.data.publicationRequested).toBe(true);
    expect(pubJson.data.publicationState).toBe('VERIFIED');
    expect(pubJson.data.metadataVerifiedAt).toBeDefined();
    expect(pubJson.data.publishedMetadata?.['674']?.msg).toEqual([
      'Agent-Leash',
      `operation:${publicPayOpId}`,
      'type:PAY',
      'description:Satellite analysis',
      'category:Data',
      'reference:REF-01',
      'provider:PublicVendor',
      'invoiceId:INV-PUBLIC-99',
    ]);
    const joinedMsg = pubJson.data.publishedMetadata!['674'].msg.join(' ');
    expect(joinedMsg).not.toContain('Internal note never leaked');

    // 5. PATCH /api/config accepts 'false'/'true' and blocks on-chain publication when disabled
    const cfgDisableRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'allow_onchain_metadata', value: 'false' }),
    });
    expect(cfgDisableRes.status).toBe(200);

    const cfgInvalidRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'allow_onchain_metadata', value: 'maybe' }),
    });
    expect(cfgInvalidRes.status).toBe(400);

    const blockedOpId = randomUUID();
    const blockedRes = await fetch(`${baseUrl}/api/missions/${missionId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: blockedOpId,
        recipient: recipient1,
        amount: '1000000',
        details: {
          description: 'Blocked public pay',
          publishOnChain: true,
          publicDescription: 'Should fail',
        },
      }),
    });
    expect(blockedRes.status).toBe(403);
    const blockedJson = (await blockedRes.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(blockedJson.ok).toBe(false);
    expect(blockedJson.error.code).toBe('FORBIDDEN');

    // Re-enable for cleanup
    const cfgEnableRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'allow_onchain_metadata', value: 'true' }),
    });
    expect(cfgEnableRes.status).toBe(200);

    // 6. GET /api/operations?orgId=...&missionId=...
    const filteredOpsRes = await fetch(
      `${baseUrl}/api/operations?orgId=${encodeURIComponent(orgId)}&missionId=${encodeURIComponent(missionId)}`,
    );
    expect(filteredOpsRes.status).toBe(200);
    const filteredOpsJson = (await filteredOpsRes.json()) as {
      ok: boolean;
      data: Array<{ operationId: string }>;
    };
    expect(filteredOpsJson.data.map((o) => o.operationId)).toEqual(
      expect.arrayContaining([rootOpId, privatePayOpId, publicPayOpId]),
    );
    expect(filteredOpsJson.data.map((o) => o.operationId)).not.toContain(blockedOpId);
  });

  it('cascade-closes all active descendants when closing a parent mission', async () => {
    const ownerAddress =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient1 =
      'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

    const rootRes = await fetch(`${baseUrl}/api/missions/root`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: randomUUID(),
        ownerAddress,
        agentId: 'A',
        amount: '40000000',
        policy: {
          maxPayment: '10000000',
          recipients: [recipient1],
          expiryMs: 1_800_000_000_000,
          mayDelegate: true,
          maxDepth: 2,
        },
      }),
    });
    expect(rootRes.status).toBe(201);
    const rootId = ((await rootRes.json()) as { data: { mission: { id: string } } }).data.mission.id;

    const delRes = await fetch(`${baseUrl}/api/missions/${rootId}/delegate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: '15000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient1],
              expiryMs: 1_750_000_000_000,
              mayDelegate: true,
            },
          },
          {
            agentId: 'C',
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient1],
              expiryMs: 1_750_000_000_000,
              mayDelegate: false,
            },
          },
        ],
      }),
    });
    expect(delRes.status).toBe(200);
    const childIds = ((await delRes.json()) as { data: { childIds: string[] } }).data.childIds;
    expect(childIds).toHaveLength(2);

    const closeRes = await fetch(`${baseUrl}/api/missions/${rootId}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationId: randomUUID() }),
    });
    expect(closeRes.status).toBe(200);
    const closeJson = (await closeRes.json()) as { ok: boolean; data: { paymentState: string } };
    expect(closeJson.ok).toBe(true);
    expect(closeJson.data.paymentState).toBe('CONFIRMED');

    for (const id of [rootId, ...childIds]) {
      const mRes = await fetch(`${baseUrl}/api/missions/${id}`);
      expect(mRes.status).toBe(200);
      const mJson = (await mRes.json()) as {
        data: { status: string; reserved: string; spendable: string };
      };
      expect(mJson.data.status).toBe('CLOSED');
      expect(mJson.data.reserved).toBe('0');
      expect(mJson.data.spendable).toBe('0');
    }
  });
});
