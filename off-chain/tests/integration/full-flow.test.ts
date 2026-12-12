import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  registerTestActorFixtures,
} from '../../src/chain/index.js';
import { DEFAULT_FUTURE_EXPIRY_MS, TEST_ACTORS } from '../../src/cli/fixtures.js';
import type { MissionView, Operation, RiskExposureSummary } from '../../src/shared/index.js';
import { SqliteMissionStore } from '../../src/storage/index.js';

describe('Integration: Full Hierarchical Mission Flow (No AI)', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;

  let rootId = '';
  let childBId = '';
  let childCId = '';
  let childDId = '';
  let grandchildEId = '';

  async function postJson<T>(path: string, body: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as T };
  }

  async function getJson<T>(path: string): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${path}`);
    return { status: res.status, json: (await res.json()) as T };
  }

  beforeAll(async () => {
    const chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });
    chain.seedAddressUtxo(TEST_ACTORS.O.address, '200000000000');
    for (let i = 0; i < 12; i++) {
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

    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () => new Promise((res) => server.close(() => res()));
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    store?.close();
  });

  it('1. creates a 100 tADA root mission', async () => {
    const opId = randomUUID();
    const { status, json } = await postJson<{
      ok: boolean;
      data: { operation: Operation; mission: MissionView };
    }>('/api/missions/root', {
      operationId: opId,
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
    });

    expect(status).toBe(201);
    expect(json.ok).toBe(true);
    expect(json.data.operation.paymentState).toBe('CONFIRMED');
    expect(json.data.mission.reserved).toBe('100000000');
    rootId = json.data.mission.id;
  });

  it('2. delegates 3 hierarchical child sub-missions (B, C, D) from root', async () => {
    const { status, json } = await postJson<{
      ok: boolean;
      data: Operation;
    }>(`/api/missions/${rootId}/delegate`, {
      operationId: randomUUID(),
      children: [
        {
          agentId: 'B',
          amount: '40000000',
          policy: {
            maxPayment: '8000000',
            recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
            expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
            mayDelegate: true,
          },
        },
        {
          agentId: 'C',
          amount: '30000000',
          policy: {
            maxPayment: '6000000',
            recipients: [TEST_ACTORS.V.address],
            expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
            mayDelegate: false,
          },
        },
        {
          agentId: 'D',
          amount: '10000000',
          policy: {
            maxPayment: '5000000',
            recipients: [TEST_ACTORS.V2.address],
            expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
            mayDelegate: false,
          },
        },
      ],
    });

    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.paymentState).toBe('CONFIRMED');
    expect(json.data.childIds).toHaveLength(3);

    childBId = json.data.childIds![0]!;
    childCId = json.data.childIds![1]!;
    childDId = json.data.childIds![2]!;

    const { json: rootAfter } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${rootId}`,
    );
    expect(rootAfter.data.reserved).toBe('20000000');
  });

  it('3. delegates 1 grandchild sub-mission (E) under B', async () => {
    const { status, json } = await postJson<{
      ok: boolean;
      data: Operation;
    }>(`/api/missions/${childBId}/delegate`, {
      operationId: randomUUID(),
      children: [
        {
          agentId: 'E',
          amount: '15000000',
          policy: {
            maxPayment: '5000000',
            recipients: [TEST_ACTORS.V.address],
            expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
            mayDelegate: false,
          },
        },
      ],
    });

    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.paymentState).toBe('CONFIRMED');
    expect(json.data.childIds).toHaveLength(1);
    grandchildEId = json.data.childIds![0]!;

    const [{ json: bAfter }, { json: eView }] = await Promise.all([
      getJson<{ ok: boolean; data: MissionView }>(`/api/missions/${childBId}`),
      getJson<{ ok: boolean; data: MissionView }>(`/api/missions/${grandchildEId}`),
    ]);
    expect(bAfter.data.reserved).toBe('25000000');
    expect(eView.data.depth).toBe(2);
    expect(eView.data.parentId).toBe(childBId);
  });

  it('4. executes concurrent disjoint payments from B, C, and E without lock conflicts', async () => {
    const [resB, resC, resE] = await Promise.all([
      postJson<{ ok: boolean; data: Operation }>(`/api/missions/${childBId}/pay`, {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V2.address,
        amount: '4000000',
      }),
      postJson<{ ok: boolean; data: Operation }>(`/api/missions/${childCId}/pay`, {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: '5000000',
      }),
      postJson<{ ok: boolean; data: Operation }>(`/api/missions/${grandchildEId}/pay`, {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: '3000000',
      }),
    ]);

    expect(resB.status).toBe(200);
    expect(resB.json.data.paymentState).toBe('CONFIRMED');
    expect(resC.status).toBe(200);
    expect(resC.json.data.paymentState).toBe('CONFIRMED');
    expect(resE.status).toBe(200);
    expect(resE.json.data.paymentState).toBe('CONFIRMED');

    const [{ json: bAfter }, { json: cAfter }, { json: eAfter }] = await Promise.all([
      getJson<{ ok: boolean; data: MissionView }>(`/api/missions/${childBId}`),
      getJson<{ ok: boolean; data: MissionView }>(`/api/missions/${childCId}`),
      getJson<{ ok: boolean; data: MissionView }>(`/api/missions/${grandchildEId}`),
    ]);
    expect(bAfter.data.reserved).toBe('21000000');
    expect(cAfter.data.reserved).toBe('25000000');
    expect(eAfter.data.reserved).toBe('12000000');
  });

  it('5. computes accurate financial exposure without double-counting (88 tADA total)', async () => {
    const { status, json } = await getJson<{ ok: boolean; data: RiskExposureSummary }>(
      '/api/exposure',
    );
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    // 20 (root) + 21 (B) + 25 (C) + 10 (D) + 12 (E) = 88 tADA
    expect(json.data.totalReserved).toBe('88000000');
    expect(json.data.activeMissionCount).toBe(5);
  });

  it('6. closes root mission while children remain ACTIVE', async () => {
    const { status, json } = await postJson<{
      ok: boolean;
      data: Operation;
    }>(`/api/missions/${rootId}/close`, {
      operationId: randomUUID(),
    });

    expect(status).toBe(200);
    expect(json.data.paymentState).toBe('CONFIRMED');

    const { json: listJson } = await getJson<{
      ok: boolean;
      data: { missions: MissionView[] };
    }>('/api/missions');

    const byId = new Map(listJson.data.missions.map((m) => [m.id, m]));
    expect(byId.get(rootId)?.status).toBe('CLOSED');
    expect(byId.get(childBId)?.status).toBe('ACTIVE');
    expect(byId.get(childCId)?.status).toBe('ACTIVE');
    expect(byId.get(childDId)?.status).toBe('ACTIVE');
    expect(byId.get(grandchildEId)?.status).toBe('ACTIVE');
  });

  it('7. enforces idempotency replay and rejects conflicting payloads with same operationId', async () => {
    // This case owns its mission on purpose (audit §2.2 / AL-09): it used to pay from child D,
    // whose UTxO had been consumed by the cascade of case 6, so the first payment answered 409
    // before idempotency was ever exercised. Creating a dedicated root here makes the case
    // independent of the previous ones, so it passes alone (`-t '7.'`) and inside the suite.
    const ownMissionRes = await postJson<{
      ok: boolean;
      data: { operation: Operation; mission: MissionView };
    }>('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress: TEST_ACTORS.O.address,
      agentId: 'IDEMPOTENCY',
      amount: '20000000',
      policy: {
        maxPayment: '5000000',
        recipients: [TEST_ACTORS.V2.address],
        expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
        mayDelegate: false,
        maxDepth: 0,
      },
    });
    expect(ownMissionRes.status).toBe(201);
    expect(ownMissionRes.json.data.operation.paymentState).toBe('CONFIRMED');
    const payFromId = ownMissionRes.json.data.mission.id;

    const fixedOpId = randomUUID();
    const first = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${payFromId}/pay`,
      {
        operationId: fixedOpId,
        recipient: TEST_ACTORS.V2.address,
        amount: '2000000',
      },
    );
    expect(first.status).toBe(200);
    expect(first.json.data.paymentState).toBe('CONFIRMED');
    expect(first.json.data.txHash).toBeTruthy();

    const replay = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${payFromId}/pay`,
      {
        operationId: fixedOpId,
        recipient: TEST_ACTORS.V2.address,
        amount: '2000000',
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.json.data.txHash).toBe(first.json.data.txHash);

    // The replay must not move money a second time.
    const { json: afterReplay } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${payFromId}`,
    );
    expect(afterReplay.data.reserved).toBe('18000000');

    const conflict = await postJson<{ ok: boolean; error: { code: string } }>(
      `/api/missions/${payFromId}/pay`,
      {
        operationId: fixedOpId,
        recipient: TEST_ACTORS.V2.address,
        amount: '3000000',
      },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('8. a mission whose parent was closed keeps its budget and can still pay', async () => {
    // Counterpart of case 6 (AL-04 effect / AL-10): the root was closed there; D must keep its
    // own 10 tADA, its live UTxO and its spending capability.
    const { json: dView } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childDId}`,
    );
    expect(dView.data.status).toBe('ACTIVE');
    expect(dView.data.reserved).toBe('10000000');
    expect(dView.data.utxo).not.toBeNull();

    const pay = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${childDId}/pay`,
      {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V2.address,
        amount: '2000000',
      },
    );
    expect(pay.status).toBe(200);
    expect(pay.json.data.paymentState).toBe('CONFIRMED');

    const { json: dAfter } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childDId}`,
    );
    expect(dAfter.data.reserved).toBe('8000000');
    expect(dAfter.data.status).toBe('ACTIVE');
  });
});
