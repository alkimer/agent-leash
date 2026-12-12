import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY_ID,
  InMemoryChainProvider,
  LocalKeyRegistry,
  buildCloseTx,
  encodeEnterpriseTestnetAddress,
  registerTestActorFixtures,
  signAsOwnerDemo,
  signAsSponsor,
} from '../chain/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import { computeRiskExposure, SqliteMissionStore } from '../storage/index.js';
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

  /**
   * Cascading Close (AL-10 / ADR-003 §2.2).
   *
   * Closing a mission automatically closes all active/pending descendants from the leaves
   * up to the target mission, one transaction per node, returning each remainder to
   * `owner_return_address`, burning each mission token, and revoking each credential.
   */
  it('cascade-closes all active descendants when closing the root mission', async () => {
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
    const closeJson = (await closeRes.json()) as {
      ok: boolean;
      data: {
        paymentState: string;
        childIds?: string[];
        result?: { cascade?: { totalNodes: number; completedNodes: number; pendingNodes: number } };
      };
    };
    expect(closeJson.ok).toBe(true);
    expect(closeJson.data.paymentState).toBe('CONFIRMED');
    expect(closeJson.data.childIds).toHaveLength(2);
    expect(closeJson.data.result?.cascade).toMatchObject({
      totalNodes: 3,
      completedNodes: 3,
      pendingNodes: 0,
    });

    const rootAfterRes = await fetch(`${baseUrl}/api/missions/${rootId}`);
    const rootAfter = (
      (await rootAfterRes.json()) as {
        data: { status: string; reserved: string; spendable: string };
      }
    ).data;
    expect(rootAfter.status).toBe('CLOSED');
    expect(rootAfter.reserved).toBe('0');
    expect(rootAfter.spendable).toBe('0');

    for (const id of childIds) {
      const mRes = await fetch(`${baseUrl}/api/missions/${id}`);
      expect(mRes.status).toBe(200);
      const mJson = (await mRes.json()) as {
        data: { status: string; reserved: string; utxo: unknown };
      };
      expect(mJson.data.status).toBe('CLOSED');
      expect(mJson.data.reserved).toBe('0');
      expect(mJson.data.utxo).toBeNull();
    }

    const payRes = await fetch(`${baseUrl}/api/missions/${childIds[0]}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: randomUUID(),
        recipient: recipient1,
        amount: '5000000',
      }),
    });
    expect(payRes.status).toBe(409);
  });
});

/**
 * Self-close by the mission's own token (ADR-003) and the guarantee that makes it safe:
 * the agent decides *when* its mission ends, never *where* the money goes.
 */
describe('Self-close by TOKEN_MISSION (ADR-003)', () => {
  const ownerAddress = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
  const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
  const attacker = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000ff';

  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let chain: InMemoryChainProvider;

  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const get = async (path: string, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  const createRoot = async (amount: string, mayDelegate: boolean) => {
    const res = await post('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress,
      amount,
      policy: {
        maxPayment: '10000000',
        recipients: [recipient],
        expiryMs: 1_800_000_000_000,
        mayDelegate,
        maxDepth: mayDelegate ? 2 : 0,
      },
    });
    expect(res.status).toBe(201);
    return {
      missionId: res.json.data.mission.id as string,
      missionToken: res.json.data.missionToken as string,
    };
  };

  beforeAll(async () => {
    chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    chain.seedAddressUtxo(ownerAddress, '500000000000');
    for (let i = 0; i < 8; i += 1) {
      chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    }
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
    // The default organization must exist before any mission credential is issued
    // (`api_credentials.org_id` is a foreign key).
    await store.ensureOrganization('org-a', 'Self-close test client');
    await store.linkClientTreasury({
      orgId: 'org-a',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: ownerAddress,
    });
    const app = createApp({ network: 'devnet', mode: 'memory', chain, store, registry });
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        closeServer = () => new Promise<void>((r) => server.close(() => r()));
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeServer();
    store.close();
  });

  it('T10: a mission token closes its own mission, funds return to the datum beneficiary, the token burns, its credential dies and its children survive', async () => {
    const { missionId, missionToken } = await createRoot('100000000', true);

    // Two children, so the scope of the close is observable.
    const del = await post(`/api/missions/${missionId}/delegate`, {
      operationId: randomUUID(),
      children: [
        {
          amount: '40000000',
          policy: {
            maxPayment: '5000000',
            recipients: [recipient],
            expiryMs: 1_800_000_000_000,
            mayDelegate: false,
          },
        },
        {
          amount: '30000000',
          policy: {
            maxPayment: '5000000',
            recipients: [recipient],
            expiryMs: 1_800_000_000_000,
            mayDelegate: false,
          },
        },
      ],
    });
    expect(del.status).toBe(200);
    const childIds = del.json.data.childIds as string[];
    expect(childIds).toHaveLength(2);
    const childTokens = (del.json.data.childMissions as Array<{ missionToken: string }>).map(
      (c) => c.missionToken,
    );

    const before = await get(`/api/missions/${missionId}`);
    const remaining = BigInt(before.json.data.reserved);
    expect(remaining).toBe(30000000n); // 100 - 40 - 30
    const childTotals = await Promise.all(
      childIds.map(async (id) => {
        const res = await get(`/api/missions/${id}`);
        return BigInt(res.json.data.reserved);
      }),
    );
    const totalBranchRemaining =
      remaining + childTotals.reduce((acc, v) => acc + v, 0n);
    expect(totalBranchRemaining).toBe(100000000n);
    const beneficiary = before.json.data.ownerReturnAddress as string;
    expect(beneficiary).toBe(ownerAddress);

    const ownerBefore = (await chain.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );

    // The agent closes its own mission with its own TOKEN_MISSION. No client token involved.
    // ADR-003 §2.2: the service cascades bottom-up to close both children and then the target.
    const close = await post(
      `/api/missions/${missionId}/close`,
      { operationId: randomUUID() },
      missionToken,
    );
    expect(close.status).toBe(200);
    expect(close.json.ok).toBe(true);
    expect(close.json.data.paymentState).toBe('CONFIRMED');
    expect(close.json.data.result?.cascade?.completedNodes).toBe(3);

    // 1. Every node's remainder reached the datum beneficiary, in full.
    const confirmedTx = await chain.getConfirmedTx(close.json.data.txHash as string);
    expect(confirmedTx).not.toBeNull();
    const toBeneficiary = confirmedTx!.outputs
      .filter((o) => o.address === beneficiary)
      .reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
    expect(toBeneficiary).toBeGreaterThanOrEqual(remaining);
    expect(confirmedTx!.outputs.some((o) => o.address === attacker)).toBe(false);

    const ownerAfter = (await chain.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    expect(ownerAfter - ownerBefore).toBe(totalBranchRemaining);

    // 2. Every mission token in the branch was burned.
    const missionUnits = confirmedTx!.outputs.flatMap((o) =>
      Object.keys(o.assets).filter((unit) => unit.endsWith(missionId)),
    );
    expect(missionUnits).toHaveLength(0);

    // 3. The mission is CLOSED and its credential no longer opens anything.
    const after = await get(`/api/missions/${missionId}`);
    expect(after.json.data.status).toBe('CLOSED');
    expect(after.json.data.reserved).toBe('0');
    const withRevoked = await get(`/api/missions/${missionId}`, missionToken);
    expect(withRevoked.status).toBe(401);

    // 4. Both children were closed by the cascade, their tokens revoked, and they cannot pay.
    for (let i = 0; i < childIds.length; i += 1) {
      const child = await get(`/api/missions/${childIds[i]}`);
      expect(child.status).toBe(200);
      expect(child.json.data.status).toBe('CLOSED');
      expect(child.json.data.reserved).toBe('0');
      expect(child.json.data.utxo).toBeNull();

      const childAuth = await get(`/api/missions/${childIds[i]}`, childTokens[i]);
      expect(childAuth.status).toBe(401);
    }
    const childPay = await post(
      `/api/missions/${childIds[0]}/pay`,
      { operationId: randomUUID(), recipient, amount: '5000000' },
    );
    expect(childPay.status).toBe(409);
  });

  it('T10 adversarial: a mission token cannot redirect, resize or re-route the remainder of its own close', async () => {
    const { missionId, missionToken } = await createRoot('60000000', false);
    const view = await get(`/api/missions/${missionId}`);
    const beneficiary = view.json.data.ownerReturnAddress as string;
    const remaining = BigInt(view.json.data.reserved);

    // Every attempt to name a destination, an amount or a receiving account is rejected by
    // the request schema (`.strict()`), before any wallet is resolved or any key is used.
    const attempts: Array<Record<string, unknown>> = [
      { operationId: randomUUID(), returnAddress: attacker },
      { operationId: randomUUID(), ownerReturnAddress: attacker },
      { operationId: randomUUID(), recipient: attacker },
      { operationId: randomUUID(), destination: attacker },
      { operationId: randomUUID(), amount: '1000000' },
      { operationId: randomUUID(), ownerAddress: attacker },
    ];
    for (const body of attempts) {
      const res = await post(`/api/missions/${missionId}/close`, body, missionToken);
      expect(res.status).toBe(400);
      expect(res.json.ok).toBe(false);
      expect(res.json.error.code).toBe('VALIDATION_ERROR');
      // Nothing moved: the mission is still live.
      const still = await get(`/api/missions/${missionId}`);
      expect(still.json.data.status).toBe('ACTIVE');
      expect(BigInt(still.json.data.reserved)).toBe(remaining);
    }

    // A legitimate close by the same token sends the remainder to the protocol beneficiary.
    const ownerBefore = (await chain.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    const attackerBefore = (await chain.listAddressUtxos(attacker)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    const close = await post(
      `/api/missions/${missionId}/close`,
      { operationId: randomUUID() },
      missionToken,
    );
    expect(close.status).toBe(200);
    expect(close.json.data.paymentState).toBe('CONFIRMED');

    const ownerAfter = (await chain.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    const attackerAfter = (await chain.listAddressUtxos(attacker)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    expect(ownerAfter - ownerBefore).toBe(remaining);
    expect(attackerAfter).toBe(attackerBefore);
    expect(beneficiary).toBe(ownerAddress);

    // The recorded intent names the datum beneficiary, never a request field.
    const op = await get(`/api/operations/${close.json.data.operationId}`);
    expect(op.json.data.result?.intent?.recipient).toBe(beneficiary);
  });
});

/**
 * AL-06 — submission journal, uncertainty and operator-driven reconciliation.
 *
 * The chain below is a real in-memory ledger wrapped by switches that reproduce the two
 * situations the audit called out: the answer to `submit` is lost after the node took the
 * transaction, and the indexer stays silent (or answers 404) while the transaction is fine.
 */
describe('AL-06 submission journal and reconciliation (T06, T23)', () => {
  const ownerAddress = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
  const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let inner: InMemoryChainProvider;

  /** Switches driving the failure injection, reset before every case. */
  const sw = {
    /** Submit reaches the ledger and then throws, as if the answer were lost. */
    loseSubmitAnswer: false,
    /** The indexer cannot say anything about any hash. */
    indexerBlind: false,
    /** The indexer insists the transaction does not exist. */
    indexerDenies: false,
    /** `getConfirmedTx` answers a transaction with no outputs (partial confirmation). */
    hideOutputs: false,
    submitCount: 0,
  };

  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const get = async (path: string) => {
    const res = await fetch(`${baseUrl}${path}`);
    return { status: res.status, json: (await res.json()) as any };
  };

  const rootBody = (amount: string) => ({
    operationId: randomUUID(),
    ownerAddress,
    amount,
    policy: {
      maxPayment: '10000000',
      recipients: [recipient],
      expiryMs: 1_800_000_000_000,
      mayDelegate: false,
      maxDepth: 0,
    },
  });

  beforeAll(async () => {
    inner = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    inner.seedAddressUtxo(ownerAddress, '500000000000');
    for (let i = 0; i < 8; i += 1) {
      inner.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    }

    const chain = {
      getUtxo: (ref: any) => inner.getUtxo(ref),
      listScriptUtxos: () => inner.listScriptUtxos(),
      listAddressUtxos: (addr: any) => inner.listAddressUtxos(addr),
      protocolParams: () => inner.protocolParams(),
      chainTip: () => inner.chainTip(),
      evaluate: (cbor: string) => inner.evaluate(cbor),
      async submit(cbor: string) {
        sw.submitCount += 1;
        const hash = await inner.submit(cbor);
        if (sw.loseSubmitAnswer) {
          throw new Error('socket hang up while reading the submit response');
        }
        return hash;
      },
      async transactionStatus(hash: string) {
        if (sw.indexerBlind) return 'UNKNOWN' as const;
        if (sw.indexerDenies) return 'NOT_FOUND' as const;
        return inner.transactionStatus(hash);
      },
      async getConfirmedTx(hash: string) {
        if (sw.indexerBlind) return null;
        const tx = await inner.getConfirmedTx(hash);
        if (tx && sw.hideOutputs) return { ...tx, outputs: [] };
        return tx;
      },
    };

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
    await store.ensureOrganization('org-a', 'AL-06 test client');
    await store.linkClientTreasury({
      orgId: 'org-a',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: ownerAddress,
    });
    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: chain as any,
      store,
      registry,
    });
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        closeServer = () => new Promise<void>((r) => server.close(() => r()));
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeServer();
    store.close();
  });

  const resetSwitches = () => {
    sw.loseSubmitAnswer = false;
    sw.indexerBlind = false;
    sw.indexerDenies = false;
    sw.hideOutputs = false;
  };

  it('T06: losing the answer after submit leaves UNKNOWN with the hash, blocks retries, and reconciles without paying twice', async () => {
    resetSwitches();
    const root = await post('/api/missions/root', rootBody('100000000'));
    expect(root.status).toBe(201);
    const missionId = root.json.data.mission.id as string;
    const reservedBefore = BigInt(root.json.data.mission.reserved);

    // The node takes the payment, the answer is lost, and the indexer stays silent:
    // exactly the window where the old code left the operation in CREATED.
    sw.loseSubmitAnswer = true;
    sw.indexerBlind = true;
    const payOpId = randomUUID();
    const submitsBefore = sw.submitCount;
    const pay = await post(`/api/missions/${missionId}/pay`, {
      operationId: payOpId,
      recipient,
      amount: '4000000',
    });

    // The HTTP call succeeded; the business outcome did not. Both facts are visible.
    expect(pay.status).toBe(200);
    expect(pay.json.ok).toBe(true);
    expect(pay.json.data.paymentState).toBe('UNKNOWN');

    // The intent and the hash survived, recorded before the transmission.
    const txHash = pay.json.data.txHash as string;
    expect(txHash).toBeTruthy();
    expect(pay.json.data.result.intent.txHash).toBe(txHash);
    expect(pay.json.data.result.intent.recipient).toBe(recipient);
    expect(pay.json.data.result.intent.amount).toBe('4000000');
    expect(pay.json.data.result.reconciliation.required).toBe(true);
    expect(pay.json.data.result.reconciliation.autoRetryBlocked).toBe(true);
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // A replay of the same operationId must not transmit anything again.
    const replay = await post(`/api/missions/${missionId}/pay`, {
      operationId: payOpId,
      recipient,
      amount: '4000000',
    });
    expect(replay.status).toBe(200);
    expect(replay.json.data.txHash).toBe(txHash);
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // Reading the operation by id must not write anything either.
    const read = await get(`/api/operations/${payOpId}`);
    expect(read.status).toBe(200);
    expect(read.json.data.paymentState).toBe('UNKNOWN');
    expect(read.json.data.txHash).toBe(txHash);
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // The operator reconciles once the indexer answers again: same hash, no new payment.
    resetSwitches();
    const reconciled = await post(`/api/operations/${payOpId}/reconcile`, {});
    expect(reconciled.status).toBe(200);
    expect(reconciled.json.data.paymentState).toBe('CONFIRMED');
    expect(reconciled.json.data.txHash).toBe(txHash);
    expect(reconciled.json.data.result.reconciliation).toBeUndefined();
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // The projection matches the ledger: exactly one payment of 4 tADA left the mission.
    const mission = await get(`/api/missions/${missionId}`);
    expect(BigInt(mission.json.data.reserved)).toBe(reservedBefore - 4000000n);
    expect(mission.json.data.status).toBe('ACTIVE');

    // Reconciling again changes nothing (idempotent, no writes, no transactions).
    const again = await post(`/api/operations/${payOpId}/reconcile`, {});
    expect(again.status).toBe(200);
    expect(again.json.data.paymentState).toBe('CONFIRMED');
    expect(sw.submitCount).toBe(submitsBefore + 1);
  });

  it('T23: a 404 from the indexer is never a rejection and never issues a mission token early', async () => {
    resetSwitches();
    // The transaction is on the ledger, but the indexer denies it for the whole poll budget.
    sw.indexerDenies = true;
    const body = rootBody('50000000');
    const submitsBefore = sw.submitCount;
    const root = await post('/api/missions/root', body);

    expect(root.status).toBe(201);
    expect(root.json.data.operation.paymentState).toBe('UNKNOWN');
    expect(root.json.data.operation.paymentState).not.toBe('REJECTED');
    expect(root.json.data.operation.txHash).toBeTruthy();
    expect(root.json.data.operation.result.reconciliation.required).toBe(true);
    expect(root.json.data.operation.result.reconciliation.autoRetryBlocked).toBe(true);

    // No premature credential: a mission token is only issued once the close/creation is proven.
    expect(root.json.data.missionToken).toBeUndefined();
    expect(root.json.data.mission).toBeNull();
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // The late answer arrives: reconciliation resolves it with evidence and no new transaction.
    resetSwitches();
    const reconciled = await post(`/api/operations/${body.operationId}/reconcile`, {});
    expect(reconciled.status).toBe(200);
    expect(reconciled.json.data.paymentState).toBe('CONFIRMED');
    expect(sw.submitCount).toBe(submitsBefore + 1);

    // And the mission projection was rebuilt from the confirmed outputs.
    const missionId = reconciled.json.data.missionId as string;
    expect(missionId).toBeTruthy();
    const mission = await get(`/api/missions/${missionId}`);
    expect(mission.status).toBe(200);
    expect(mission.json.data.status).toBe('ACTIVE');
    expect(mission.json.data.reserved).toBe('50000000');
  });

  it('T23: a close whose effect cannot be read back is not CLOSED and does not revoke the credential', async () => {
    resetSwitches();
    const root = await post('/api/missions/root', rootBody('40000000'));
    expect(root.status).toBe(201);
    const missionId = root.json.data.mission.id as string;
    const missionToken = root.json.data.missionToken as string;
    expect(missionToken).toBeTruthy();

    // The close confirms, but the provider answers a transaction without outputs, so neither
    // the burn nor the return can be observed (AL-10 / ADR-003 §2.4).
    sw.hideOutputs = true;
    const closeOpId = randomUUID();
    const close = await post(`/api/missions/${missionId}/close`, { operationId: closeOpId });
    expect(close.status).toBe(200);
    expect(close.json.data.paymentState).toBe('UNKNOWN');
    expect(close.json.data.result.reconciliation.required).toBe(true);
    expect(close.json.data.result.reconciliation.observed).toBe('CONFIRMED');

    // The mission is not declared CLOSED on missing data, and its credential still works.
    const pending = await get(`/api/missions/${missionId}`);
    expect(pending.json.data.status).toBe('UNKNOWN');
    expect(pending.json.data.status).not.toBe('CLOSED');
    const withToken = await fetch(`${baseUrl}/api/missions/${missionId}`, {
      headers: { Authorization: `Bearer ${missionToken}` },
    });
    expect(withToken.status).toBe(200);

    // Once the outputs are readable, reconciliation proves burn + return and closes it.
    resetSwitches();
    const reconciled = await post(`/api/operations/${closeOpId}/reconcile`, {});
    expect(reconciled.status).toBe(200);
    expect(reconciled.json.data.paymentState).toBe('CONFIRMED');
    const closed = await get(`/api/missions/${missionId}`);
    expect(closed.json.data.status).toBe('CLOSED');
    expect(closed.json.data.reserved).toBe('0');
    const afterRevoke = await fetch(`${baseUrl}/api/missions/${missionId}`, {
      headers: { Authorization: `Bearer ${missionToken}` },
    });
    expect(afterRevoke.status).toBe(401);
  });
});

/**
 * AL-35 — a delegation the ledger could not execute used to be accepted, built and signed,
 * and only failed at submission. The combination is now refused before the transaction is
 * assembled. See `MAX_DELEGATE_TOTAL_RECIPIENTS` in `shared/schemas.ts` for the measurement
 * (Contract front, 12/12/2026, preprod epoch 331 protocol parameters).
 */
describe('AL-35 Delegate execution-budget ceiling', () => {
  const ownerAddress = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
  /** 16 distinct recipients: the maximum allowlist the validator accepts for one mission. */
  const recipients = Array.from({ length: 16 }, (_, i) =>
    encodeEnterpriseTestnetAddress(`000003${i.toString(16).padStart(2, '0')}` + 'cd'.repeat(24)),
  );

  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let rootId = '';

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  const child = (amount: string, count: number) => ({
    amount,
    policy: {
      maxPayment: '2000000',
      recipients: recipients.slice(0, count),
      expiryMs: 1_800_000_000_000,
      mayDelegate: false,
    },
  });

  beforeAll(async () => {
    const chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });
    chain.seedAddressUtxo(ownerAddress, '500000000000');
    for (let i = 0; i < 8; i += 1) {
      chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    }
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
    await store.ensureOrganization('org-a', 'AL-35 test client');
    await store.linkClientTreasury({
      orgId: 'org-a',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: ownerAddress,
    });
    const app = createApp({ network: 'devnet', mode: 'memory', chain, store, registry });
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        closeServer = () => new Promise<void>((r) => server.close(() => r()));
        resolve();
      });
    });

    const root = await post('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress,
      amount: '200000000',
      policy: {
        maxPayment: '10000000',
        recipients,
        expiryMs: 1_800_000_000_000,
        mayDelegate: true,
        maxDepth: 3,
      },
    });
    expect(root.status).toBe(201);
    rootId = root.json.data.mission.id as string;
  });

  afterAll(async () => {
    await closeServer();
    store.close();
  });

  it('refuses 4 children x 16 recipients (64 total) with 400 and an explanatory message', async () => {
    const res = await post(`/api/missions/${rootId}/delegate`, {
      operationId: randomUUID(),
      children: [
        child('10000000', 16),
        child('10000000', 16),
        child('10000000', 16),
        child('10000000', 16),
      ],
    });
    expect(res.status).toBe(400);
    expect(res.json.ok).toBe(false);
    expect(res.json.error.code).toBe('VALIDATION_ERROR');
    // The message must name the limit and the requested value, not just fail.
    expect(res.json.error.message).toContain('64');
    expect(res.json.error.message).toContain('32');

    // Nothing was built or sent: the parent mission is untouched.
    const mission = await fetch(`${baseUrl}/api/missions/${rootId}`);
    const missionJson = (await mission.json()) as any;
    expect(missionJson.data.status).toBe('ACTIVE');
    expect(missionJson.data.reserved).toBe('200000000');
  });

  it('accepts 2 children x 16 and 4 children x 8 recipients (32 total each)', async () => {
    const twoBySixteen = await post(`/api/missions/${rootId}/delegate`, {
      operationId: randomUUID(),
      children: [child('10000000', 16), child('10000000', 16)],
    });
    expect(twoBySixteen.status).toBe(200);
    expect(twoBySixteen.json.data.paymentState).toBe('CONFIRMED');
    expect(twoBySixteen.json.data.childIds).toHaveLength(2);

    const fourByEight = await post(`/api/missions/${rootId}/delegate`, {
      operationId: randomUUID(),
      children: [
        child('5000000', 8),
        child('5000000', 8),
        child('5000000', 8),
        child('5000000', 8),
      ],
    });
    expect(fourByEight.status).toBe(200);
    expect(fourByEight.json.data.paymentState).toBe('CONFIRMED');
    expect(fourByEight.json.data.childIds).toHaveLength(4);
  });
});

/**
 * AL-10 / T10 — cascade close partial failure, missing-data safety, idempotent resumption,
 * concurrent spend rejection, and individual reconciliation of external CLI closes.
 */
describe('AL-10 / T10 cascade recovery, missing data and external close reconciliation', () => {
  const ownerAddress = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
  const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let inner: InMemoryChainProvider;
  let registry: LocalKeyRegistry;

  const sw = {
    missingReadback: false,
    hideOutputsForTxNumber: 0,
    txCount: 0,
    unknownUtxoRefKey: '' as string,
  };

  const resetSwitches = () => {
    sw.missingReadback = false;
    sw.hideOutputsForTxNumber = 0;
    sw.txCount = 0;
    sw.unknownUtxoRefKey = '';
  };

  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const get = async (path: string, token?: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  const createTree = async () => {
    const baseExpiry = Date.now();
    const rootRes = await post('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress,
      amount: '50000000',
      policy: {
        maxPayment: '10000000',
        recipients: [recipient],
        expiryMs: baseExpiry + 7_200_000,
        mayDelegate: true,
        maxDepth: 2,
      },
    });
    expect(rootRes.status).toBe(201);
    const rootId = rootRes.json.data.mission.id as string;

    const delB = await post(`/api/missions/${rootId}/delegate`, {
      operationId: randomUUID(),
      children: [
        {
          amount: '25000000',
          policy: {
            maxPayment: '5000000',
            recipients: [recipient],
            expiryMs: baseExpiry + 3_600_000,
            mayDelegate: true,
          },
        },
      ],
    });
    expect(delB.status).toBe(200);
    const childBId = delB.json.data.childIds[0] as string;
    const childBToken = delB.json.data.childMissions[0].missionToken as string;

    const delD = await post(`/api/missions/${childBId}/delegate`, {
      operationId: randomUUID(),
      children: [
        {
          amount: '10000000',
          policy: {
            maxPayment: '5000000',
            recipients: [recipient],
            expiryMs: baseExpiry + 1_800_000,
            mayDelegate: false,
          },
        },
      ],
    });
    expect(delD.status).toBe(200);
    const grandchildDId = delD.json.data.childIds[0] as string;
    const grandchildDToken = delD.json.data.childMissions[0].missionToken as string;

    return { rootId, childBId, childBToken, grandchildDId, grandchildDToken };
  };

  beforeAll(async () => {
    inner = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: Date.now() });
    inner.seedAddressUtxo(ownerAddress, '500000000000');
    for (let i = 0; i < 10; i += 1) {
      inner.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    }

    const hiddenTxHashes = new Set<string>();
    const chain = {
      getUtxo: (ref: any) => {
        if (sw.unknownUtxoRefKey === `${ref.txHash}#${ref.outputIndex}`) return Promise.resolve(null);
        return inner.getUtxo(ref);
      },
      getOutputState: (ref: any) => {
        if (sw.unknownUtxoRefKey === `${ref.txHash}#${ref.outputIndex}`) {
          return Promise.resolve({ state: 'UNKNOWN' as const, utxo: null });
        }
        return inner.getOutputState(ref);
      },
      listScriptUtxos: () => inner.listScriptUtxos(),
      listAddressUtxos: (addr: any) => inner.listAddressUtxos(addr),
      protocolParams: () => inner.protocolParams(),
      chainTip: () => inner.chainTip(),
      evaluate: (cbor: string) => inner.evaluate(cbor),
      async submit(cbor: string) {
        sw.txCount += 1;
        const hash = await inner.submit(cbor);
        if (sw.hideOutputsForTxNumber === sw.txCount) {
          hiddenTxHashes.add(hash);
        }
        return hash;
      },
      transactionStatus: (hash: string) => inner.transactionStatus(hash),
      async getConfirmedTx(hash: string) {
        const tx = await inner.getConfirmedTx(hash);
        if (sw.missingReadback) return null;
        if (tx && hiddenTxHashes.has(hash)) {
          return { ...tx, outputs: [] };
        }
        return tx;
      },
      clearHidden() {
        hiddenTxHashes.clear();
      },
    };
    (chain as any)._clearHidden = () => hiddenTxHashes.clear();

    registry = new LocalKeyRegistry();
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
      sponsorId: 'S0',
      defaultOrgId: 'org-t10',
    });
    await store.linkClientTreasury({
      orgId: 'org-t10',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: ownerAddress,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
    (sw as any).clearHidden = () => hiddenTxHashes.clear();
  });

  afterAll(async () => {
    await closeServer();
    store.close();
  });

  it('Audit: reconciliation stays pending if confirmed transaction detail is unavailable', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId, childBId, childBToken } = await createTree();
    sw.txCount = 0;
    sw.hideOutputsForTxNumber = 2;
    const operationId = randomUUID();
    const first = await post(`/api/missions/${rootId}/close`, { operationId });
    const node = first.json.data.result.cascade.nodes[1];
    expect(node.missionId).toBe(childBId);
    expect(node.status).toBe('UNKNOWN');
    const root = await post(`/api/operations/${operationId}/reconcile`, {});
    sw.missingReadback = true;
    const lookup = await post(`/api/operations/${node.operationId}/reconcile`, {});
    sw.missingReadback = false;
    (sw as any).clearHidden();
    const lock = store.db.prepare('SELECT count(*) AS n FROM utxo_locks WHERE operation_id=?')
      .get(node.operationId) as { n: number };
    const pending = (await store.getMission(childBId))?.status;
    const auth = await get(`/api/missions/${childBId}`, childBToken);
    const final = await post(`/api/operations/${node.operationId}/reconcile`, {});
    const after = (await store.getMission(childBId))?.status;
    console.log('Audit: root HTTP', root.status, 'node', lookup.json.data?.paymentState,
      'mission', pending, 'locks', lock.n, 'token HTTP', auth.status,
      'recheck', final.json.data?.paymentState, 'mission after', after, 'submits', sw.txCount);
    expect.soft(lookup.json.data.paymentState).toBe('UNKNOWN');
    expect.soft(lock.n).toBeGreaterThan(0);
    expect.soft(after).toBe('CLOSED');
    expect(sw.txCount).toBe(2);
  });

  it('Audit: a missing pre-submit UTxO read is recoverable when the provider recovers', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId, grandchildDId } = await createTree();
    const d = (await get(`/api/missions/${grandchildDId}`)).json.data;
    sw.txCount = 0;
    sw.unknownUtxoRefKey = `${d.utxo.txHash}#${d.utxo.outputIndex}`;
    const first = await post(`/api/missions/${rootId}/close`, { operationId: randomUUID() });
    expect(first.json.data.paymentState).toBe('UNKNOWN');
    expect(sw.txCount).toBe(0);
    sw.unknownUtxoRefKey = '';
    const retry = await post(`/api/missions/${rootId}/close`, { operationId: randomUUID() });
    console.log('Audit: recovered indexer', retry.status, retry.json.data?.paymentState,
      retry.json.error?.code, 'submits', sw.txCount);
    expect(retry.json.data?.paymentState).toBe('CONFIRMED');
    expect(sw.txCount).toBe(3);
  });

  it('Audit: initial operation tracks later recovery of its child', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId } = await createTree();
    sw.txCount = 0;
    sw.hideOutputsForTxNumber = 2;
    const operationId = randomUUID();
    const first = await post(`/api/missions/${rootId}/close`, { operationId });
    expect(first.json.data.paymentState).toBe('UNKNOWN');
    (sw as any).clearHidden();
    sw.hideOutputsForTxNumber = 0;
    const same = await post(`/api/missions/${rootId}/close`, { operationId });
    const retry = await post(`/api/missions/${rootId}/close`, { operationId: randomUUID() });
    const original = await store.getOperation(operationId);
    console.log('Audit: same UUID', same.json.data?.paymentState,
      'new UUID', retry.json.data?.paymentState, 'total nodes', retry.json.data?.result?.cascade?.totalNodes,
      'original', original?.paymentState, original?.result?.cascade?.completedNodes, 'of',
      original?.result?.cascade?.totalNodes, 'submits', sw.txCount);
    expect(sw.txCount).toBe(3);
    expect(original?.result?.cascade?.completedNodes).toBe(3);
  });

  it('T10: pauses on uncertain second close without closing/revoking B, resumes only pending nodes without duplicate fees/returns', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId, childBId, childBToken, grandchildDId, grandchildDToken } = await createTree();
    const ownerBefore = (await inner.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );

    // Let close #1 (D) succeed and prove burn/return, but hide outputs on close #2 (B).
    sw.txCount = 0;
    sw.hideOutputsForTxNumber = 2;
    const firstCloseOpId = randomUUID();
    const firstClose = await post(`/api/missions/${rootId}/close`, {
      operationId: firstCloseOpId,
    });
    expect(firstClose.status).toBe(200);
    expect(firstClose.json.data.paymentState).toBe('UNKNOWN');
    expect(firstClose.json.data.result.cascade).toMatchObject({
      totalNodes: 3,
      completedNodes: 1,
      pendingNodes: 2,
    });
    expect(firstClose.json.data.result.cascade.nodes.map((n: any) => n.status)).toEqual([
      'CONFIRMED',
      'UNKNOWN',
      'PENDING',
    ]);

    // D was proven closed and its credential was revoked; B is NOT CLOSED and keeps its credential; A stays ACTIVE.
    expect((await get(`/api/missions/${grandchildDId}`)).json.data.status).toBe('CLOSED');
    expect((await get(`/api/missions/${grandchildDId}`, grandchildDToken)).status).toBe(401);
    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('UNKNOWN');
    expect((await get(`/api/missions/${childBId}`, childBToken)).status).toBe(200);
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('ACTIVE');

    // Retrying while B's outputs are still hidden does NOT submit a duplicate tx for D or B.
    const submitsBeforeRetry = sw.txCount;
    const retryWhileHidden = await post(`/api/missions/${rootId}/close`, {
      operationId: randomUUID(),
    });
    expect(retryWhileHidden.status).toBe(200);
    expect(retryWhileHidden.json.data.paymentState).toBe('UNKNOWN');
    expect(sw.txCount).toBe(submitsBeforeRetry);

    // Once outputs become readable, retrying close reconciles B (without re-sending B!) and closes only A.
    (sw as any).clearHidden();
    sw.hideOutputsForTxNumber = 0;
    const resumeClose = await post(`/api/missions/${rootId}/close`, {
      operationId: randomUUID(),
    });
    expect(resumeClose.status).toBe(200);
    expect(resumeClose.json.data.paymentState).toBe('CONFIRMED');
    expect(sw.txCount).toBe(submitsBeforeRetry + 1); // Only A's tx was newly submitted.

    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('CLOSED');
    expect((await get(`/api/missions/${childBId}`, childBToken)).status).toBe(401);
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('CLOSED');

    // Exact accounting: 50 tADA returned in total across D (10), B (15), A (25), and 1 fee per node.
    const ownerAfter = (await inner.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    expect(ownerAfter - ownerBefore).toBe(50000000n);

    const fees = await store.listFees('org-t10', 'devnet');
    const branchFees = fees.filter(
      (f) =>
        f.missionId === grandchildDId || f.missionId === childBId || f.missionId === rootId,
    );
    // 3 fees from CreateRoot + Delegate(B) + Delegate(D), and 3 fees from Close(D) + Close(B) + Close(A).
    expect(branchFees).toHaveLength(6);
    const closeOpFees = branchFees.filter(
      (f) =>
        f.operationId === `${firstCloseOpId}:cascade:${grandchildDId}` ||
        f.operationId === `${firstCloseOpId}:cascade:${childBId}` ||
        f.operationId === firstCloseOpId ||
        f.operationId === resumeClose.json.data.operationId,
    );
    expect(closeOpFees).toHaveLength(3);
  });

  it('T10: missing UTxO data (UNKNOWN) on a descendant never marks it CLOSED, revokes its token, or closes parent', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId, childBId, childBToken, grandchildDId, grandchildDToken } = await createTree();
    const dView = (await get(`/api/missions/${grandchildDId}`)).json.data;
    sw.unknownUtxoRefKey = `${dView.utxo.txHash}#${dView.utxo.outputIndex}`;

    const submitsBefore = sw.txCount;
    const res = await post(`/api/missions/${rootId}/close`, { operationId: randomUUID() });
    expect(res.status).toBe(200);
    expect(res.json.data.paymentState).toBe('UNKNOWN');
    expect(res.json.data.result.cascade.completedNodes).toBe(0);
    expect(sw.txCount).toBe(submitsBefore);

    // Neither D nor B nor A was closed, and credentials survive.
    expect((await get(`/api/missions/${grandchildDId}`)).json.data.status).toBe('ACTIVE');
    expect((await get(`/api/missions/${grandchildDId}`, grandchildDToken)).status).toBe(200);
    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('ACTIVE');
    expect((await get(`/api/missions/${childBId}`, childBToken)).status).toBe(200);
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('ACTIVE');
  });

  it('T10: an external CLI close on D halts cascade until D is individually reconciled, then resumes B and A', async () => {
    resetSwitches();
    (sw as any).clearHidden();
    const { rootId, childBId, grandchildDId, grandchildDToken } = await createTree();
    const dMission = (await get(`/api/missions/${grandchildDId}`)).json.data;
    const dUtxo = (await inner.getUtxo(dMission.utxo))!;
    const sponsorUtxos = await inner.listAddressUtxos(TEST_ACTORS.S0.address);
    const tip = await inner.chainTip();

    // Simulate external close-mission CLI spending D directly on-chain without touching SQLite.
    const cliBuilt = buildCloseTx({
      mission: dMission,
      missionUtxo: dUtxo,
      mode: 'sponsored',
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      currentSlot: tip.slot,
      policyId: DEFAULT_POLICY_ID,
      feeLovelace: '250000',
      operationId: `cli-${randomUUID()}`,
    });
    expect(cliBuilt.ok).toBe(true);
    if (!cliBuilt.ok) return;
    const ownerSig = signAsOwnerDemo(cliBuilt.data.txCbor, 'O', registry);
    expect(ownerSig.ok).toBe(true);
    if (!ownerSig.ok) return;
    const spSig = signAsSponsor(ownerSig.data.txCbor, 'S0', registry);
    expect(spSig.ok).toBe(true);
    if (!spSig.ok) return;
    const cliTxHash = await inner.submit(spSig.data.txCbor);

    // Cascade close on A must NOT silently assume D is closed; it stops at D asking for individual reconciliation.
    const closeBeforeRecon = await post(`/api/missions/${rootId}/close`, {
      operationId: randomUUID(),
    });
    expect(closeBeforeRecon.status).toBe(200);
    expect(closeBeforeRecon.json.data.paymentState).toBe('UNKNOWN');
    expect((await get(`/api/missions/${grandchildDId}`)).json.data.status).toBe('ACTIVE');
    expect((await get(`/api/missions/${grandchildDId}`, grandchildDToken)).status).toBe(200);
    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('ACTIVE');
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('ACTIVE');

    // Individual reconciliation of D verifies burn + return and closes ONLY D.
    const reconD = await post(`/api/missions/${grandchildDId}/reconcile`, { txHash: cliTxHash });
    expect(reconD.status).toBe(200);
    expect(reconD.json.data.reconciled).toBe(true);
    expect(reconD.json.data.mission.status).toBe('CLOSED');
    expect((await get(`/api/missions/${grandchildDId}`, grandchildDToken)).status).toBe(401);
    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('ACTIVE');
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('ACTIVE');

    // Now resuming cascade close on A closes the remaining B and A cleanly.
    const closeAfterRecon = await post(`/api/missions/${rootId}/close`, {
      operationId: randomUUID(),
    });
    expect(closeAfterRecon.status).toBe(200);
    expect(closeAfterRecon.json.data.paymentState).toBe('CONFIRMED');
    expect(closeAfterRecon.json.data.result.cascade).toMatchObject({
      totalNodes: 3,
      completedNodes: 3,
      pendingNodes: 0,
    });
    expect((await get(`/api/missions/${childBId}`)).json.data.status).toBe('CLOSED');
    expect((await get(`/api/missions/${rootId}`)).json.data.status).toBe('CLOSED');
  });
});

