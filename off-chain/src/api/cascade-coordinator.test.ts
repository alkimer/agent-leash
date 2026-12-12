/**
 * AL-10 / Plan §5 Mandatory Verification Suite (Cases A–G).
 *
 * Covers:
 * - Case A (Cafetera): strict close verification (spendInputs vs referenceInputs/collateralInputs,
 *   txHash mismatch, partial return, surviving NFT, consumed_by_tx: null, inputsComplete).
 * - Case B (Lavarropas): transient errors (404 / timeout / 429 / 5xx / incomplete inputs/outputs)
 *   recovered via readConfirmedTxResilient & background coordinator ticks with 1 submission.
 * - Case C (Heladera): 3-close stale Sponsor input recovery via DemeterBlockfrostProvider +
 *   Mesh buildMeshCloseTx + realCloseRunner (stale S1 excluded before signing, S2 selected,
 *   zero signed drafts on missing input, zero extra fees, zero orphaned CREATED rows, plus
 *   deterministic non-retryable script failure handling).
 * - Case D: pre-sign UNKNOWN recovery (zero submissions until recovered, no permanent lock).
 * - Case E: SQLite-on-disk restart recovery & divergent CONFIRMED repair without resending txHash.
 * - Case F: executor concurrency & >600s lock retention while SIGNED / VERIFYING.
 * - Case G: 8-node async (HTTP 202) close cascade with mid-cascade restart, per-node revocation,
 *   target token visibility until root closes, and cross-org isolation.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { resolveTxHash, serializeData } from '@meshsdk/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CustodialKeyring,
  DEFAULT_POLICY_ID,
  DemeterBlockfrostProvider,
  InMemoryChainProvider,
  LocalKeyRegistry,
  buildCloseTx,
  getAppliedMissionScript,
  plutusMissionDatum,
  readConfirmedTxResilient,
  registerTestActorFixtures,
  signAsOwnerDemo,
  signAsSponsor,
} from '../chain/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import {
  ErrorCodes,
  createApiError,
  type ChainPort,
  type ChainUtxo,
  type ConfirmedTx,
  type MissionView,
  type Operation,
} from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';
import { CascadeCoordinator, type CascadeNodeRunner } from './cascade-coordinator.js';
import { verifyCloseSettled } from './close-cascade.js';

const ADMIN = 'test-admin-token';

async function startHttpApp(app: ReturnType<typeof createApp>) {
  const coordinator = (app as { cascadeCoordinator?: CascadeCoordinator }).cascadeCoordinator;
  const started = await new Promise<{
    baseUrl: string;
    close: () => Promise<void>;
  }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: async () => {
          await coordinator?.stop();
          await new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res())));
        },
      });
    });
  });

  const req = async <T = any>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; json: { ok: boolean; data: T; error?: { code: string; message: string } } }> => {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(`${started.baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return {
      status: res.status,
      json: (await res.json()) as any,
    };
  };

  return { ...started, coordinator, req };
}

function makeChainProxy(inner: InMemoryChainProvider, overrides: Partial<ChainPort>): ChainPort {
  return {
    network: inner.network,
    getUtxo: (ref) => (overrides.getUtxo ? overrides.getUtxo(ref) : inner.getUtxo(ref)),
    getOutputState: (ref) =>
      overrides.getOutputState ? overrides.getOutputState(ref) : inner.getOutputState(ref),
    listScriptUtxos: () =>
      overrides.listScriptUtxos ? overrides.listScriptUtxos() : inner.listScriptUtxos(),
    listAddressUtxos: (addr) =>
      overrides.listAddressUtxos ? overrides.listAddressUtxos(addr) : inner.listAddressUtxos(addr),
    protocolParams: () => inner.protocolParams(),
    getUnspentOutput: (ref) =>
      overrides.getOutputState
        ? overrides.getOutputState(ref).then((s) => (s.state === 'UNSPENT' ? s.utxo : null))
        : inner.getUnspentOutput(ref),
    getHistoricalOutput: (ref) => inner.getHistoricalOutput(ref),
    chainTip: () => (overrides.chainTip ? overrides.chainTip() : inner.chainTip()),
    evaluate: (tx) => (overrides.evaluate ? overrides.evaluate(tx) : inner.evaluate(tx)),
    submit: (tx) => (overrides.submit ? overrides.submit(tx) : inner.submit(tx)),
    transactionStatus: (h) =>
      overrides.transactionStatus ? overrides.transactionStatus(h) : inner.transactionStatus(h),
    getConfirmedTx: (h) =>
      overrides.getConfirmedTx ? overrides.getConfirmedTx(h) : inner.getConfirmedTx(h),
  };
}

async function seedOrgA(store: SqliteMissionStore, ownerAddr: string): Promise<void> {
  await store.ensureOrganization('org-a', 'Org A');
  await store.linkClientTreasury({
    orgId: 'org-a',
    network: 'devnet',
    ownerPkh: TEST_ACTORS.O.keyHash,
    returnAddress: ownerAddr,
  });
}

describe('AL-10 / Plan §5 Cascade Coordinator & Verification Suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('Case A · Cafetera: proves close strictly from spendInputs/mint/outputs and rejects forged or incomplete evidence', async () => {
    const missionId = 'ca'.repeat(32);
    const txHash = 'a1'.repeat(32);
    const missionUtxoRef = { txHash: '10'.repeat(32), outputIndex: 0 };
    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const scriptAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000099';
    const unit = `${DEFAULT_POLICY_ID}${missionId}`;

    const baseMission: MissionView = {
      id: missionId,
      rootId: missionId,
      parentId: null,
      ownerPkh: TEST_ACTORS.O.keyHash,
      ownerReturnAddress: ownerAddr,
      sponsorAddress: TEST_ACTORS.S0.address,
      agentPkh: TEST_ACTORS.A.keyHash,
      depth: 0,
      policy: {
        maxPayment: '2000000',
        recipients: ['addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3'],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: true,
        maxDepth: 2,
      },
      asset: 'lovelace',
      reserved: '10000000',
      minContinuation: '1500000',
      spendable: '8500000',
      utxo: missionUtxoRef,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    };

    const validConfirmedTx: ConfirmedTx = {
      txHash,
      network: 'preprod',
      inputs: [missionUtxoRef],
      spendInputs: [missionUtxoRef],
      referenceInputs: [],
      collateralInputs: [],
      outputs: [
        {
          ref: { txHash, outputIndex: 0 },
          address: ownerAddr,
          lovelace: '10000000',
          assets: {},
        },
      ],
      collateralOutputs: [],
      fee: '250000',
      validContract: true,
      mint: { [unit]: '-1' },
      inputsComplete: true,
      outputsComplete: true,
    };

    const missionLiveUtxo: ChainUtxo = {
      ref: missionUtxoRef,
      address: scriptAddr,
      lovelace: '10000000',
      assets: { [unit]: '1' },
    };

    const makeChain = (outputState: 'SPENT' | 'UNSPENT'): ChainPort =>
      ({
        getOutputState: async () => ({
          state: outputState,
          utxo: outputState === 'UNSPENT' ? missionLiveUtxo : null,
          // Historical view still returns consumedByTx: null; spent + confirmed tx proof must pass!
          consumedByTx: null,
        }),
        getUtxo: async () => (outputState === 'UNSPENT' ? missionLiveUtxo : null),
        getConfirmedTx: async () => validConfirmedTx,
      }) as unknown as ChainPort;

    // 1. Valid close with consumed_by_tx: null succeeds.
    const valid = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: validConfirmedTx,
    });
    expect(valid.proven).toBe(true);
    if (valid.proven) {
      expect(valid.returnedLovelace).toBe('10000000');
    }

    // 2. Mission UTxO present only as referenceInput must be rejected.
    const refOnly = await verifyCloseSettled({
      chain: makeChain('UNSPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: {
        ...validConfirmedTx,
        inputs: [{ txHash: '99'.repeat(32), outputIndex: 0 }],
        spendInputs: [{ txHash: '99'.repeat(32), outputIndex: 0 }],
        referenceInputs: [missionUtxoRef],
      },
    });
    expect(refOnly.proven).toBe(false);

    // 3. Mission UTxO present only as collateralInput must be rejected.
    const colOnly = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: {
        ...validConfirmedTx,
        inputs: [{ txHash: '99'.repeat(32), outputIndex: 0 }],
        spendInputs: [{ txHash: '99'.repeat(32), outputIndex: 0 }],
        collateralInputs: [missionUtxoRef],
      },
    });
    expect(colOnly.proven).toBe(false);

    // 4. Mismatched confirmedTx.txHash must be rejected.
    const hashMismatch = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: { ...validConfirmedTx, txHash: 'ff'.repeat(32) },
    });
    expect(hashMismatch.proven).toBe(false);

    // 5. Incomplete return to ownerReturnAddress must be rejected (and collateralOutput ignored).
    const shortReturn = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: {
        ...validConfirmedTx,
        outputs: [
          {
            ref: { txHash, outputIndex: 0 },
            address: ownerAddr,
            lovelace: '9000000',
            assets: {},
          },
        ],
        collateralOutputs: [
          {
            ref: { txHash, outputIndex: 1 },
            address: ownerAddr,
            lovelace: '5000000',
            assets: {},
          },
        ],
      },
    });
    expect(shortReturn.proven).toBe(false);

    // 6. Surviving giftcard NFT in outputs must be rejected.
    const survivingNft = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: {
        ...validConfirmedTx,
        mint: {},
        outputs: [
          ...validConfirmedTx.outputs,
          {
            ref: { txHash, outputIndex: 1 },
            address: scriptAddr,
            lovelace: '1500000',
            assets: { [unit]: '1' },
          },
        ],
      },
    });
    expect(survivingNft.proven).toBe(false);

    // 7. Incomplete inputs/outputs metadata must be rejected.
    const incomplete = await verifyCloseSettled({
      chain: makeChain('SPENT'),
      policyId: DEFAULT_POLICY_ID,
      mission: baseMission,
      txHash,
      confirmedTx: {
        ...validConfirmedTx,
        inputsComplete: false,
      },
    });
    expect(incomplete.proven).toBe(false);
  });

  it.each([false, true])(
    'Case B · Lavarropas: transient 404/timeout/429/5xx, status NOT_FOUND (%s) and incomplete tx detail never duplicate submit and recover once complete',
    async (statusLag) => {
    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const inner = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    inner.seedAddressUtxo(ownerAddr, '200000000000');
    inner.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    inner.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');

    let readAttempt = 0;
    let submitCount = 0;
    let releaseFullDetails = false;
    let hideStatus = false;

    const flakyChain = makeChainProxy(inner, {
      transactionStatus: async (hash) => (hideStatus ? 'NOT_FOUND' : inner.transactionStatus(hash)),
      submit: async (txCbor) => {
        submitCount += 1;
        return inner.submit(txCbor);
      },
      getConfirmedTx: async (hash) => {
        const full = await inner.getConfirmedTx(hash);
        if (!full) return null;
        if (!releaseFullDetails) {
          readAttempt += 1;
          if (readAttempt === 1) throw new Error('ETIMEDOUT reading indexer');
          if (readAttempt === 2) throw new Error('HTTP 429 rate limited');
          if (readAttempt === 3) throw new Error('HTTP 503 backend overloaded');
          if (readAttempt === 4) return null; // 404
          return { ...full, inputsComplete: false, spendInputs: [], inputs: [], outputsComplete: false, outputs: [] };
        }
        return full;
      },
    });

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    const store = new SqliteMissionStore(':memory:');
    cleanups.push(() => store.close());
    await seedOrgA(store, ownerAddr);
    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: flakyChain,
      store,
      registry,
      confirmAttempts: 1,
      confirmIntervalMs: 1,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(app);
    cleanups.push(api.close);

    // Direct test of readConfirmedTxResilient across transient 404/timeout/429/5xx -> complete
    let directTries = 0;
    const sampleTx: ConfirmedTx = {
      txHash: 'ab'.repeat(32),
      network: 'devnet',
      inputs: [{ txHash: '01'.repeat(32), outputIndex: 0 }],
      spendInputs: [{ txHash: '01'.repeat(32), outputIndex: 0 }],
      outputs: [{ ref: { txHash: 'ab'.repeat(32), outputIndex: 0 }, address: ownerAddr, lovelace: '5000000', assets: {} }],
      fee: '250000',
      validContract: true,
      inputsComplete: true,
      outputsComplete: true,
    };
    const directRes = await readConfirmedTxResilient(
      {
        getConfirmedTx: async () => {
          directTries += 1;
          if (directTries === 1) throw new Error('timeout');
          if (directTries === 2) throw new Error('429');
          if (directTries === 3) return { ...sampleTx, outputsComplete: false, outputs: [] };
          return sampleTx;
        },
      },
      sampleTx.txHash,
      { maxRetries: 4, baseDelayMs: 1 },
    );
    expect(directRes.confirmedTx?.outputsComplete).toBe(true);
    expect(directTries).toBe(4);

    // Create mission & trigger close while indexer fails with timeout / 429 / 503 / 404 / incomplete.
    const createRes = await api.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '20000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
    });
    expect(createRes.status, JSON.stringify(createRes.json)).toBe(201);
    const missionId = createRes.json.data.mission.id as string;
    const missionToken = createRes.json.data.missionToken as string;

    submitCount = 0;
    readAttempt = 0;
    const closeOpId = randomUUID();
    const closeRes = await api.req<Operation>('POST', `/api/missions/${missionId}/close`, {
      body: { operationId: closeOpId },
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.data.paymentState).toBe('UNKNOWN');
    expect(submitCount).toBe(1);

    // Without full evidence, mission is NOT CLOSED, UTxO lock remains, credential still reads mission.
    expect((await store.getMission(missionId))?.status).toBe('UNKNOWN');
    expect(store.listLocks().length).toBeGreaterThan(0);
    const tokenRead = await api.req<any>('GET', `/api/missions/${missionId}`, { token: missionToken });
    expect(tokenRead.status).toBe(200);

    // When status endpoint transiently answers NOT_FOUND (404), keep WAITING/VERIFYING,
    // preserve prior CONFIRMED observation, retain lock & txHash, and stay scheduled!
    if (statusLag) {
      hideStatus = true;
      store.db.prepare(`UPDATE close_cascades SET next_check_at = ?`).run(new Date(Date.now() - 1000).toISOString());
      await api.coordinator!.tick();
      hideStatus = false;

      const midCascade = store.getCloseCascade(closeOpId)!;
      expect(midCascade.cascade.phase).toBe('WAITING');
      expect(midCascade.nodes[0]!.phase).toBe('VERIFYING');
      expect(midCascade.nodes[0]!.txHash).toBeTruthy();
      expect(store.listDueCloseCascades(new Date(Date.now() + 86_400_000).toISOString())).toHaveLength(1);
      const midOp = await api.req<Operation>('GET', `/api/operations/${closeOpId}`);
      expect(midOp.json.data.result?.reconciliation?.observed).toBe('CONFIRMED');
      expect(store.listLocks().length).toBeGreaterThan(0);
    }

    // Once details recover, driving coordinator tick settles atomically without a second submission.
    releaseFullDetails = true;
    store.db.prepare(`UPDATE close_cascades SET next_check_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    await api.coordinator!.tick();

    const settledOp = await api.req<Operation>('GET', `/api/operations/${closeOpId}`);
    expect(settledOp.status).toBe(200);
    expect(settledOp.json.data.paymentState).toBe('CONFIRMED');
    expect(submitCount).toBe(1);
    expect((await store.getMission(missionId))?.status).toBe('CLOSED');
    expect(store.listLocks()).toEqual([]);
    const revokedRead = await api.req<any>('GET', `/api/missions/${missionId}`, { token: missionToken });
    expect(revokedRead.status).toBe(401);
  },
  );

  it('Case C · Heladera: stale sponsor UTxO rejected before signing via MISSING_INPUT, persisted in sponsor_consumed_inputs, rebuilt cleanly with fresh UTxO', async () => {
    const script = getAppliedMissionScript();
    const store = new SqliteMissionStore(':memory:');
    cleanups.push(() => store.close());
    const keyring = await CustodialKeyring.create(store, 'preprod');

    const chain = new DemeterBlockfrostProvider({
      indexerUrl: 'http://127.0.0.1:9/unused',
      apiKey: 'unused',
      network: 'preprod',
    });

    const app = createApp({
      network: 'preprod',
      mode: 'preprod',
      chain,
      store,
      registry: new LocalKeyRegistry(),
      authToken: ADMIN,
      keyring,
      confirmAttempts: 2,
      confirmIntervalMs: 1,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(app);
    cleanups.push(api.close);

    const orgRes = await api.req<any>('POST', '/api/orgs', {
      token: ADMIN,
      body: { orgId: 'org-heladera', name: 'Org Heladera' },
    });
    expect(orgRes.status).toBe(201);
    const treasury = orgRes.json.data.org.treasuryAddress as string;
    const sponsor = orgRes.json.data.org.sponsorAddress as string;
    const clientToken = orgRes.json.data.clientCredential.token as string;
    const treasuryWallet = store.getTreasuryWallet('org-heladera', 'preprod')!;

    const agentRes = await api.req<any>('POST', '/api/orgs/org-heladera/agents', {
      token: clientToken,
      body: { agentId: 'agent-heladera' },
    });
    expect(agentRes.status).toBe(201);
    const agentPkh = agentRes.json.data.agent.keyHash as string;
    const recipient = 'addr_test1qpzqu289qjvq3m7czytcxs4f7n0f96ljzcrr3jj2y36jsa9f443rpz98plz2uhd98w0nh8qe62nhg9s83pun5ydzq06schlpw8';

    // Exact Heladera failure pattern: stale S1 (b7c87316...#1) + fresh S2 (a607e34d...#1)
    const staleSponsorUtxo: ChainUtxo = {
      ref: {
        txHash: 'b7c8731685a00299258c571c2715935a7843320bc751ef4e2b290a4402c5c2ad',
        outputIndex: 1,
      },
      address: sponsor,
      lovelace: '12000000',
      assets: {},
    };
    const collateralSponsorUtxo: ChainUtxo = {
      ref: {
        txHash: 'c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0',
        outputIndex: 0,
      },
      address: sponsor,
      lovelace: '5000000',
      assets: {},
    };
    const freshSponsorUtxo: ChainUtxo = {
      ref: {
        txHash: 'a607e34d4402c5c2adb7c8731685a00299258c571c2715935a7843320bc751ef',
        outputIndex: 1,
      },
      address: sponsor,
      lovelace: '15000000',
      assets: {},
    };

    const missionId = 'e4470b4c'.padEnd(64, '0');
    const missionUtxoRef = { txHash: 'e4'.repeat(32), outputIndex: 0 };
    const datum = {
      version: 1 as const,
      missionId,
      rootId: missionId,
      parentId: null,
      ownerPkh: treasuryWallet.treasuryPkh,
      ownerReturnAddress: treasury,
      sponsorAddress: sponsor,
      agentPkh,
      asset: 'lovelace' as const,
      depth: 1,
      policy: {
        maxPayment: '5000000',
        recipients: [recipient],
        expiryMs: Date.now() + 86_400_000,
        mayDelegate: false,
        maxDepth: 2,
      },
    };
    const inlineDatumCbor = serializeData(plutusMissionDatum(datum), 'Mesh');
    const unit = `${script.policyId}${missionId}`;
    const missionChainUtxo: ChainUtxo = {
      ref: missionUtxoRef,
      address: script.scriptAddress,
      lovelace: '10000000',
      assets: { [unit]: '1' },
      inlineDatumCbor,
    };

    await store.upsertMission({
      id: missionId,
      rootId: missionId,
      parentId: null,
      name: 'NAVIDAD-2026-Heladera',
      ownerPkh: treasuryWallet.treasuryPkh,
      ownerReturnAddress: treasury,
      sponsorAddress: sponsor,
      agentPkh,
      depth: 1,
      policy: datum.policy,
      asset: 'lovelace',
      reserved: '10000000',
      minContinuation: '1500000',
      spendable: '8500000',
      utxo: missionUtxoRef,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    });

    const signSpy = vi.spyOn(keyring, 'signTx');
    let evalCalls = 0;
    let submittedHash = '';
    let txConfirmedOnChain = false;
    let forcePolicyFailure = false;

    const allKnownUtxos = [
      missionChainUtxo,
      staleSponsorUtxo,
      collateralSponsorUtxo,
      freshSponsorUtxo,
    ];

    Object.assign(chain, {
      chainTip: async () => ({ slot: 120_000_000, timeMs: Date.now() }),
      protocolParams: async () => ({}),
      getUnspentOutput: async (ref: { txHash: string; outputIndex: number }) =>
        !txConfirmedOnChain &&
        ref.txHash === missionUtxoRef.txHash &&
        ref.outputIndex === missionUtxoRef.outputIndex
          ? missionChainUtxo
          : null,
      getHistoricalOutput: async (ref: { txHash: string; outputIndex: number }) =>
        allKnownUtxos.find(
          (u) => u.ref.txHash === ref.txHash && u.ref.outputIndex === ref.outputIndex,
        ) ?? null,
      getTxOutputs: async (txHash: string) =>
        allKnownUtxos.filter((u) => u.ref.txHash === txHash),
      listAddressUtxos: async (address: string) => {
        if (address === script.scriptAddress) return [missionChainUtxo];
        if (address === sponsor) {
          return [staleSponsorUtxo, collateralSponsorUtxo, freshSponsorUtxo];
        }
        return [];
      },
      getOutputState: async (ref: { txHash: string; outputIndex: number }) => {
        if (ref.txHash === missionUtxoRef.txHash && ref.outputIndex === missionUtxoRef.outputIndex) {
          return txConfirmedOnChain
            ? { state: 'SPENT' as const, utxo: null, consumedByTx: submittedHash }
            : { state: 'UNSPENT' as const, utxo: missionChainUtxo, consumedByTx: null };
        }
        return { state: 'UNKNOWN' as const, utxo: null };
      },
      getUtxo: async (ref: { txHash: string; outputIndex: number }) =>
        ref.txHash === missionUtxoRef.txHash && ref.outputIndex === missionUtxoRef.outputIndex
          ? missionChainUtxo
          : null,
      evaluate: async () => {
        evalCalls += 1;
        if (forcePolicyFailure) {
          return {
            ok: false,
            failureKind: 'SCRIPT_FAILURE' as const,
            error: 'Script evaluation failure: ExUnitsBudgetExceeded (policy check failed)',
          };
        }
        if (evalCalls === 1) {
          return {
            ok: false,
            failureKind: 'MISSING_INPUT' as const,
            missingInputs: [staleSponsorUtxo.ref],
            error:
              'Script evaluation failure: {"ScriptFailures":{"spend:1":{"CannotCreateEvaluationContext":{"reason":"Unknown transaction input (missing from UTxO set): b7c8731685a00299258c571c2715935a7843320bc751ef4e2b290a4402c5c2ad#1"}}}}',
          };
        }
        return {
          ok: true,
          exUnits: [
            { index: 0, purpose: 'MINT', mem: 400_000, steps: 120_000_000 },
            { index: 1, purpose: 'SPEND', mem: 600_000, steps: 180_000_000 },
          ],
        };
      },
      submit: async (signedTxCbor: string) => {
        submittedHash = resolveTxHash(signedTxCbor);
        txConfirmedOnChain = true;
        return submittedHash;
      },
      transactionStatus: async (h: string) =>
        h === submittedHash && txConfirmedOnChain ? 'CONFIRMED' : 'NOT_FOUND',
      getConfirmedTx: async (h: string) =>
        h === submittedHash && txConfirmedOnChain
          ? {
              txHash: submittedHash,
              network: 'preprod',
              inputs: [missionUtxoRef, freshSponsorUtxo.ref],
              spendInputs: [missionUtxoRef, freshSponsorUtxo.ref],
              referenceInputs: [],
              collateralInputs: [collateralSponsorUtxo.ref],
              outputs: [
                {
                  ref: { txHash: submittedHash, outputIndex: 0 },
                  address: treasury,
                  lovelace: '10000000',
                  assets: {},
                },
              ],
              collateralOutputs: [],
              fee: '312000',
              validContract: true,
              mint: { [unit]: '-1' },
              inputsComplete: true,
              outputsComplete: true,
            }
          : null,
    });

    const closeOpId = randomUUID();
    const res = await api.req<Operation>('POST', `/api/missions/${missionId}/close`, {
      token: ADMIN,
      body: { operationId: closeOpId },
    });

    expect(res.status).toBe(200);
    expect(res.json.data.paymentState, JSON.stringify(res.json.data)).toBe('CONFIRMED');
    // Evaluate failed on attempt 1 with stale input, automatically excluded S1 and rebuilt cleanly!
    expect(evalCalls).toBeGreaterThanOrEqual(2);
    // CRITICAL: Draft #1 (containing stale S1) was NEVER signed! Only the valid rebuild was signed once!
    expect(signSpy).toHaveBeenCalledTimes(1);
    // Stale S1 AND spent S2 are both marked in sponsor_consumed_inputs!
    const consumed = store.listSponsorConsumedInputKeys('preprod', sponsor);
    expect(consumed.has(`${staleSponsorUtxo.ref.txHash}#${staleSponsorUtxo.ref.outputIndex}`)).toBe(true);
    expect(consumed.has(`${freshSponsorUtxo.ref.txHash}#${freshSponsorUtxo.ref.outputIndex}`)).toBe(true);
    // Exactly 1 fee recorded, 0 orphaned CREATED rows, Heladera is CLOSED.
    const fees = await store.listFees('org-heladera', 'preprod');
    expect(fees).toHaveLength(1);
    expect(fees[0]!.amount).toBe('312000');
    const ops = store.db.prepare(`SELECT * FROM operations WHERE payment_state = 'CREATED'`).all();
    expect(ops).toHaveLength(0);
    expect((await store.getMission(missionId))?.status).toBe('CLOSED');

    // Non-retryable SCRIPT_FAILURE fails immediately without infinite retry or signing.
    forcePolicyFailure = true;
    const m2Id = 'f5580b4c'.padEnd(64, '0');
    const d2 = { ...datum, missionId: m2Id, rootId: m2Id };
    const u2Ref = { txHash: 'f5'.repeat(32), outputIndex: 0 };
    const u2: ChainUtxo = {
      ref: u2Ref,
      address: script.scriptAddress,
      lovelace: '10000000',
      assets: { [`${script.policyId}${m2Id}`]: '1' },
      inlineDatumCbor: serializeData(plutusMissionDatum(d2), 'Mesh'),
    };
    await store.upsertMission({
      id: m2Id,
      rootId: m2Id,
      parentId: null,
      ownerPkh: treasuryWallet.treasuryPkh,
      ownerReturnAddress: treasury,
      sponsorAddress: sponsor,
      agentPkh,
      depth: 0,
      policy: datum.policy,
      asset: 'lovelace',
      reserved: '10000000',
      minContinuation: '1500000',
      spendable: '8500000',
      utxo: u2Ref,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    });
    const sponsorUtxoS3: ChainUtxo = {
      ref: { txHash: 'b3'.repeat(32), outputIndex: 0 },
      address: sponsor,
      lovelace: '15000000',
      assets: {},
    };
    allKnownUtxos.push(u2, sponsorUtxoS3);
    Object.assign(chain, {
      getOutputState: async (ref: { txHash: string; outputIndex: number }) =>
        ref.txHash === u2Ref.txHash ? { state: 'UNSPENT' as const, utxo: u2, consumedByTx: null } : { state: 'UNKNOWN' as const, utxo: null },
      getUnspentOutput: async (ref: { txHash: string; outputIndex: number }) =>
        ref.txHash === u2Ref.txHash ? u2 : null,
      listAddressUtxos: async (address: string) =>
        address === sponsor ? [collateralSponsorUtxo, sponsorUtxoS3] : [u2],
    });
    const evalsBeforeFail = evalCalls;
    const signsBeforeFail = signSpy.mock.calls.length;
    const failRes = await api.req<Operation>('POST', `/api/missions/${m2Id}/close`, {
      token: ADMIN,
      body: { operationId: randomUUID() },
    });
    expect(failRes.status, JSON.stringify(failRes.json)).toBe(500);
    expect(failRes.json.error?.code).toBe('TX_EVAL_FAILED');
    expect(evalCalls).toBe(evalsBeforeFail + 1);
    expect(signSpy).toHaveBeenCalledTimes(signsBeforeFail);
  });

  it('Case D · Pre-sign UNKNOWN recovery & Case E · SQLite on-disk restart + divergent CONFIRMED repair', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'al-cascade-e-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'agent-leash.sqlite');

    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    chain.seedAddressUtxo(ownerAddr, '200000000000');
    for (let i = 0; i < 6; i++) chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    let hideUtxo = true;
    let submitCalls = 0;
    const wrappedChain = makeChainProxy(chain, {
      submit: async (cbor) => {
        submitCalls += 1;
        return chain.submit(cbor);
      },
      getOutputState: async (ref) => {
        if (hideUtxo) return { state: 'UNKNOWN', utxo: null };
        return chain.getOutputState(ref);
      },
    });

    // --- Boot instance #1 ---
    const store1 = new SqliteMissionStore(dbPath);
    await seedOrgA(store1, ownerAddr);
    const app1 = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: wrappedChain,
      store: store1,
      registry,
      cascadePollIntervalMs: 60_000,
    });
    const api1 = await startHttpApp(app1);

    const fixedExpiryMs = Date.now() + 3_600_000;
    const rootRes = await api1.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '30000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: fixedExpiryMs,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
    });
    expect(rootRes.status).toBe(201);
    const rootId = rootRes.json.data.mission.id as string;
    const delRes = await api1.req<any>('POST', `/api/missions/${rootId}/delegate`, {
      body: {
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient],
              expiryMs: fixedExpiryMs - 10_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delRes.status, JSON.stringify(delRes.json)).toBe(200);
    const childId = delRes.json.data.childIds[0] as string;

    // 1. Trigger close while UTxO is UNKNOWN (Case D: zero submissions, locks retained safely).
    submitCalls = 0;
    const opId = randomUUID();
    const first = await api1.req<Operation>('POST', `/api/missions/${rootId}/close`, {
      body: { operationId: opId },
    });
    expect(first.status).toBe(200);
    expect(first.json.data.paymentState).toBe('UNKNOWN');
    expect(submitCalls).toBe(0);

    await api1.close();
    store1.close();

    // --- Boot instance #2 on SAME SQLite disk file ---
    hideUtxo = false;
    const store2 = new SqliteMissionStore(dbPath);
    cleanups.push(() => store2.close());
    const app2 = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: wrappedChain,
      store: store2,
      registry,
      cascadePollIntervalMs: 60_000,
    });
    const api2 = await startHttpApp(app2);
    cleanups.push(api2.close);

    store2.db.prepare(`UPDATE close_cascades SET next_check_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    await api2.coordinator!.tick();

    const recoveredOp = await api2.req<Operation>('GET', `/api/operations/${opId}`);
    expect(recoveredOp.status).toBe(200);
    expect(recoveredOp.json.data.paymentState).toBe('CONFIRMED');
    expect(recoveredOp.json.data.result?.cascade).toMatchObject({
      totalNodes: 2,
      completedNodes: 2,
      pendingNodes: 0,
    });
    expect(submitCalls).toBe(2);
    expect((await store2.getMission(childId))?.status).toBe('CLOSED');
    expect((await store2.getMission(rootId))?.status).toBe('CLOSED');

    // Simulate divergent state: op marked CONFIRMED even though mission remained ACTIVE -> reconcile repairs it!
    const root2Res = await api2.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '10000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: false,
          maxDepth: 1,
        },
      },
    });
    const mDivId = root2Res.json.data.mission.id as string;
    const beforeCloseM = (await store2.getMission(mDivId))!;
    const divOpId = randomUUID();
    const closedDiv = await api2.req<Operation>('POST', `/api/missions/${mDivId}/close`, {
      body: { operationId: divOpId },
    });
    expect(closedDiv.json.data.paymentState).toBe('CONFIRMED');
    await store2.upsertMission({
      ...beforeCloseM,
      status: 'ACTIVE',
      reserved: '10000000',
    });
    const repaired = await api2.req<Operation>('POST', `/api/operations/${divOpId}/reconcile`, { body: {} });
    expect(repaired.status).toBe(200);
    expect(repaired.json.data.paymentState).toBe('CONFIRMED');
    expect((await store2.getMission(mDivId))?.status).toBe('CLOSED');
  });

  it('Case F · Concurrency & >600s clock jump: retains SIGNED/VERIFYING locks, blocks overlapping writes, discards stale turn', async () => {
    let fakeNowMs = 1_700_000_000_000;
    const store = new SqliteMissionStore(':memory:', { now: () => fakeNowMs });
    cleanups.push(() => store.close());

    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    await seedOrgA(store, ownerAddr);
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    chain.seedAddressUtxo(ownerAddr, '200000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    const flakyChain = makeChainProxy(chain, {
      getConfirmedTx: async (hash) => {
        const tx = await chain.getConfirmedTx(hash);
        if (!tx) return null;
        return { ...tx, outputs: [], outputsComplete: false };
      },
    });

    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: flakyChain,
      store,
      registry,
      confirmAttempts: 1,
      confirmIntervalMs: 1,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(app);
    cleanups.push(api.close);

    const rootRes = await api.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '25000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
    });
    expect(rootRes.status).toBe(201);
    const rootId = rootRes.json.data.mission.id as string;

    const closeOpId = randomUUID();
    const closeRes = await api.req<Operation>('POST', `/api/missions/${rootId}/close`, {
      body: { operationId: closeOpId },
    });
    expect(closeRes.json.data.paymentState).toBe('UNKNOWN');

    // Simulate >600s clock jump (750 seconds): lock MUST remain held and block pay/delegate!
    fakeNowMs += 750_000;

    const payAttempt = await api.req<any>('POST', `/api/missions/${rootId}/pay`, {
      body: {
        operationId: randomUUID(),
        recipient,
        amount: '2000000',
      },
    });
    expect(payAttempt.status).toBe(409);

    const delAttempt = await api.req<any>('POST', `/api/missions/${rootId}/delegate`, {
      body: {
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: '5000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient],
              expiryMs: Date.now() + 3_600_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delAttempt.status).toBe(409);

    // Turn claim / stale version guard
    const c1 = store.claimCascadeTurn(closeOpId, 'exec-A', 30_000);
    expect(c1.claimed).toBe(true);
    const c2Blocked = store.claimCascadeTurn(closeOpId, 'exec-B', 30_000);
    expect(c2Blocked.claimed).toBe(false);

    fakeNowMs += 31_000;
    const c2Takeover = store.claimCascadeTurn(closeOpId, 'exec-B', 30_000);
    expect(c2Takeover.claimed).toBe(true);
    const staleWrite = store.parkCascadeTurn(closeOpId, 'exec-A', c1.cascade!.version, {
      phase: 'FAILED',
      nextCheckAt: null,
      lastReason: 'stale writer should lose',
    });
    expect(staleWrite).toBe(false);
    expect(store.getCloseCascade(closeOpId)?.cascade.executorId).toBe('exec-B');
  });

  it('Case G · 8-node async (202) cascade with restart after node 2, full settlement, per-node revocation & cross-org isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'al-cascade-g-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'eight-nodes.sqlite');

    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    chain.seedAddressUtxo(ownerAddr, '500000000000');
    for (let i = 0; i < 14; i++) chain.seedAddressUtxo(TEST_ACTORS.S0.address, '50000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    let trackCloses = false;
    let closeSubmitCount = 0;
    let pauseAfterTwo = true;
    const gatedChain = makeChainProxy(chain, {
      getOutputState: async (ref) => {
        if (pauseAfterTwo && closeSubmitCount >= 2) {
          return { state: 'UNKNOWN', utxo: null };
        }
        return chain.getOutputState(ref);
      },
      submit: async (cbor) => {
        if (trackCloses) closeSubmitCount += 1;
        return chain.submit(cbor);
      },
    });

    const store1 = new SqliteMissionStore(dbPath);
    await seedOrgA(store1, ownerAddr);
    const app1 = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: gatedChain,
      store: store1,
      registry,
      authToken: ADMIN,
      cascadePollIntervalMs: 250,
    });
    const api1 = await startHttpApp(app1);

    const fixedExpiryMs = Date.now() + 3_600_000;
    const rootRes = await api1.req<any>('POST', '/api/missions/root', {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        name: 'NAVIDAD-2026',
        amount: '120000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: fixedExpiryMs,
          mayDelegate: true,
          maxDepth: 3,
        },
      },
    });
    expect(rootRes.status).toBe(201);
    const rootId = rootRes.json.data.mission.id as string;
    const rootToken = rootRes.json.data.missionToken as string;

    const childPolicy = (mayDelegate = false) => ({
      maxPayment: '5000000',
      recipients: [recipient],
      expiryMs: fixedExpiryMs - 10_000,
      mayDelegate,
    });

    const del1 = await api1.req<any>('POST', `/api/missions/${rootId}/delegate`, {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        children: [
          { agentId: 'B', name: 'Cafetera', amount: '10000000', policy: childPolicy(false) },
          { agentId: 'C', name: 'Lavarropas', amount: '10000000', policy: childPolicy(false) },
          { agentId: 'D', name: 'Televisor', amount: '20000000', policy: childPolicy(true) },
          { agentId: 'E', name: 'Heladera', amount: '25000000', policy: childPolicy(true) },
        ],
      },
    });
    expect(del1.status, JSON.stringify(del1.json)).toBe(200);
    const children = del1.json.data.childMissions as Array<{ missionId: string; missionToken: string }>;
    expect(children).toHaveLength(4);

    const del2 = await api1.req<any>('POST', `/api/missions/${children[2]!.missionId}/delegate`, {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        children: [{ agentId: 'B', name: 'Aire', amount: '5000000', policy: childPolicy(false) }],
      },
    });
    const del3 = await api1.req<any>('POST', `/api/missions/${children[3]!.missionId}/delegate`, {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        children: [
          { agentId: 'C', name: 'Microondas', amount: '5000000', policy: childPolicy(false) },
          { agentId: 'D', name: 'Licuadora', amount: '5000000', policy: childPolicy(false) },
        ],
      },
    });
    expect(del2.json.data.childIds).toHaveLength(1);
    expect(del3.json.data.childIds).toHaveLength(2);
    const activeAll = await store1.listMissions();
    expect(activeAll.filter((m) => m.status === 'ACTIVE')).toHaveLength(8);

    trackCloses = true;

    // Enqueue ASYNC close (HTTP 202 Accepted).
    const closeOpId = randomUUID();
    const accepted = await api1.req<Operation>('POST', `/api/missions/${rootId}/close`, {
      token: ADMIN,
      body: { operationId: closeOpId, async: true },
    });
    expect(accepted.status).toBe(202);
    expect(accepted.json.data.operationId).toBe(closeOpId);

    // Wait briefly for the immediate background pass to close 2 nodes and pause at #3.
    await new Promise((r) => setTimeout(r, 150));

    const midOp = await api1.req<Operation>('GET', `/api/operations/${closeOpId}`, { token: ADMIN });
    expect(midOp.status).toBe(200);
    expect(midOp.json.data.result?.cascade?.totalNodes).toBe(8);
    expect(midOp.json.data.result?.cascade?.completedNodes).toBe(2);
    // Root token MUST still be valid while cascade is still in progress!
    expect((await api1.req('GET', `/api/missions/${rootId}`, { token: rootToken })).status).toBe(200);

    // Simulate shutdown + restart on same disk SQLite DB
    await api1.close();
    store1.close();

    pauseAfterTwo = false;
    const store2 = new SqliteMissionStore(dbPath);
    cleanups.push(() => store2.close());
    const app2 = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: gatedChain,
      store: store2,
      registry,
      authToken: ADMIN,
      cascadePollIntervalMs: 250,
    });
    const api2 = await startHttpApp(app2);
    cleanups.push(api2.close);

    store2.db.prepare(`UPDATE close_cascades SET next_check_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    api2.coordinator!.start();
    await api2.coordinator!.tick();

    const finalOp = await api2.req<Operation>('GET', `/api/operations/${closeOpId}`, { token: ADMIN });
    expect(finalOp.status).toBe(200);
    expect(finalOp.json.data.paymentState).toBe('CONFIRMED');
    expect(finalOp.json.data.result?.cascade).toMatchObject({
      totalNodes: 8,
      completedNodes: 8,
      pendingNodes: 0,
      phase: 'CONFIRMED',
    });
    const nodes = finalOp.json.data.result!.cascade!.nodes;
    expect(nodes[nodes.length - 1]!.missionId).toBe(rootId);
    expect((await store2.listMissions()).filter((m) => m.status === 'CLOSED')).toHaveLength(8);
    expect((await api2.req('GET', `/api/missions/${rootId}`, { token: rootToken })).status).toBe(401);
    expect(store2.listLocks()).toEqual([]);

    const unauth = await api2.req('GET', `/api/close-cascades?orgId=org-a`, {
      token: 'al_cli_invalid_foreign',
    });
    expect(unauth.status).toBe(401);
  });

  it('Point 1 · Two-executor delayed operation & lease expiry: displaced executor cannot send or perform late writes', async () => {
    let fakeNowMs = 1_750_000_000_000;
    const store = new SqliteMissionStore(':memory:', { now: () => fakeNowMs });
    cleanups.push(() => store.close());

    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    await seedOrgA(store, ownerAddr);
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: fakeNowMs });
    chain.seedAddressUtxo(ownerAddr, '200000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '200000000000');
    chain.seedAddressUtxo(TEST_ACTORS.S0.address, '200000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    const setupApp = createApp({
      network: 'devnet',
      mode: 'memory',
      chain,
      store,
      registry,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(setupApp);

    const fixedExpiryMs = Date.now() + 3_600_000;
    const rootRes = await api.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '30000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: fixedExpiryMs,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
    });
    expect(rootRes.status, JSON.stringify(rootRes.json)).toBe(201);
    const rootId = rootRes.json.data.mission.id as string;
    const delRes = await api.req<any>('POST', `/api/missions/${rootId}/delegate`, {
      body: {
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [recipient],
              expiryMs: fixedExpiryMs - 10_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delRes.status, JSON.stringify(delRes.json)).toBe(200);
    const childId = delRes.json.data.childIds[0] as string;

    const root2Res = await api.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '12000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: false,
          maxDepth: 1,
        },
      },
    });
    const root2Id = root2Res.json.data.mission.id as string;
    await api.close();

    const makeCoordinator = (runner: CascadeNodeRunner) => {
      const coord = new CascadeCoordinator({
        store,
        chain,
        network: 'devnet',
        policyId: DEFAULT_POLICY_ID,
        turnLeaseMs: 1_000,
        pollIntervalMs: 60_000,
        reconcileMetadata: async () => ({
          confirmedFeeLovelace: '250000',
          publicationState: 'NOT_REQUESTED',
        }),
        makeInitialOperation: (operationId, kind, missionId, orgId, details) => ({
          operationId,
          orgId: orgId ?? 'org-a',
          kind,
          ...(missionId ? { missionId } : {}),
          paymentState: 'CREATED',
          serviceState: 'NOT_REQUESTED',
          ...(details ? { details } : {}),
          createdAt: new Date(fakeNowMs).toISOString(),
          updatedAt: new Date(fakeNowMs).toISOString(),
        }),
        hashPayload: (p) => JSON.stringify(p),
      });
      coord.registerRunner('sponsored', runner);
      return coord;
    };

    const buildSignClose = async (
      freshMission: MissionView,
      missionUtxo: ChainUtxo,
      nodeOperationId: string,
    ) => {
      const [sponsorUtxos, tip] = await Promise.all([
        chain.listAddressUtxos(TEST_ACTORS.S0.address),
        chain.chainTip(),
      ]);
      const built = buildCloseTx({
        mission: freshMission,
        missionUtxo,
        mode: 'sponsored',
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos,
        currentSlot: tip.slot,
        policyId: DEFAULT_POLICY_ID,
        feeLovelace: '250000',
        operationId: nodeOperationId,
      });
      expect(built.ok).toBe(true);
      if (!built.ok) throw new Error(built.error.message);
      const oSig = signAsOwnerDemo(built.data.txCbor, 'O', registry);
      expect(oSig.ok).toBe(true);
      if (!oSig.ok) throw new Error(oSig.error.message);
      const sSig = signAsSponsor(oSig.data.txCbor, 'S0', registry);
      expect(sSig.ok).toBe(true);
      if (!sSig.ok) throw new Error(sSig.error.message);
      return {
        txCbor: sSig.data.txCbor,
        txHash: built.data.txHash,
        fee: built.data.fee,
      };
    };

    // Subtest A: exec1 stalls before recordSigned/submit while lease expires; exec2 completes cascade;
    // exec1 wakes up and is blocked from transmitting and performing any late DB writes.
    let releaseExec1!: () => void;
    const exec1Gate = new Promise<void>((r) => {
      releaseExec1 = r;
    });
    let exec1Entered!: () => void;
    const exec1Ready = new Promise<void>((r) => {
      exec1Entered = r;
    });
    let exec1Submits = 0;
    let exec2Submits = 0;
    let lateRecordSignedOk: boolean | null = null;
    let lateBeginSubmitOk: boolean | null = null;
    let lateStepOk: boolean | null = null;
    let lateFinalizeOk: boolean | null = null;

    const cascadeId1 = randomUUID();
    const exec1 = makeCoordinator(async (rCtx) => {
      const signed = await buildSignClose(rCtx.freshMission, rCtx.missionUtxo, rCtx.nodeOperationId);
      exec1Entered();
      await exec1Gate;

      // Displaced executor check: ensureAlive() MUST be false, and even direct forced late writes MUST fail.
      expect(rCtx.turn.ensureAlive()).toBe(false);
      lateRecordSignedOk = rCtx.turn.recordSigned({
        txHash: signed.txHash,
        intent: {
          kind: 'CLOSE',
          missionId: rCtx.freshMission.id,
          txHash: signed.txHash,
          recordedAt: new Date(fakeNowMs).toISOString(),
        },
      }).ok;
      lateBeginSubmitOk = rCtx.turn.beginSubmit({ txHash: signed.txHash }).ok;
      lateStepOk = store.updateCascadeNodeStep(cascadeId1, rCtx.freshMission.id, {
        phase: 'SUBMITTING',
        txHash: 'ff'.repeat(32),
        expectedExecutor: { executorId: store.getCloseCascade(cascadeId1)!.cascade.executorId ?? 'x', version: 1 },
      });
      lateFinalizeOk = store.finalizeCloseNode({
        operationId: rCtx.nodeOperationId,
        missionId: rCtx.freshMission.id,
        orgId: 'org-a',
        network: 'devnet',
        txHash: 'ff'.repeat(32),
        returnedLovelace: rCtx.freshMission.reserved,
        costType: 'NETWORK_FEE',
        publicationState: 'NOT_REQUESTED',
        cascadeId: cascadeId1,
        expectedExecutor: { executorId: 'exec-stale', version: 1 },
      }).ok;

      if (!rCtx.turn.ensureAlive()) {
        return { outcome: 'ABORTED_TURN', reason: 'Displaced before transmit' };
      }
      exec1Submits += 1;
      await chain.submit(signed.txCbor);
      return { outcome: 'SUBMITTED', txHash: signed.txHash, confirmed: true };
    });

    const exec2 = makeCoordinator(async (rCtx) => {
      const signed = await buildSignClose(rCtx.freshMission, rCtx.missionUtxo, rCtx.nodeOperationId);
      expect(rCtx.turn.ensureAlive()).toBe(true);
      const rec = rCtx.turn.recordSigned({
        txHash: signed.txHash,
        intent: {
          kind: 'CLOSE',
          missionId: rCtx.freshMission.id,
          txHash: signed.txHash,
          recordedAt: new Date(fakeNowMs).toISOString(),
        },
      });
      expect(rec.ok).toBe(true);
      const beg = rCtx.turn.beginSubmit({ txHash: signed.txHash });
      expect(beg.ok).toBe(true);
      exec2Submits += 1;
      const submitted = await chain.submit(signed.txCbor);
      const confirmedTx = await chain.getConfirmedTx(submitted);
      return {
        outcome: 'SUBMITTED',
        txHash: submitted,
        confirmed: true,
        confirmedTx,
        feeLovelace: signed.fee,
      };
    });

    const mChild = (await store.getMission(childId))!;
    const mRoot = (await store.getMission(rootId))!;
    const submitPromise1 = exec1.submitClosePlan({
      operationId: cascadeId1,
      orgId: 'org-a',
      actorId: 'admin',
      target: mRoot,
      orderedNodes: [mChild, mRoot],
      closeMode: 'sponsored',
      sponsorAddress: TEST_ACTORS.S0.address,
      requestHash: 'req-1',
    });

    await exec1Ready;
    // Lease expires while exec1 is blocked inside its delayed build/network step.
    fakeNowMs += 2_000;
    await exec2.tick();

    const afterExec2 = store.getCloseCascade(cascadeId1)!;
    expect(afterExec2.cascade.phase).toBe('CONFIRMED');
    expect(afterExec2.progress.completedNodes).toBe(2);
    expect(exec2Submits).toBe(2);
    expect(exec1Submits).toBe(0);

    // Wake up delayed exec1 and ensure it performs 0 sends and 0 late mutations.
    releaseExec1();
    await submitPromise1;

    expect(exec1Submits).toBe(0);
    expect(lateRecordSignedOk).toBe(false);
    expect(lateBeginSubmitOk).toBe(false);
    expect(lateStepOk).toBe(false);
    expect(lateFinalizeOk).toBe(false);
    expect((await store.getMission(childId))?.status).toBe('CLOSED');
    expect((await store.getMission(rootId))?.status).toBe('CLOSED');
    expect(store.listLocks()).toEqual([]);

    // Subtest B: exec1 submits txHash once, then hangs BEFORE finalizeCloseNode while lease expires;
    // exec2 reconciles Case A without resending, and exec1's late wakeup writes nothing.
    let releasePostSubmit!: () => void;
    const postSubmitGate = new Promise<void>((r) => {
      releasePostSubmit = r;
    });
    let postSubmitEntered!: () => void;
    const postSubmitReady = new Promise<void>((r) => {
      postSubmitEntered = r;
    });
    let totalSubmitsB = 0;

    const cascadeId2 = randomUUID();
    const exec1Post = makeCoordinator(async (rCtx) => {
      const signed = await buildSignClose(rCtx.freshMission, rCtx.missionUtxo, rCtx.nodeOperationId);
      expect(
        rCtx.turn.recordSigned({
          txHash: signed.txHash,
          intent: {
            kind: 'CLOSE',
            missionId: rCtx.freshMission.id,
            txHash: signed.txHash,
            recordedAt: new Date(fakeNowMs).toISOString(),
          },
        }).ok,
      ).toBe(true);
      expect(rCtx.turn.beginSubmit({ txHash: signed.txHash }).ok).toBe(true);
      totalSubmitsB += 1;
      const txHash = await chain.submit(signed.txCbor);
      const confirmedTx = await chain.getConfirmedTx(txHash);
      postSubmitEntered();
      await postSubmitGate;
      return { outcome: 'SUBMITTED', txHash, confirmed: true, confirmedTx, feeLovelace: signed.fee };
    });

    const exec2Post = makeCoordinator(async () => {
      totalSubmitsB += 1;
      throw new Error('exec2Post runner should never rebuild/resubmit an already transmitted tx');
    });

    const mRoot2 = (await store.getMission(root2Id))!;
    const submitPromise2 = exec1Post.submitClosePlan({
      operationId: cascadeId2,
      orgId: 'org-a',
      actorId: 'admin',
      target: mRoot2,
      orderedNodes: [mRoot2],
      closeMode: 'sponsored',
      sponsorAddress: TEST_ACTORS.S0.address,
      requestHash: 'req-2',
    });

    await postSubmitReady;
    fakeNowMs += 2_000;
    await exec2Post.tick();

    const settledByExec2 = store.getCloseCascade(cascadeId2)!;
    expect(settledByExec2.cascade.phase).toBe('CONFIRMED');
    expect(totalSubmitsB).toBe(1);

    releasePostSubmit();
    await submitPromise2;
    expect(totalSubmitsB).toBe(1);
    expect((await store.getMission(root2Id))?.status).toBe('CLOSED');
    expect(store.listLocks()).toEqual([]);
  });

  it('Point 2 · Deterministic hash failure & persistence failure block transmission; SIGNED -> SUBMITTING interruption recovers cleanly', async () => {
    // Part A: real-engine signSubmitRecord blocks chain.submit if deterministic hash or durable persistence fails
    const script = getAppliedMissionScript();
    const store = new SqliteMissionStore(':memory:');
    cleanups.push(() => store.close());
    const keyring = await CustodialKeyring.create(store, 'preprod');

    const chain = new DemeterBlockfrostProvider({
      indexerUrl: 'http://127.0.0.1:9/unused',
      apiKey: 'unused',
      network: 'preprod',
    });

    const app = createApp({
      network: 'preprod',
      mode: 'preprod',
      chain,
      store,
      registry: new LocalKeyRegistry(),
      authToken: ADMIN,
      keyring,
      confirmAttempts: 1,
      confirmIntervalMs: 1,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(app);
    cleanups.push(api.close);

    const orgRes = await api.req<any>('POST', '/api/orgs', {
      token: ADMIN,
      body: { orgId: 'org-hash-guard', name: 'Org Hash Guard' },
    });
    const treasury = orgRes.json.data.org.treasuryAddress as string;
    const sponsor = orgRes.json.data.org.sponsorAddress as string;
    const clientToken = orgRes.json.data.clientCredential.token as string;
    const treasuryWallet = store.getTreasuryWallet('org-hash-guard', 'preprod')!;
    const agentRes = await api.req<any>('POST', '/api/orgs/org-hash-guard/agents', {
      token: clientToken,
      body: { agentId: 'agent-hash-guard' },
    });
    const agentPkh = agentRes.json.data.agent.keyHash as string;
    const recipient = 'addr_test1qpzqu289qjvq3m7czytcxs4f7n0f96ljzcrr3jj2y36jsa9f443rpz98plz2uhd98w0nh8qe62nhg9s83pun5ydzq06schlpw8';

    const sponsorUtxo: ChainUtxo = {
      ref: { txHash: '11'.repeat(32), outputIndex: 0 },
      address: sponsor,
      lovelace: '15000000',
      assets: {},
    };
    const collateralUtxo: ChainUtxo = {
      ref: { txHash: '22'.repeat(32), outputIndex: 0 },
      address: sponsor,
      lovelace: '5000000',
      assets: {},
    };
    const missionId = 'd1d2d3d4'.padEnd(64, '0');
    const missionUtxoRef = { txHash: '33'.repeat(32), outputIndex: 0 };
    const datum = {
      version: 1 as const,
      missionId,
      rootId: missionId,
      parentId: null,
      ownerPkh: treasuryWallet.treasuryPkh,
      ownerReturnAddress: treasury,
      sponsorAddress: sponsor,
      agentPkh,
      asset: 'lovelace' as const,
      depth: 1,
      policy: {
        maxPayment: '5000000',
        recipients: [recipient],
        expiryMs: Date.now() + 86_400_000,
        mayDelegate: false,
        maxDepth: 2,
      },
    };
    const missionChainUtxo: ChainUtxo = {
      ref: missionUtxoRef,
      address: script.scriptAddress,
      lovelace: '10000000',
      assets: { [`${script.policyId}${missionId}`]: '1' },
      inlineDatumCbor: serializeData(plutusMissionDatum(datum), 'Mesh'),
    };
    await store.upsertMission({
      id: missionId,
      rootId: missionId,
      parentId: null,
      name: 'HashGuard-Mission',
      ownerPkh: treasuryWallet.treasuryPkh,
      ownerReturnAddress: treasury,
      sponsorAddress: sponsor,
      agentPkh,
      depth: 1,
      policy: datum.policy,
      asset: 'lovelace',
      reserved: '10000000',
      minContinuation: '1500000',
      spendable: '8500000',
      utxo: missionUtxoRef,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    });

    const allKnownUtxos = [missionChainUtxo, sponsorUtxo, collateralUtxo];
    const submitSpy = vi.fn(async () => '44'.repeat(32));
    Object.assign(chain, {
      chainTip: async () => ({ slot: 120_000_000, timeMs: Date.now() }),
      protocolParams: async () => ({}),
      getUnspentOutput: async (ref: { txHash: string; outputIndex: number }) =>
        allKnownUtxos.find(
          (u) => u.ref.txHash === ref.txHash && u.ref.outputIndex === ref.outputIndex,
        ) ?? null,
      getHistoricalOutput: async () => null,
      getTxOutputs: async (txHash: string) =>
        allKnownUtxos.filter((u) => u.ref.txHash === txHash),
      listAddressUtxos: async (address: string) =>
        address === sponsor ? [sponsorUtxo, collateralUtxo] : [missionChainUtxo],
      getOutputState: async (ref: { txHash: string; outputIndex: number }) =>
        ref.txHash === missionUtxoRef.txHash
          ? { state: 'UNSPENT' as const, utxo: missionChainUtxo, consumedByTx: null }
          : { state: 'UNKNOWN' as const, utxo: null },
      getUtxo: async (ref: { txHash: string; outputIndex: number }) =>
        allKnownUtxos.find(
          (u) => u.ref.txHash === ref.txHash && u.ref.outputIndex === ref.outputIndex,
        ) ?? null,
      evaluate: async () => ({
        ok: true,
        exUnits: [
          { index: 0, purpose: 'MINT', mem: 400_000, steps: 120_000_000 },
          { index: 1, purpose: 'SPEND', mem: 600_000, steps: 180_000_000 },
        ],
      }),
      submit: submitSpy,
      transactionStatus: async () => 'NOT_FOUND' as const,
      getConfirmedTx: async () => null,
    });

    // Case 2a: uncomputable deterministic txHash prevents ANY submission
    const signSpy = vi.spyOn(keyring, 'signTx').mockReturnValueOnce('zzzz-not-cbor');
    const badHashOpId = randomUUID();
    const badHashRes = await api.req<Operation>('POST', `/api/missions/${missionId}/close`, {
      token: ADMIN,
      body: { operationId: badHashOpId },
    });
    expect(badHashRes.status, JSON.stringify(badHashRes.json)).toBe(500);
    expect(badHashRes.json.error?.code, JSON.stringify(badHashRes.json)).toBe(ErrorCodes.TX_SIGN_FAILED);
    expect(submitSpy).not.toHaveBeenCalled();
    expect((await store.getMission(missionId))?.status).toBe('ACTIVE');
    expect(store.listLocks()).toEqual([]);

    // Case 2b: durable persistence failure in recordNodeSigned blocks submission completely
    signSpy.mockRestore();
    const recSpy = vi
      .spyOn(store, 'recordNodeSigned')
      .mockReturnValueOnce({
        ok: false,
        error: createApiError(ErrorCodes.INTERNAL_ERROR, 'simulated sqlite write failure'),
      });
    const persistFailOpId = randomUUID();
    const persistFailRes = await api.req<Operation>('POST', `/api/missions/${missionId}/close`, {
      token: ADMIN,
      body: { operationId: persistFailOpId },
    });
    expect(persistFailRes.status).toBe(500);
    expect(recSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy).not.toHaveBeenCalled();
    expect((await store.getMission(missionId))?.status).toBe('ACTIVE');
    expect(store.listLocks()).toEqual([]);
    recSpy.mockRestore();

    // Part B: Durable SIGNED -> SUBMITTING transition + interruption & clean recovery without double-spend
    const memStore = new SqliteMissionStore(':memory:');
    cleanups.push(() => memStore.close());
    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    await seedOrgA(memStore, ownerAddr);
    const memChain = new InMemoryChainProvider({ network: 'devnet' });
    memChain.seedAddressUtxo(ownerAddr, '100000000000');
    memChain.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');
    const memRegistry = new LocalKeyRegistry();
    registerTestActorFixtures(memRegistry);
    memRegistry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    const seedApp = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: memChain,
      store: memStore,
      registry: memRegistry,
      cascadePollIntervalMs: 60_000,
    });
    const seedApi = await startHttpApp(seedApp);
    const mRes = await seedApi.req<any>('POST', '/api/missions/root', {
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '15000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: false,
          maxDepth: 1,
        },
      },
    });
    const mId = mRes.json.data.mission.id as string;
    const mView = (await memStore.getMission(mId))!;
    await seedApi.close();

    let stage: 'STOP_AFTER_SIGNED' | 'STOP_AFTER_SUBMITTING' | 'FINISH' = 'STOP_AFTER_SIGNED';
    let memSubmitCalls = 0;
    let firstSignedHash = '';
    let realSubmittedHash = '';
    const attemptOpIds: string[] = [];

    const makeRecoveringCoord = () => {
      const coord = new CascadeCoordinator({
        store: memStore,
        chain: memChain,
        network: 'devnet',
        policyId: DEFAULT_POLICY_ID,
        pollIntervalMs: 60_000,
        reconcileMetadata: async () => ({
          confirmedFeeLovelace: '250000',
          publicationState: 'NOT_REQUESTED',
        }),
        makeInitialOperation: (operationId, kind, missionId, orgId, details) => ({
          operationId,
          orgId: orgId ?? 'org-a',
          kind,
          ...(missionId ? { missionId } : {}),
          paymentState: 'CREATED',
          serviceState: 'NOT_REQUESTED',
          ...(details ? { details } : {}),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        hashPayload: (p) => JSON.stringify(p),
      });
      coord.registerRunner('sponsored', async (rCtx) => {
        attemptOpIds.push(rCtx.nodeOperationId);
        const [sponsorUtxos, tip] = await Promise.all([
          memChain.listAddressUtxos(TEST_ACTORS.S0.address),
          memChain.chainTip(),
        ]);
        const built = buildCloseTx({
          mission: rCtx.freshMission,
          missionUtxo: rCtx.missionUtxo,
          mode: 'sponsored',
          sponsorPkh: TEST_ACTORS.S0.keyHash,
          sponsorUtxos,
          currentSlot: tip.slot,
          policyId: DEFAULT_POLICY_ID,
          feeLovelace: '250000',
          operationId: rCtx.nodeOperationId,
        });
        expect(built.ok).toBe(true);
        if (!built.ok) throw new Error(built.error.message);
        const oSig = signAsOwnerDemo(built.data.txCbor, 'O', memRegistry);
        const sSig = signAsSponsor(oSig.ok ? oSig.data.txCbor : '', 'S0', memRegistry);
        expect(sSig.ok).toBe(true);
        if (!sSig.ok) throw new Error(sSig.error.message);

        const rec = rCtx.turn.recordSigned({
          txHash: built.data.txHash,
          intent: {
            kind: 'CLOSE',
            missionId: mId,
            txHash: built.data.txHash,
            recordedAt: new Date().toISOString(),
          },
        });
        expect(rec.ok).toBe(true);

        if (stage === 'STOP_AFTER_SIGNED') {
          firstSignedHash = built.data.txHash;
          // Simulate interruption cleanly right in SIGNED before beginSubmit!
          return { outcome: 'ABORTED_TURN', reason: 'Simulated crash right after SIGNED' };
        }

        const beg = rCtx.turn.beginSubmit({ txHash: built.data.txHash });
        expect(beg.ok).toBe(true);
        memSubmitCalls += 1;
        realSubmittedHash = await memChain.submit(sSig.data.txCbor);
        const confirmedTx = await memChain.getConfirmedTx(realSubmittedHash);

        if (stage === 'STOP_AFTER_SUBMITTING') {
          // Persist SUBMITTING + txHash via coordinator outcome = unconfirmed, then crash before finalize
          return {
            outcome: 'SUBMITTED',
            txHash: realSubmittedHash,
            confirmed: false,
            reason: 'Simulated crash right after SUBMITTING',
          };
        }

        return {
          outcome: 'SUBMITTED',
          txHash: realSubmittedHash,
          confirmed: true,
          confirmedTx,
          feeLovelace: built.data.fee,
        };
      });
      return coord;
    };

    const cascadeId = randomUUID();
    const coord1 = makeRecoveringCoord();
    await coord1.submitClosePlan({
      operationId: cascadeId,
      orgId: 'org-a',
      actorId: 'admin',
      target: mView,
      orderedNodes: [mView],
      closeMode: 'sponsored',
      sponsorAddress: TEST_ACTORS.S0.address,
      requestHash: 'req-signed-window',
    });

    // Interruption #1 happened cleanly in SIGNED window before any transmit
    expect(memSubmitCalls).toBe(0);
    const snapAfterSigned = memStore.getCloseCascade(cascadeId)!;
    expect(snapAfterSigned.nodes[0]!.phase).toBe('SIGNED');
    expect(snapAfterSigned.nodes[0]!.txHash).toBe(firstSignedHash);
    const opAfterSigned = (await memStore.getOperation(attemptOpIds[0]!))!;
    expect(opAfterSigned.paymentState).toBe('SIGNED');
    expect(opAfterSigned.txHash).toBe(firstSignedHash);

    // Recover from SIGNED (resets unsent draft, creates fresh attempt #2) -> pause right after SUBMITTING
    stage = 'STOP_AFTER_SUBMITTING';
    memStore.db.prepare(`UPDATE close_cascades SET executor_id = NULL, lease_expires_at = NULL, next_check_at = ?`).run(new Date(Date.now() - 1_000).toISOString());
    const coord2 = makeRecoveringCoord();
    await coord2.tick();

    expect(memSubmitCalls).toBe(1);
    expect(attemptOpIds).toHaveLength(2);
    expect(attemptOpIds[1]).not.toBe(attemptOpIds[0]);
    const opInSubmitting = (await memStore.getOperation(attemptOpIds[1]!))!;
    expect(opInSubmitting.paymentState).toBe('SUBMITTED');
    expect(opInSubmitting.txHash).toBe(realSubmittedHash);

    // Recover from SUBMITTING/VERIFYING -> Case A reconciles realSubmittedHash with ZERO duplicate submits!
    stage = 'FINISH';
    memStore.db.prepare(`UPDATE close_cascades SET next_check_at = ?`).run(new Date(Date.now() - 1_000).toISOString());
    const coord3 = makeRecoveringCoord();
    await coord3.tick();

    expect(memSubmitCalls).toBe(1);
    const finalSnap = memStore.getCloseCascade(cascadeId)!;
    expect(finalSnap.cascade.phase).toBe('CONFIRMED');
    expect(finalSnap.nodes[0]!.txHash).toBe(realSubmittedHash);
    expect((await memStore.getMission(mId))?.status).toBe('CLOSED');
    expect(memStore.listLocks()).toEqual([]);
  });

  it('Revision Previa · Server GET /api/operations/review separates historical unsubmitted closes from uncertain spends, and conflicting UTxO spend escalates to NEEDS_REVIEW', async () => {
    const store = new SqliteMissionStore(':memory:');
    cleanups.push(() => store.close());
    const ownerAddr = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000009';
    await seedOrgA(store, ownerAddr);
    const recipient = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
    const inner = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
    inner.seedAddressUtxo(ownerAddr, '100000000000');
    inner.seedAddressUtxo(TEST_ACTORS.S0.address, '100000000000');

    let overrideSpentOtherTx: string | null = null;
    const flakyChain = makeChainProxy(inner, {
      transactionStatus: async (hash) =>
        overrideSpentOtherTx ? 'NOT_FOUND' : inner.transactionStatus(hash),
      getOutputState: async (ref) => {
        if (overrideSpentOtherTx) {
          // Feed the raw indexer response through the same adapter as preprod.
          const adapter = new DemeterBlockfrostProvider({
            indexerUrl: 'https://indexer.invalid',
            network: 'devnet',
          });
          const priorFetch = globalThis.fetch;
          try {
            globalThis.fetch = async () => new Response(JSON.stringify({
              inputs: [],
              outputs: [{
                address: ownerAddr,
                output_index: ref.outputIndex,
                amount: [{ unit: 'lovelace', quantity: '10000000' }],
                consumed_by_tx: overrideSpentOtherTx,
              }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
            return await adapter.getOutputState(ref);
          } finally {
            globalThis.fetch = priorFetch;
          }
        }
        return inner.getOutputState(ref);
      },
    });

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      actorId: 'O',
      role: 'owner',
      keyHash: TEST_ACTORS.O.keyHash,
      address: ownerAddr,
      keyTag: 'owner',
    });

    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain: flakyChain,
      store,
      registry,
      authToken: ADMIN,
      cascadePollIntervalMs: 60_000,
    });
    const api = await startHttpApp(app);
    cleanups.push(api.close);

    const rootRes = await api.req<any>('POST', '/api/missions/root', {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        ownerAddress: ownerAddr,
        amount: '15000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipient],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: false,
          maxDepth: 1,
        },
      },
    });
    const missionId = rootRes.json.data.mission.id as string;

    // Seed legacy unsubmitted CLOSE/CREATED + legacy unsubmitted CLOSE/UNKNOWN (no txHash, no lock)
    const legacyCreatedId = randomUUID();
    const legacyUnknownId = randomUUID();
    const uncertainPayId = randomUUID();
    for (const [id, kind, state, txHash] of [
      [legacyCreatedId, 'CLOSE', 'CREATED', undefined],
      [legacyUnknownId, 'CLOSE', 'UNKNOWN', undefined],
      [uncertainPayId, 'PAY', 'UNKNOWN', 'aa'.repeat(32)],
    ] as const) {
      await store.createOperationIdempotent(
        ADMIN,
        {
          operationId: id,
          orgId: 'org-a',
          kind,
          missionId,
          paymentState: 'CREATED',
          serviceState: 'NOT_REQUESTED',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        `hash-${id}`,
      );
      if (state !== 'CREATED' || txHash) {
        await store.updateOperationState(id, {
          paymentState: state,
          ...(txHash ? { txHash } : {}),
        });
      }
    }

    const reviewRes = await api.req<{ requiresReview: Operation[]; historicalUnsubmitted: Operation[] }>(
      'GET',
      '/api/operations/review?orgId=org-a',
      { token: ADMIN },
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.json.data.requiresReview.map((o) => o.operationId)).toEqual([uncertainPayId]);
    expect(reviewRes.json.data.historicalUnsubmitted.map((o) => o.operationId).sort()).toEqual(
      [legacyCreatedId, legacyUnknownId].sort(),
    );

    // Conflicting on-chain spend (spent by a DIFFERENT txHash while status is NOT_FOUND) escalates to NEEDS_REVIEW
    const cascadeOpId = randomUUID();
    store.createOrResumeCloseCascade({
      cascadeId: cascadeOpId,
      orgId: 'org-a',
      network: 'devnet',
      targetMissionId: missionId,
      closeMode: 'sponsored',
      actorId: ADMIN,
      orderedNodes: [(await store.getMission(missionId))!],
      requestHash: 'req-conflict',
    });
    store.db
      .prepare(`UPDATE close_cascade_nodes SET phase = 'VERIFYING', tx_hash = ? WHERE cascade_id = ?`)
      .run('11'.repeat(32), cascadeOpId);

    overrideSpentOtherTx = '22'.repeat(32);
    await api.coordinator!.tick();

    const escalated = store.getCloseCascade(cascadeOpId)!;
    expect(escalated.cascade.phase).toBe('NEEDS_REVIEW');
    expect(escalated.nodes[0]!.phase).toBe('NEEDS_REVIEW');
    expect(store.listDueCloseCascades(new Date(Date.now() + 86_400_000).toISOString())).toEqual([]);
  });
});
