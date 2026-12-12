import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import {
  HdSponsorManager,
  InMemoryChainProvider,
  LocalKeyRegistry,
  TEST_DISTRIBUTOR,
  buildTopUpTx,
  encodeEnterpriseTestnetAddress,
  registerTestActorFixtures,
  signAsSponsor,
} from '../../src/chain/index.js';
import { DEFAULT_FUTURE_EXPIRY_MS, TEST_ACTORS } from '../../src/cli/fixtures.js';
import type {
  ClientWalletsView,
  FeeRecord,
  MissionView,
  Operation,
  TopUpRecord,
} from '../../src/shared/index.js';
import { SqliteMissionStore } from '../../src/storage/index.js';

const OWNER_B_KEY_HASH = '00000099' + '22'.repeat(24);
const OWNER_B_ADDRESS = encodeEnterpriseTestnetAddress(OWNER_B_KEY_HASH);

describe('Integration: Dual Wallets & Test Top-Ups', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let chain: InMemoryChainProvider;
  let hdSponsor: HdSponsorManager;

  let orgASponsorAddress = '';
  let orgBSponsorAddress = '';
  let rootId = '';
  let childId = '';
  const rootBudget = 100_000_000n; // 100 tADA
  const payAmount = 5_000_000n; // 5 tADA
  const delegateAmount = 20_000_000n; // 20 tADA

  let orgATreasuryBeforeCreate = 0n;
  let orgASponsorBeforeCreate = 0n;
  let orgBTreasuryInitial = 0n;
  let orgBSponsorInitial = 0n;

  const recordedTxHashes: string[] = [];

  async function postJson<T>(
    path: string,
    body: unknown,
  ): Promise<{ status: number; json: T }> {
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
    chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });

    // Seed distributor for test top-ups
    chain.seedAddressUtxo(TEST_DISTRIBUTOR.address, '5000000000000');

    // Seed distinct initial Treasury UTxOs for org-a (TEST_ACTORS.O) and org-b (OWNER_B)
    chain.seedAddressUtxo(TEST_ACTORS.O.address, '200000000000');
    chain.seedAddressUtxo(OWNER_B_ADDRESS, '150000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      id: 'O_B',
      role: 'owner',
      label: 'Org B Owner (TEST ONLY)',
      keyHash: OWNER_B_KEY_HASH,
      address: OWNER_B_ADDRESS,
    });

    hdSponsor = new HdSponsorManager({
      defaultNetwork: 'devnet',
      defaultRootRef: 'dual-wallets-test-root',
    });

    store = new SqliteMissionStore(':memory:');

    // Provision org-a (accountIndex 1) and org-b (accountIndex 2)
    await store.linkClientTreasury({
      orgId: 'org-a',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: TEST_ACTORS.O.address,
    });
    const sponsorA = await store.ensureSponsorWallet({
      orgId: 'org-a',
      network: 'devnet',
      rootRef: 'dual-wallets-test-root',
      deriveFn: (accountIndex) => {
        const acct = hdSponsor.derivePublicAccount(
          'devnet',
          'dual-wallets-test-root',
          accountIndex,
        );
        return { sponsorAddress: acct.address, sponsorPkh: acct.keyHash };
      },
    });
    orgASponsorAddress = sponsorA.sponsorAddress;

    await store.linkClientTreasury({
      orgId: 'org-b',
      network: 'devnet',
      ownerPkh: OWNER_B_KEY_HASH,
      returnAddress: OWNER_B_ADDRESS,
    });
    const sponsorB = await store.ensureSponsorWallet({
      orgId: 'org-b',
      network: 'devnet',
      rootRef: 'dual-wallets-test-root',
      deriveFn: (accountIndex) => {
        const acct = hdSponsor.derivePublicAccount(
          'devnet',
          'dual-wallets-test-root',
          accountIndex,
        );
        return { sponsorAddress: acct.address, sponsorPkh: acct.keyHash };
      },
    });
    orgBSponsorAddress = sponsorB.sponsorAddress;

    // Seed initial balance for org-b sponsor so isolation can be verified
    chain.seedAddressUtxo(orgBSponsorAddress, '50000000000');

    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain,
      store,
      registry,
      sponsorManager: hdSponsor,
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

  it('1. provisions isolated org-a (accountIndex 1) and org-b (accountIndex 2) with live balances', async () => {
    const [resA, resB] = await Promise.all([
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-a',
      ),
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-b',
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resA.json.ok).toBe(true);
    expect(resB.status).toBe(200);
    expect(resB.json.ok).toBe(true);

    const wA = resA.json.data;
    const wB = resB.json.data;

    expect(wA.orgId).toBe('org-a');
    expect(wB.orgId).toBe('org-b');
    expect(wA.sponsor?.accountIndex).toBe(1);
    expect(wB.sponsor?.accountIndex).toBe(2);

    expect(wA.treasury.address).toBe(TEST_ACTORS.O.address);
    expect(wB.treasury.address).toBe(OWNER_B_ADDRESS);
    expect(wA.treasury.address).not.toBe(wB.treasury.address);

    expect(wA.sponsor?.address).toBe(orgASponsorAddress);
    expect(wB.sponsor?.address).toBe(orgBSponsorAddress);
    expect(wA.sponsor?.address).not.toBe(wB.sponsor?.address);

    expect(wA.treasury.freshness).toBe('LIVE');
    expect(wA.treasury.confirmedLovelace).toBe('200000000000');
    expect(wA.sponsor?.confirmedLovelace).toBe('0');

    expect(wB.treasury.freshness).toBe('LIVE');
    expect(wB.treasury.confirmedLovelace).toBe('150000000000');
    expect(wB.sponsor?.confirmedLovelace).toBe('50000000000');

    orgBTreasuryInitial = BigInt(wB.treasury.confirmedLovelace);
    orgBSponsorInitial = BigInt(wB.sponsor!.confirmedLovelace);
  });

  it('2. executes POST /api/admin/test-topups for org-a with 20% markup, txHash, and idempotent replay', async () => {
    const topupId = `topup-${randomUUID()}`;
    const payload = {
      topupId,
      orgId: 'org-a',
      treasuryLovelace: '50000000000', // 50,000 tADA
      sponsorLovelace: '25000000000', // 25,000 tADA
    };

    const first = await postJson<{ ok: boolean; data: TopUpRecord }>(
      '/api/admin/test-topups',
      payload,
    );
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    expect(first.json.data.topupId).toBe(topupId);
    expect(first.json.data.orgId).toBe('org-a');
    expect(first.json.data.status).toBe('CONFIRMED');
    expect(first.json.data.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.json.data.simulatedUsdCents).toBeGreaterThan(0);
    // Illustrative 20% markup
    expect(first.json.data.simulatedMarkupCents).toBe(
      Math.round(first.json.data.simulatedUsdCents * 0.2),
    );

    // Idempotent replay with same topupId returns same txHash without double-funding
    const replay = await postJson<{ ok: boolean; data: TopUpRecord }>(
      '/api/admin/test-topups',
      payload,
    );
    expect(replay.status).toBe(200);
    expect(replay.json.ok).toBe(true);
    expect(replay.json.data.txHash).toBe(first.json.data.txHash);

    // Check live balance increase on org-a, and org-b unchanged
    const [resA, resB] = await Promise.all([
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-a',
      ),
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-b',
      ),
    ]);

    expect(BigInt(resA.json.data.treasury.confirmedLovelace)).toBe(
      200_000_000_000n + 50_000_000_000n,
    );
    expect(BigInt(resA.json.data.sponsor!.confirmedLovelace)).toBe(
      25_000_000_000n,
    );
    expect(BigInt(resB.json.data.treasury.confirmedLovelace)).toBe(
      orgBTreasuryInitial,
    );
    expect(BigInt(resB.json.data.sponsor!.confirmedLovelace)).toBe(
      orgBSponsorInitial,
    );

    // Seed an extra sponsor UTxO via top-up so concurrent/sequential Pay+Delegate have disjoint UTxOs
    const secondTopup = await postJson<{ ok: boolean; data: TopUpRecord }>(
      '/api/admin/test-topups',
      {
        topupId: `topup-${randomUUID()}`,
        orgId: 'org-a',
        treasuryLovelace: '0',
        sponsorLovelace: '10000000000',
      },
    );
    expect(secondTopup.status).toBe(200);

    const afterSecond = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    orgATreasuryBeforeCreate = BigInt(
      afterSecond.json.data.treasury.confirmedLovelace,
    );
    orgASponsorBeforeCreate = BigInt(
      afterSecond.json.data.sponsor!.confirmedLovelace,
    );
  });

  it('3. CreateRoot deducts B from org-a Treasury and fee from org-a Sponsor without affecting org-b', async () => {
    const { status, json } = await postJson<{
      ok: boolean;
      data: { operation: Operation; mission: MissionView };
    }>('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress: TEST_ACTORS.O.address,
      agentId: 'A',
      amount: rootBudget.toString(),
      policy: {
        maxPayment: '10000000',
        recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
        expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
        mayDelegate: true,
        maxDepth: 2,
      },
    });

    expect(status).toBe(201);
    expect(json.ok).toBe(true);
    expect(json.data.operation.paymentState).toBe('CONFIRMED');
    expect(json.data.mission.sponsorAddress).toBe(orgASponsorAddress);
    rootId = json.data.mission.id;
    if (json.data.operation.txHash) {
      recordedTxHashes.push(json.data.operation.txHash);
    }

    const [resA, resB] = await Promise.all([
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-a',
      ),
      getJson<{ ok: boolean; data: ClientWalletsView }>(
        '/api/client/wallets?orgId=org-b',
      ),
    ]);

    const treasuryDelta =
      orgATreasuryBeforeCreate -
      BigInt(resA.json.data.treasury.confirmedLovelace);
    const sponsorDelta =
      orgASponsorBeforeCreate -
      BigInt(resA.json.data.sponsor!.confirmedLovelace);

    expect(treasuryDelta).toBe(rootBudget);
    expect(sponsorDelta).toBeGreaterThan(0n);

    // org-b untouched
    expect(BigInt(resB.json.data.treasury.confirmedLovelace)).toBe(
      orgBTreasuryInitial,
    );
    expect(BigInt(resB.json.data.sponsor!.confirmedLovelace)).toBe(
      orgBSponsorInitial,
    );
  });

  it('4. Delegate and Pay deduct fees from org-a Sponsor and record fee_records in GET /api/client/fees', async () => {
    const beforeOps = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const sponsorBefore = BigInt(beforeOps.json.data.sponsor!.confirmedLovelace);

    const delegateRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${rootId}/delegate`,
      {
        operationId: randomUUID(),
        children: [
          {
            agentId: 'B',
            amount: delegateAmount.toString(),
            policy: {
              maxPayment: '8000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: false,
            },
          },
        ],
      },
    );
    expect(delegateRes.status).toBe(200);
    expect(delegateRes.json.data.paymentState).toBe('CONFIRMED');
    childId = delegateRes.json.data.childIds![0]!;
    if (delegateRes.json.data.txHash) {
      recordedTxHashes.push(delegateRes.json.data.txHash);
    }

    const payRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${childId}/pay`,
      {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
      },
    );
    expect(payRes.status).toBe(200);
    expect(payRes.json.data.paymentState).toBe('CONFIRMED');
    if (payRes.json.data.txHash) {
      recordedTxHashes.push(payRes.json.data.txHash);
    }

    const afterOps = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const sponsorAfter = BigInt(afterOps.json.data.sponsor!.confirmedLovelace);
    expect(sponsorAfter).toBeLessThan(sponsorBefore);

    const [feesA, feesB] = await Promise.all([
      getJson<{
        ok: boolean;
        data: { orgId: string; fees: FeeRecord[]; totalFeesPaid: string };
      }>('/api/client/fees?orgId=org-a'),
      getJson<{
        ok: boolean;
        data: { orgId: string; fees: FeeRecord[]; totalFeesPaid: string };
      }>('/api/client/fees?orgId=org-b'),
    ]);

    expect(feesA.status).toBe(200);
    expect(feesA.json.ok).toBe(true);
    expect(feesA.json.data.fees.length).toBeGreaterThanOrEqual(3);
    expect(BigInt(feesA.json.data.totalFeesPaid)).toBeGreaterThan(0n);

    for (const fee of feesA.json.data.fees) {
      expect(fee.orgId).toBe('org-a');
      expect(fee.sponsorAddress).toBe(orgASponsorAddress);
      expect(fee.costType).toBe('NETWORK_FEE');
    }

    for (const txHash of recordedTxHashes) {
      expect(feesA.json.data.fees.some((f) => f.txHash === txHash)).toBe(true);
    }

    expect(feesB.status).toBe(200);
    expect(feesB.json.data.fees).toHaveLength(0);
    expect(feesB.json.data.totalFeesPaid).toBe('0');
  });

  it('5. Close with mode=sovereign succeeds and returns B to Treasury even when org-a Sponsor has 0 UTxOs', async () => {
    // Drain all remaining UTxOs from org-a Sponsor so Sponsor has 0 UTxOs on-chain
    const sponsorUtxos = await chain.listAddressUtxos(orgASponsorAddress);
    expect(sponsorUtxos.length).toBeGreaterThan(0);

    const totalSponsorLovelace = sponsorUtxos.reduce(
      (sum, u) => sum + BigInt(u.lovelace),
      0n,
    );
    const drainFee = 200_000n;
    const sponsorAcct = hdSponsor.derivePublicAccount(
      'devnet',
      'dual-wallets-test-root',
      1,
    );
    const drainRegistry = new LocalKeyRegistry();
    drainRegistry.registerActor({
      actorId: 'sponsor:org-a:drain',
      role: 'sponsor',
      keyHash: sponsorAcct.keyHash,
      address: sponsorAcct.address,
      keyTag: 'drain-test',
    });
    const builtDrain = await buildTopUpTx({
      chain,
      network: 'devnet',
      distributorAddress: orgASponsorAddress,
      distributorPkh: sponsorAcct.keyHash,
      treasuryAddress: TEST_DISTRIBUTOR.address,
      treasuryLovelace: (totalSponsorLovelace - drainFee).toString(),
      sponsorLovelace: '0',
      topupId: `drain-${randomUUID()}`,
      feeLovelace: drainFee.toString(),
    });
    expect(builtDrain.ok).toBe(true);
    if (!builtDrain.ok) return;
    const signedDrain = signAsSponsor(
      builtDrain.data.txCbor,
      'sponsor:org-a:drain',
      drainRegistry,
    );
    expect(signedDrain.ok).toBe(true);
    if (!signedDrain.ok) return;
    await chain.submit(signedDrain.data.txCbor);

    const remainingSponsorUtxos =
      await chain.listAddressUtxos(orgASponsorAddress);
    expect(remainingSponsorUtxos).toHaveLength(0);

    const walletsBeforeClose = await getJson<{
      ok: boolean;
      data: ClientWalletsView;
    }>('/api/client/wallets?orgId=org-a');
    expect(walletsBeforeClose.json.data.sponsor?.utxoCount).toBe(0);
    expect(walletsBeforeClose.json.data.sponsor?.confirmedLovelace).toBe('0');

    const treasuryBeforeClose = BigInt(
      walletsBeforeClose.json.data.treasury.confirmedLovelace,
    );
    const expectedReturn = rootBudget - delegateAmount; // 80 tADA remaining in root

    // The child keeps its own budget: closing the root must not return or re-fee it
    // (decision of 12/12/2026, AL-04 effect / AL-10). Each return and its own fee are
    // accounted separately, below and in case 6.
    const { json: childBeforeClose } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childId}`,
    );
    expect(childBeforeClose.data.status).toBe('ACTIVE');
    const childReserved = BigInt(childBeforeClose.data.reserved);
    expect(childReserved).toBeGreaterThan(0n);

    const closeOpId = randomUUID();
    const closeRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${rootId}/close`,
      {
        operationId: closeOpId,
        mode: 'sovereign',
      },
    );

    expect(closeRes.status).toBe(200);
    expect(closeRes.json.ok).toBe(true);
    expect(closeRes.json.data.paymentState).toBe('CONFIRMED');

    const walletsAfterClose = await getJson<{
      ok: boolean;
      data: ClientWalletsView;
    }>('/api/client/wallets?orgId=org-a');
    const treasuryAfterClose = BigInt(
      walletsAfterClose.json.data.treasury.confirmedLovelace,
    );

    // Owner paid the close fee from Treasury and received the root remainder (80 tADA) back:
    // exactly one return and exactly one fee, with the child's 20 tADA left untouched.
    expect(treasuryAfterClose).toBeGreaterThan(treasuryBeforeClose);
    const netGain = treasuryAfterClose - treasuryBeforeClose;
    expect(netGain).toBeGreaterThan(expectedReturn - 2_000_000n);
    expect(netGain).toBeLessThan(expectedReturn);

    // Exact accounting: net gain = this mission's return minus this close's own fee.
    const { json: feesAfterClose } = await getJson<{
      ok: boolean;
      data: { fees: FeeRecord[] };
    }>('/api/client/fees?orgId=org-a');
    const closeFees = feesAfterClose.data.fees.filter(
      (f) => f.operationId === closeOpId,
    );
    expect(closeFees).toHaveLength(1);
    const rootCloseFee = BigInt(closeFees[0]!.amount);
    expect(rootCloseFee).toBeGreaterThan(0n);
    expect(netGain).toBe(expectedReturn - rootCloseFee);

    // The child was neither closed nor charged: no cascade return, no cascade fee.
    const { json: childAfterClose } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childId}`,
    );
    expect(childAfterClose.data.status).toBe('ACTIVE');
    expect(BigInt(childAfterClose.data.reserved)).toBe(childReserved);
    expect(childAfterClose.data.utxo).not.toBeNull();
    expect(
      feesAfterClose.data.fees.some((f) => f.operationId.includes('cascade')),
    ).toBe(false);
  });

  it('6. Closing the child afterwards returns its own budget with its own separate fee', async () => {
    const walletsBefore = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const treasuryBefore = BigInt(walletsBefore.json.data.treasury.confirmedLovelace);
    const { json: childBefore } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childId}`,
    );
    const childReserved = BigInt(childBefore.data.reserved);

    const childCloseOpId = randomUUID();
    const closeChild = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${childId}/close`,
      { operationId: childCloseOpId, mode: 'sovereign' },
    );
    expect(closeChild.status).toBe(200);
    expect(closeChild.json.data.paymentState).toBe('CONFIRMED');

    const walletsAfter = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const treasuryAfter = BigInt(walletsAfter.json.data.treasury.confirmedLovelace);

    const { json: fees } = await getJson<{ ok: boolean; data: { fees: FeeRecord[] } }>(
      '/api/client/fees?orgId=org-a',
    );
    const childCloseFees = fees.data.fees.filter((f) => f.operationId === childCloseOpId);
    expect(childCloseFees).toHaveLength(1);
    const childCloseFee = BigInt(childCloseFees[0]!.amount);

    expect(treasuryAfter - treasuryBefore).toBe(childReserved - childCloseFee);

    const { json: childAfter } = await getJson<{ ok: boolean; data: MissionView }>(
      `/api/missions/${childId}`,
    );
    expect(childAfter.data.status).toBe('CLOSED');
    expect(childAfter.data.reserved).toBe('0');
  });
});