/**
 * T19 — AL-32: the same exposure, with the same meaning, over REST, MCP and the panel.
 *
 * AL-32 had two halves. The first was arithmetic (fixed in `storage/exposure.ts`, pinned by
 * the T19 cases in `storage/storage.test.ts`). The second was *naming*: `/api/exposure`
 * published the agent's per-payment ceiling under the field name `spendable`, so the same
 * name meant a balance on a mission row and a ceiling on an agent row, and
 * `sum(byAgent.spendable)` was a wrong answer to "how much is still spendable".
 *
 * These cases pin the published shape, with the audit's own example in lovelace: 10 tADA
 * reserved, 1.5 of continuation, a 2 tADA cap -> available 8.5, ceiling 2; once expired,
 * both go to zero and 10 stays recoverable.
 */
describe('T19 · AL-32 exposure published over REST and MCP', () => {
  const EXPIRY_MS = 1_765_000_000_000;
  const BEFORE = EXPIRY_MS - 60_000;
  const AFTER = EXPIRY_MS + 1;
  const MISSION = '7'.repeat(64);

  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  /** The API's clock, moved by the tests instead of by the wall clock. */
  let nowMs = BEFORE;

  interface ExposurePayload {
    ok: boolean;
    data: {
      totalReserved: string;
      totalSpendable: string;
      totalAvailableNow: string;
      totalExpiredRecoverable: string;
      expiredMissionCount: number;
      observedAtMs: number;
      byAgent: Array<{
        agentId: string;
        reserved: string;
        spendable: string;
        availableNow: string;
        maxSinglePayment: string;
        expiredRecoverable: string;
        activeMissions: number;
      }>;
      byMission: Array<{
        missionId: string;
        reserved: string;
        spendable: string;
        maxPayment: string;
        maxSinglePayment: string;
        availableNow: string;
        expiredRecoverable: string;
        expired: boolean;
      }>;
    };
  }

  const getExposure = async (): Promise<ExposurePayload> => {
    const res = await fetch(`${baseUrl}/api/exposure`);
    expect(res.status).toBe(200);
    return (await res.json()) as ExposurePayload;
  };

  beforeAll(async () => {
    store = new SqliteMissionStore(':memory:', { now: () => nowMs });
    await store.upsertMission({
      id: MISSION,
      rootId: MISSION,
      parentId: null,
      ownerPkh: '1'.repeat(56),
      ownerReturnAddress: 'addr_test1_owner',
      sponsorAddress: 'addr_test1_sponsor',
      agentPkh: '2'.repeat(56),
      agentId: 't19-agent',
      depth: 0,
      policy: {
        maxPayment: '2000000', //   2 tADA per payment
        recipients: ['addr_test1_merchant'],
        expiryMs: EXPIRY_MS,
        mayDelegate: false,
        maxDepth: 2,
      },
      asset: 'lovelace',
      reserved: '10000000', //  10 tADA locked
      minContinuation: '1500000', // 1.5 tADA that must stay in the UTxO
      spendable: '8500000', // 8.5 tADA = 10 - 1.5
      utxo: { txHash: '9'.repeat(64), outputIndex: 0 },
      status: 'ACTIVE',
      observedAt: new Date(BEFORE).toISOString(),
    });

    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: new InMemoryChainProvider({ network: 'devnet', initialTimeMs: BEFORE }),
      store,
      registry: new LocalKeyRegistry(),
    });
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        closeServer = () =>
          new Promise<void>((done) => {
            server.close(() => done());
          });
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeServer?.();
    store?.close();
  });

  it('publishes the three magnitudes as three separate fields, not one conflated number', async () => {
    nowMs = BEFORE;
    const { data } = await getExposure();

    expect(data.observedAtMs).toBe(BEFORE);
    expect(data.byMission).toHaveLength(1);
    expect(data.byMission[0]).toMatchObject({
      missionId: MISSION,
      reserved: '10000000',
      availableNow: '8500000',
      maxPayment: '2000000',
      maxSinglePayment: '2000000',
      expiredRecoverable: '0',
      expired: false,
    });

    expect(data.byAgent).toHaveLength(1);
    const agent = data.byAgent[0]!;
    expect(agent.availableNow).toBe('8500000');
    expect(agent.maxSinglePayment).toBe('2000000');
    expect(agent.expiredRecoverable).toBe('0');

    // The regression itself: the legacy `spendable` alias must be the balance, never the
    // per-payment ceiling. Before AL-32 this field held '2000000'.
    expect(agent.spendable).toBe('8500000');
    expect(agent.spendable).not.toBe(agent.maxSinglePayment);
  });

  it('agrees with what the MCP server publishes, field for field', async () => {
    nowMs = BEFORE;
    const { data } = await getExposure();
    // The MCP `get_exposure` tool returns the store's own summary verbatim, so comparing
    // against it is what proves REST and MCP cannot drift apart.
    const fromStore = computeRiskExposure(store.db, 'devnet', undefined, { nowMs: BEFORE });

    expect(data.totalReserved).toBe(fromStore.totalReserved);
    expect(data.totalAvailableNow).toBe(fromStore.totalAvailableNow);
    expect(data.totalExpiredRecoverable).toBe(fromStore.totalExpiredRecoverable);
    expect(data.byMission[0]!.availableNow).toBe(fromStore.byMission[0]!.availableNow);
    expect(data.byMission[0]!.maxSinglePayment).toBe(fromStore.byMission[0]!.maxSinglePayment);
    expect(data.byAgent[0]!.availableNow).toBe(fromStore.byAgent[0]!.availableNow);
    expect(data.byAgent[0]!.maxSinglePayment).toBe(fromStore.byAgent[0]!.maxSinglePayment);
  });

  it('reports zero capacity and a recoverable reserve once the clock passes the expiry', async () => {
    nowMs = AFTER;
    const { data } = await getExposure();

    expect(data.observedAtMs).toBe(AFTER);
    expect(data.byMission[0]).toMatchObject({
      availableNow: '0',
      maxSinglePayment: '0',
      expiredRecoverable: '10000000',
      expired: true,
    });
    expect(data.byAgent[0]).toMatchObject({
      availableNow: '0',
      spendable: '0', // the alias follows the balance, so it is 0 too
      maxSinglePayment: '0',
      expiredRecoverable: '10000000',
    });

    expect(data.totalAvailableNow).toBe('0');
    expect(data.totalExpiredRecoverable).toBe('10000000');
    expect(data.expiredMissionCount).toBe(1);
    // `totalSpendable` stays expiry-blind on purpose, which is why it must never be the
    // field a caller reads to decide whether a payment is possible.
    expect(data.totalSpendable).toBe('8500000');
  });
});
