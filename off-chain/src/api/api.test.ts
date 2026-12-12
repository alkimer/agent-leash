import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  encodeEnterpriseTestnetAddress,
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

  /**
   * Individual Close (decision of 12/12/2026, audit §9).
   *
   * This case used to require a cascade: closing the root also closed every active descendant.
   * That contradicted the approved design and was removed:
   *   - F05 (close design) and DB-12: Close takes exactly one mission input and returns that
   *     mission's lovelace to `owner_return_address`; there is no tree-close transaction.
   *   - E2E-07: after closing the root, the child missions stay usable with their own budget.
   *   - ADR-002 §2.4: the mission credential of a child is revoked only when *its own* Close
   *     confirms; a parent Close must not revoke it.
   *   - Decision of 12/12/2026 (AL-04 effect, AL-10): closing a mission affects only that
   *     mission. Self-close and tree-close remain documented future decisions, not implemented.
   *
   * So the expectation is inverted on purpose: root CLOSED, descendants untouched and payable.
   */
  it('closes only the target mission and leaves active descendants intact', async () => {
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

    const childrenBefore = await Promise.all(
      childIds.map(async (id) => {
        const r = await fetch(`${baseUrl}/api/missions/${id}`);
        return ((await r.json()) as { data: { status: string; reserved: string } }).data;
      }),
    );

    const closeRes = await fetch(`${baseUrl}/api/missions/${rootId}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationId: randomUUID() }),
    });
    expect(closeRes.status).toBe(200);
    const closeJson = (await closeRes.json()) as { ok: boolean; data: { paymentState: string } };
    expect(closeJson.ok).toBe(true);
    expect(closeJson.data.paymentState).toBe('CONFIRMED');

    // Only the closed mission changes state, and only after burn + return were observed.
    const rootAfterRes = await fetch(`${baseUrl}/api/missions/${rootId}`);
    const rootAfter = (
      (await rootAfterRes.json()) as {
        data: { status: string; reserved: string; spendable: string };
      }
    ).data;
    expect(rootAfter.status).toBe('CLOSED');
    expect(rootAfter.reserved).toBe('0');
    expect(rootAfter.spendable).toBe('0');

    // Descendants keep status, balance and credential: nothing cascaded.
    for (let i = 0; i < childIds.length; i += 1) {
      const id = childIds[i]!;
      const mRes = await fetch(`${baseUrl}/api/missions/${id}`);
      expect(mRes.status).toBe(200);
      const mJson = (await mRes.json()) as {
        data: { status: string; reserved: string; utxo: unknown };
      };
      expect(mJson.data.status).toBe('ACTIVE');
      expect(mJson.data.reserved).toBe(childrenBefore[i]!.reserved);
      expect(mJson.data.utxo).not.toBeNull();
    }

    // And a child can still spend after its parent was closed (ADR-002 §2.4 / E2E-07).
    const payRes = await fetch(`${baseUrl}/api/missions/${childIds[0]}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: randomUUID(),
        recipient: recipient1,
        amount: '5000000',
      }),
    });
    expect(payRes.status).toBe(200);
    const payJson = (await payRes.json()) as { ok: boolean; data: { paymentState: string } };
    expect(payJson.ok).toBe(true);
    expect(payJson.data.paymentState).toBe('CONFIRMED');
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
    const beneficiary = before.json.data.ownerReturnAddress as string;
    expect(beneficiary).toBe(ownerAddress);

    const ownerBefore = (await chain.listAddressUtxos(ownerAddress)).reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );

    // The agent closes its own mission with its own TOKEN_MISSION. No client token involved.
    const close = await post(
      `/api/missions/${missionId}/close`,
      { operationId: randomUUID() },
      missionToken,
    );
    expect(close.status).toBe(200);
    expect(close.json.ok).toBe(true);
    expect(close.json.data.paymentState).toBe('CONFIRMED');

    // 1. The remainder reached the datum beneficiary, in full.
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
    expect(ownerAfter - ownerBefore).toBe(remaining);

    // 2. The mission token was burned: no output of the close carries it.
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

    // 4. The children are untouched: ACTIVE, same balance, own credential still valid,
    //    and still able to spend (ADR-003 §2.2).
    for (let i = 0; i < childIds.length; i += 1) {
      const child = await get(`/api/missions/${childIds[i]}`, childTokens[i]);
      expect(child.status).toBe(200);
      expect(child.json.data.status).toBe('ACTIVE');
      expect(child.json.data.utxo).not.toBeNull();
    }
    const childPay = await post(
      `/api/missions/${childIds[0]}/pay`,
      { operationId: randomUUID(), recipient, amount: '5000000' },
      childTokens[0],
    );
    expect(childPay.status).toBe(200);
    expect(childPay.json.data.paymentState).toBe('CONFIRMED');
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
