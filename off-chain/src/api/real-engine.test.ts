import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustodialKeyring,
  DemeterBlockfrostProvider,
  LocalKeyRegistry,
} from '../chain/index.js';
import { submitAndConfirm } from '../chain/settlement.js';
import type { ChainPort, ChainUtxo, MissionView } from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';
import { verifyCloseSettled } from './close-cascade.js';

/**
 * Preprod wiring of the API without touching the network: a Demeter provider whose reads are
 * stubbed (empty wallets). Checks custody, auth and guard rails; real submission is covered by
 * the preprod smoke run, not here.
 */
const ADMIN = 'test-admin-token';

describe('C04 preprod real engine (ADR-001 D2–D5)', () => {
  let call: <T = any>(m: string, p: string, o?: { token?: string; body?: unknown }) => Promise<{ status: number; json: { ok: boolean; data: T; error?: { code: string } } }>;
  let close: () => Promise<void>;
  let store: SqliteMissionStore;
  let keyring: CustodialKeyring;
  let auditReads = 0;

  beforeAll(async () => {
    const chain = new DemeterBlockfrostProvider({
      indexerUrl: 'http://127.0.0.1:9/unused',
      apiKey: 'unused',
      network: 'preprod',
    });
    const empty = async (): Promise<ChainUtxo[]> => [];
    Object.assign(chain, {
      listAddressUtxos: empty,
      getOutputState: async () => {
        auditReads++;
        return { state: 'UNKNOWN', utxo: null };
      },
      getUtxo: async () => null,
      chainTip: async () => ({ slot: 1, timeMs: Date.now() }),
    });
    store = new SqliteMissionStore(':memory:');
    keyring = await CustodialKeyring.create(store, 'preprod');
    // A legacy organization with simulated wallets (Phase 1 data)
    await store.ensureOrganization('legacy', 'Legacy');
    await store.linkClientTreasury({
      orgId: 'legacy',
      network: 'preprod',
      ownerPkh: 'a'.repeat(56),
      returnAddress: 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000023',
    });

    const app = createApp({
      network: 'preprod',
      mode: 'preprod',
      chain,
      store,
      registry: new LocalKeyRegistry(),
      authToken: ADMIN,
      keyring,
    });
    const started = await new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        resolve({
          baseUrl: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    });
    close = started.close;
    call = async (method, path, opts = {}) => {
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
      const res = await fetch(`${started.baseUrl}${path}`, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
  });

  afterAll(async () => {
    await close();
    store.close();
  });

  it('requires authentication on preprod', async () => {
    expect((await call('GET', '/api/orgs')).status).toBe(401);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('creates owners and agents with real HD keys from separate roots', async () => {
    const created = await call('POST', '/api/orgs', {
      token: ADMIN,
      body: { orgId: 'fravega', name: 'Fravega' },
    });
    expect(created.status).toBe(201);
    expect(created.json.data.simulatedKeys).toBe(false);

    const treasury = store.getTreasuryWallet('fravega', 'preprod')!;
    const sponsor = store.getSponsorWalletSync('fravega', 'preprod')!;
    expect(treasury.rootRef).toBe('hd-treasury-v1');
    expect(sponsor.rootRef).toBe('hd-sponsor-v1');
    expect(treasury.treasuryAddress).toBe(keyring.account('treasury', treasury.accountIndex).address);
    expect(sponsor.sponsorAddress).toBe(keyring.account('sponsor', sponsor.accountIndex).address);

    const agent = await call('POST', '/api/orgs/fravega/agents', {
      token: created.json.data.clientCredential.token,
      body: { agentId: 'fravega-buyer' },
    });
    expect(agent.status).toBe(201);
    expect(agent.json.data.simulatedKeys).toBe(false);
    expect(agent.json.data.agent.rootRef).toBe('hd-agent-v1');
    expect(agent.json.data.agent.address).toBe(
      keyring.account('agent', agent.json.data.agent.accountIndex).address,
    );

    // Nothing simulated is listed on a real network
    const listed = await call('GET', '/api/orgs?includeArchived=true', { token: ADMIN });
    expect(listed.json.data.map((o: { orgId: string }) => o.orgId)).toEqual(['fravega']);
    expect((await call('GET', '/api/orgs/legacy/debug', { token: ADMIN })).status).toBe(404);

    const debug = await call('GET', '/api/orgs/fravega/debug', { token: ADMIN });
    expect(debug.json.data.simulatedKeys).toBe(false);
    expect(JSON.stringify(debug.json)).not.toMatch(/mnemonic/i);
  });

  it('refuses simulated organizations and fake missions', async () => {
    const root = await call('POST', '/api/missions/root?orgId=legacy', {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        agentId: 'x',
        amount: '10000000',
        policy: { maxPayment: '1000000', recipients: [], expiryMs: Date.now() + 3_600_000, mayDelegate: false, maxDepth: 0 },
      },
    });
    expect(root.status).toBe(409);
    expect(root.json.error?.code).toBe('ORG_KEYS_SIMULATED');

    const pay = await call('POST', '/api/missions/nope/pay', {
      token: ADMIN,
      body: { operationId: randomUUID(), recipient: keyring.account('treasury', 9).address, amount: '1000000' },
    });
    expect(pay.json.ok).toBe(false);
    expect(pay.json.error?.code).toBe('MISSION_NOT_FOUND');
  });

  /**
   * AL-09 regression. Reproduction recorded by the audit: with empty wallets, the same
   * CreateRoot (10 tADA, no `agentId`, valid recipient, absolute expiry) repeated under an
   * identical operationId used to allocate a brand-new HD mission key on every attempt, so
   * `listAgents(orgId)` went 1 -> 2 -> 3 rows without a single transaction being sent.
   *
   * Correct order: authorize the principal, normalize the payload, consult idempotency, and
   * only then derive keys and check mutable preconditions.
   */
  it('AL-09: replaying the same CreateRoot UUID never allocates another mission key', async () => {
    const recipient = keyring.account('treasury', 7).address;
    const body = {
      operationId: randomUUID(),
      amount: '10000000',
      policy: {
        maxPayment: '1000000',
        recipients: [recipient],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: false,
        maxDepth: 0,
      },
    };

    const agentsBefore = store.listAgents('fravega').length;

    const first = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterFirst = store.listAgents('fravega').length;

    const second = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterSecond = store.listAgents('fravega').length;

    const third = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterThird = store.listAgents('fravega').length;

    // The wallets are empty, so no attempt can produce a transaction.
    expect(first.json.ok).toBe(false);
    expect(first.json.error?.code).toBe('INSUFFICIENT_FUNDS');

    // The first attempt may allocate at most one key; the replays must allocate none.
    expect(agentsAfterFirst).toBeLessThanOrEqual(agentsBefore + 1);
    expect(agentsAfterSecond).toBe(agentsAfterFirst);
    expect(agentsAfterThird).toBe(agentsAfterFirst);

    // And the replays answer with the stored operation, not with a new attempt.
    for (const replay of [second, third]) {
      expect(replay.status).toBeLessThan(500);
      const op = (replay.json.data as { operation?: { operationId: string; paymentState: string } })
        ?.operation;
      if (op) {
        expect(op.operationId).toBe(body.operationId);
        expect(['FAILED', 'CREATED', 'UNKNOWN']).toContain(op.paymentState);
      }
    }
  });

  it('splits top-ups 90/10 by default and fails cleanly with an empty distributor', async () => {
    const dist = await call('GET', '/api/admin/distributor', { token: ADMIN });
    expect(dist.json.data.address).toBe(keyring.distributor().address);
    expect(dist.json.data.sponsorShareBps).toBe(1000);

    const topup = await call('POST', '/api/admin/test-topups', {
      token: ADMIN,
      body: { topupId: 'tu-1', orgId: 'fravega', totalLovelace: '100000000' },
    });
    expect(topup.json.ok).toBe(false);
    expect(topup.json.error?.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('AL-10: real-engine close resolves full branch bottom-up and never closes on UNKNOWN chain data', async () => {
    const treasury = store.getTreasuryWallet('fravega', 'preprod')!;
    const sponsor = store.getSponsorWalletSync('fravega', 'preprod')!;
    const agent = store.listAgents('fravega')[0]!;
    const rootId = '11'.repeat(32);
    const childId = '22'.repeat(32);
    const grandchildId = '33'.repeat(32);
    const recipient = keyring.account('treasury', 5).address;
    const basePolicy = {
      maxPayment: '2000000',
      recipients: [recipient],
      expiryMs: Date.now() + 3_600_000,
      mayDelegate: true,
      maxDepth: 3,
    };
    const nowIso = new Date().toISOString();

    await store.upsertMission({
      id: rootId,
      rootId,
      parentId: null,
      ownerPkh: treasury.treasuryPkh,
      ownerReturnAddress: treasury.treasuryAddress,
      sponsorAddress: sponsor.sponsorAddress,
      agentPkh: agent.keyHash,
      depth: 0,
      policy: basePolicy,
      asset: 'lovelace',
      reserved: '30000000',
      minContinuation: '1500000',
      spendable: '28500000',
      utxo: { txHash: 'aa'.repeat(32), outputIndex: 0 },
      status: 'ACTIVE',
      observedAt: nowIso,
    });
    await store.upsertMission({
      id: childId,
      rootId,
      parentId: rootId,
      ownerPkh: treasury.treasuryPkh,
      ownerReturnAddress: treasury.treasuryAddress,
      sponsorAddress: sponsor.sponsorAddress,
      agentPkh: agent.keyHash,
      depth: 1,
      policy: basePolicy,
      asset: 'lovelace',
      reserved: '15000000',
      minContinuation: '1500000',
      spendable: '13500000',
      utxo: { txHash: 'bb'.repeat(32), outputIndex: 0 },
      status: 'ACTIVE',
      observedAt: nowIso,
    });
    await store.upsertMission({
      id: grandchildId,
      rootId,
      parentId: childId,
      ownerPkh: treasury.treasuryPkh,
      ownerReturnAddress: treasury.treasuryAddress,
      sponsorAddress: sponsor.sponsorAddress,
      agentPkh: agent.keyHash,
      depth: 2,
      policy: { ...basePolicy, mayDelegate: false },
      asset: 'lovelace',
      reserved: '5000000',
      minContinuation: '1500000',
      spendable: '3500000',
      utxo: { txHash: 'cc'.repeat(32), outputIndex: 0 },
      status: 'ACTIVE',
      observedAt: nowIso,
    });

    const closeRes = await call<any>('POST', `/api/missions/${rootId}/close`, {
      token: ADMIN,
      body: { operationId: randomUUID() },
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.data.paymentState).toBe('UNKNOWN');
    const cascade = closeRes.json.data.result.cascade;
    expect(cascade.totalNodes).toBe(3);
    expect(cascade.completedNodes).toBe(0);
    expect(cascade.pendingNodes).toBe(3);
    // Ordered leaves-first (grandchild -> child -> root), with full mission IDs in sub-ops.
    expect(cascade.nodes.map((n: any) => n.missionId)).toEqual([grandchildId, childId, rootId]);
    expect(cascade.nodes[0].operationId).toContain(grandchildId);
    expect(cascade.nodes[0].status).toBe('UNKNOWN');

    // None of the missions were marked CLOSED on missing chain data.
    expect((await store.getMission(grandchildId))?.status).toBe('ACTIVE');
    expect((await store.getMission(childId))?.status).toBe('ACTIVE');
    expect((await store.getMission(rootId))?.status).toBe('ACTIVE');
  });

  // Continue the preceding AL-10 fixture. The first lookup failed BEFORE building a tx.
  it('Audit: real engine can actually re-read the UTxO on a later request before signing', async () => {
    const previous = auditReads;
    const rootId = '11'.repeat(32);
    const retry = await call<any>('POST', `/api/missions/${rootId}/close`, {
      token: ADMIN,
      body: { operationId: randomUUID() },
    });
    console.log('Audit: real engine second request', retry.status, retry.json.error?.code,
      'initial reads', previous, 'new reads', auditReads - previous);
    expect(previous).toBeGreaterThan(0);
    expect(auditReads).toBeGreaterThan(previous);
  });

  it('verifyCloseSettled proves spend from confirmedTx.inputs even when stale getUtxo returns the old UTxO', async () => {
    const missionUtxoRef = { txHash: '1'.repeat(64), outputIndex: 1 };
    const closeTxHash = '2'.repeat(64);
    const ownerReturnAddress = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000010';
    const policyId = 'a'.repeat(56);
    const missionId = 'b'.repeat(64);

    const mission = {
      id: missionId,
      rootId: missionId,
      parentId: null,
      ownerPkh: 'c'.repeat(56),
      ownerReturnAddress,
      sponsorAddress: 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000020',
      agentPkh: 'd'.repeat(56),
      depth: 0,
      policy: {
        maxPayment: '10000000',
        recipients: [ownerReturnAddress],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: false,
        maxDepth: 1,
      },
      reserved: '10000000',
      minContinuation: '3081650',
      spendable: '6918350',
      utxo: missionUtxoRef,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    } satisfies MissionView;

    const staleChain = {
      getUtxo: async () => ({
        ref: missionUtxoRef,
        address: 'addr_test1script',
        lovelace: '10000000',
        assets: { [`${policyId}${missionId}`]: '1' },
      }),
      getConfirmedTx: async () => ({
        txHash: closeTxHash,
        network: 'preprod' as const,
        inputs: [missionUtxoRef],
        outputs: [
          {
            ref: { txHash: closeTxHash, outputIndex: 0 },
            address: ownerReturnAddress,
            lovelace: '10000000',
            assets: {},
          },
        ],
        fee: '591917',
      }),
    } as unknown as ChainPort;

    const proven = await verifyCloseSettled({
      chain: staleChain,
      policyId,
      mission,
      txHash: closeTxHash,
    });
    expect(proven).toEqual({ proven: true, returnedLovelace: '10000000' });

    const missingInput = await verifyCloseSettled({
      chain: staleChain,
      policyId,
      mission,
      txHash: closeTxHash,
      confirmedTx: {
        txHash: closeTxHash,
        network: 'preprod',
        inputs: [{ txHash: '9'.repeat(64), outputIndex: 0 }],
        outputs: [
          {
            ref: { txHash: closeTxHash, outputIndex: 0 },
            address: ownerReturnAddress,
            lovelace: '10000000',
            assets: {},
          },
        ],
        fee: '591917',
      },
    });
    expect(missingInput).toEqual({
      proven: false,
      reason: 'the mission UTxO is still unspent on chain',
    });
  });

  it('Audit: temporary read error following inclusion does not abandon settlement', async () => {
    const txHash = '3'.repeat(64);
    let calls = 0;
    let sends = 0;
    const provider = {
      submit: async () => { sends++; return txHash; },
      transactionStatus: async () => 'CONFIRMED',
      getConfirmedTx: async () => {
        if (++calls === 1) throw new Error('transient read timeout');
        return { txHash, inputs: [{}], outputs: [{}] };
      },
    } as unknown as ChainPort;
    const result = await submitAndConfirm(provider, 'deadbeef', { evaluateFirst: false, pollIntervalMs: 1 });
    expect(sends).toBe(1);
    expect(result.ok && result.data.confirmedTx?.outputs.length).toBe(1);
  });

  it('Audit: a long readback gap preserves hash and does not resubmit', async () => {
    const txHash = '3'.repeat(64);
    let reads = 0;
    let sends = 0;
    const provider = {
      submit: async () => { sends++; return txHash; },
      transactionStatus: async () => 'CONFIRMED',
      getConfirmedTx: async () => { ++reads; return null; },
    } as unknown as ChainPort;
    const result = await submitAndConfirm(provider, 'deadbeef', { evaluateFirst: false, pollIntervalMs: 1 });
    console.log('Audit: exhausted reads', reads, 'submits', sends,
      'state', result.ok && result.data.status, 'missing detail', result.ok && !result.data.confirmedTx);
    expect(sends).toBe(1);
    expect(result.ok && result.data.txHash).toBe(txHash);
  });

  it('Audit: incomplete inputs plus unknown UTxO are insufficient evidence', async () => {
    const txHash = '2'.repeat(64);
    const mission = {
      utxo: { txHash: '1'.repeat(64), outputIndex: 0 },
      ownerReturnAddress: 'test-owner',
      reserved: '10000000',
      id: 'b'.repeat(64),
    } as MissionView;
    const evidence = await verifyCloseSettled({
      chain: { getUtxo: async () => null } as unknown as ChainPort,
      policyId: 'a'.repeat(56),
      mission,
      txHash,
      confirmedTx: {
        txHash, network: 'preprod', fee: '500000', inputs: [],
        outputs: [{ ref: { txHash, outputIndex: 0 }, address: mission.ownerReturnAddress,
          lovelace: mission.reserved, assets: {} }],
      },
    });
    expect(evidence.proven).toBe(false);
  });

  it('submitAndConfirm retries getConfirmedTx briefly when indexer lags behind transactionStatus CONFIRMED', async () => {
    const txHash = '3'.repeat(64);
    let getConfirmedCalls = 0;
    const laggingChain = {
      submit: async () => txHash,
      transactionStatus: async () => 'CONFIRMED' as const,
      getConfirmedTx: async () => {
        getConfirmedCalls += 1;
        if (getConfirmedCalls === 1) return null;
        if (getConfirmedCalls === 2) {
          return { txHash, network: 'preprod' as const, inputs: [], outputs: [], fee: '500000' };
        }
        return {
          txHash,
          network: 'preprod' as const,
          inputs: [{ txHash: '4'.repeat(64), outputIndex: 0 }],
          outputs: [
            {
              ref: { txHash, outputIndex: 0 },
              address: 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000010',
              lovelace: '10000000',
              assets: {},
            },
          ],
          fee: '500000',
        };
      },
    } as unknown as ChainPort;

    const settled = await submitAndConfirm(laggingChain, 'deadbeef', {
      evaluateFirst: false,
      maxAttempts: 2,
      pollIntervalMs: 5,
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.data.status).toBe('CONFIRMED');
    expect(settled.data.confirmedTx?.outputs.length).toBe(1);
    expect(getConfirmedCalls).toBe(3);
  });
});
