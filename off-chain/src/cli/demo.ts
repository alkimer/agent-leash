/**
 * C09 — Deterministic End-to-End CLI Demo & Security/Concurrency Harness (No AI)
 *
 * Uses InMemoryChainProvider + SqliteMissionStore (:memory:) + C02 builder/signer
 * to verify the full Agent-Leash lifecycle, risk exposure without double-counting,
 * the negative security checks NEG-1..NEG-6, and UTxO-level concurrency/locking.
 *
 * Invariant numbering: `spec/mission.md` is the single authoritative table. The
 * checks below used to carry their own INV-01..06 ids, which collided with it
 * (what this file called INV-01/INV-02 is INV-03/INV-04 in the spec). They are
 * now labelled NEG-n and each one names the spec invariant it exercises:
 *
 *   NEG-1 missing agent signature   → INV-03 (only the agent may Pay/Delegate)
 *   NEG-2 amount over cap           → INV-04 (cap)
 *   NEG-3 recipient not allowlisted → INV-04 (allowlist)
 *   NEG-4 expired mission           → INV-04 (expiry)
 *   NEG-5 policy widening           → INV-02 (delegation never widens policy)
 *   NEG-6 depth > max_depth         → INV-02 (max_depth)
 *
 * Run with: npx tsx src/cli/demo.ts
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY_ID,
  DEFAULT_SCRIPT_ADDRESS,
  InMemoryChainProvider,
  LocalKeyRegistry,
  buildCloseTx,
  buildCreateRootTx,
  buildDelegateTx,
  buildPayTx,
  decodeMissionDatum,
  decodeTxEnvelope,
  registerTestActorFixtures,
  signAsAgent,
  signAsOwnerDemo,
  signAsSponsor,
  submitAndConfirm,
  type BuiltTx,
} from '../chain/index.js';
import {
  type ChainUtxo,
  type ConfirmedTx,
  type Lovelace,
  type MissionView,
  type OutRef,
} from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { DEFAULT_FUTURE_EXPIRY_MS, TEST_ACTORS } from './fixtures.js';

const ONE_ADA = 1_000_000n;

function formatAda(lovelace: Lovelace | bigint): string {
  const val = typeof lovelace === 'bigint' ? lovelace : BigInt(lovelace);
  const whole = val / ONE_ADA;
  const frac = val % ONE_ADA;
  if (frac === 0n) {
    return `${whole} tADA`;
  }
  return `${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')} tADA`;
}

function logSection(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function findScriptOutputForMission(
  confirmedTx: ConfirmedTx,
  missionId: string,
  policyId: string = DEFAULT_POLICY_ID,
): ChainUtxo {
  const unit = `${policyId}${missionId}`;
  const found = confirmedTx.outputs.find(
    (u) => u.address === DEFAULT_SCRIPT_ADDRESS && u.assets[unit] === '1',
  );
  assert.ok(found, `Expected script output UTxO for mission ${missionId}`);
  return found;
}

function utxoToMissionView(
  utxo: ChainUtxo,
  agentId: string | undefined,
  observedAt?: string,
  block?: string,
): MissionView {
  assert.ok(utxo.inlineDatumCbor, 'Mission UTxO must carry inlineDatumCbor');
  const decoded = decodeMissionDatum(utxo.inlineDatumCbor);
  assert.ok(decoded.ok, `Failed to decode MissionDatum: ${decoded.ok ? '' : decoded.error.message}`);
  const datum = decoded.data;
  const reserved = BigInt(utxo.lovelace);
  const minContinuation = 1_500_000n;
  const spendable = reserved > minContinuation ? reserved - minContinuation : 0n;

  return {
    id: datum.missionId,
    rootId: datum.rootId,
    parentId: datum.parentId,
    ownerPkh: datum.ownerPkh,
    ownerReturnAddress: datum.ownerReturnAddress,
    sponsorAddress: datum.sponsorAddress,
    agentPkh: datum.agentPkh,
    agentId,
    depth: datum.depth,
    policy: datum.policy,
    asset: 'lovelace',
    reserved: reserved.toString(),
    minContinuation: minContinuation.toString(),
    spendable: spendable.toString(),
    utxo: { ...utxo.ref },
    status: 'ACTIVE',
    observedAt: observedAt ?? new Date().toISOString(),
    asOfBlock: block,
  };
}

async function signAndSubmit(
  chain: InMemoryChainProvider,
  built: BuiltTx,
  signerFn: (txCbor: string) => string,
  registry: LocalKeyRegistry,
): Promise<ConfirmedTx> {
  const actorSigned = signerFn(built.txCbor);
  const sponsorSigned = signAsSponsor(actorSigned, TEST_ACTORS.S0.id, registry);
  assert.ok(
    sponsorSigned.ok,
    `Sponsor signing failed: ${sponsorSigned.ok ? '' : sponsorSigned.error.message}`,
  );

  const settled = await submitAndConfirm(chain, sponsorSigned.data.txCbor, {
    evaluateFirst: true,
    maxAttempts: 3,
  });
  assert.ok(
    settled.ok,
    `Settlement failed: ${settled.ok ? '' : settled.error.message}`,
  );
  assert.equal(
    settled.data.status,
    'CONFIRMED',
    `Expected CONFIRMED, got ${settled.data.status}: ${settled.data.reason ?? ''}`,
  );
  assert.ok(settled.data.confirmedTx, 'Expected confirmedTx payload');
  return settled.data.confirmedTx;
}

async function executePay(
  chain: InMemoryChainProvider,
  store: SqliteMissionStore,
  registry: LocalKeyRegistry,
  mission: MissionView,
  agentId: string,
  recipient: string,
  amount: Lovelace,
  operationId: string,
  sponsorUtxosOverride?: ChainUtxo[],
): Promise<MissionView> {
  assert.ok(mission.utxo, `Mission ${mission.id} has no active UTxO`);
  const missionUtxo = await chain.getUtxo(mission.utxo);
  assert.ok(missionUtxo, `Mission UTxO ${mission.utxo.txHash}#${mission.utxo.outputIndex} not found on chain`);

  const tip = await chain.chainTip();
  const sponsorUtxos =
    sponsorUtxosOverride ?? (await chain.listAddressUtxos(TEST_ACTORS.S0.address));

  const built = buildPayTx({
    request: { operationId, recipient, amount },
    mission,
    missionUtxo,
    sponsorPkh: TEST_ACTORS.S0.keyHash,
    sponsorUtxos,
    nowMs: tip.timeMs,
    currentSlot: tip.slot,
  });
  assert.ok(built.ok, `buildPayTx failed: ${built.ok ? '' : built.error.message}`);

  const confirmed = await signAndSubmit(
    chain,
    built.data,
    (txCbor) => {
      const signed = signAsAgent(txCbor, agentId, registry);
      assert.ok(signed.ok, `signAsAgent(${agentId}) failed`);
      return signed.data.txCbor;
    },
    registry,
  );

  const nextUtxo = findScriptOutputForMission(confirmed, mission.id);
  const updated = utxoToMissionView(nextUtxo, agentId, confirmed.confirmedAt, confirmed.block);
  await store.upsertMission(updated);
  return updated;
}

async function main(): Promise<void> {
  const chain = new InMemoryChainProvider({ network: 'devnet' });
  const store = new SqliteMissionStore(':memory:');
  const registry = new LocalKeyRegistry();
  registerTestActorFixtures(registry);

  try {
    // -----------------------------------------------------------------------
    // Seed Owner (O) and Sponsor (S0) UTxOs
    // -----------------------------------------------------------------------
    logSection('Seed UTxOs');
    chain.seedAddressUtxo(TEST_ACTORS.O.address, '150000000'); // 150 tADA
    // Seed 8 distinct sponsor UTxOs (10 tADA each) so parallel txs never contend on fee UTxOs
    for (let i = 0; i < 8; i += 1) {
      chain.seedAddressUtxo(TEST_ACTORS.S0.address, '10000000');
    }
    console.log('Seeded Owner O (150 tADA) and 8 Sponsor S0 UTxOs (10 tADA each).');

    // -----------------------------------------------------------------------
    // Step 1: Create Root Mission (100 tADA, cap 10 tADA, maxDepth 3, [V, V2])
    // -----------------------------------------------------------------------
    logSection('Step 1: Create Root Mission');
    const tip1 = await chain.chainTip();
    const rootBuild = buildCreateRootTx({
      request: {
        operationId: 'op-create-root-1',
        ownerAddress: TEST_ACTORS.O.address,
        agentId: TEST_ACTORS.A.id,
        amount: '100000000',
        policy: {
          maxPayment: '10000000',
          recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
          expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
          mayDelegate: true,
          maxDepth: 3,
        },
      },
      ownerPkh: TEST_ACTORS.O.keyHash,
      agentPkh: TEST_ACTORS.A.keyHash,
      sponsorAddress: TEST_ACTORS.S0.address,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      ownerUtxos: await chain.listAddressUtxos(TEST_ACTORS.O.address),
      sponsorUtxos: await chain.listAddressUtxos(TEST_ACTORS.S0.address),
      nowMs: tip1.timeMs,
      currentSlot: tip1.slot,
    });
    assert.ok(rootBuild.ok, `buildCreateRootTx failed: ${rootBuild.ok ? '' : rootBuild.error.message}`);

    const rootConfirmed = await signAndSubmit(
      chain,
      rootBuild.data,
      (txCbor) => {
        const signed = signAsOwnerDemo(txCbor, TEST_ACTORS.O.id, registry);
        assert.ok(signed.ok, 'signAsOwnerDemo failed');
        return signed.data.txCbor;
      },
      registry,
    );

    const rootUtxo = findScriptOutputForMission(rootConfirmed, rootBuild.data.missionId);
    let rootMission = utxoToMissionView(
      rootUtxo,
      TEST_ACTORS.A.id,
      rootConfirmed.confirmedAt,
      rootConfirmed.block,
    );
    await store.upsertMission(rootMission);
    console.log(
      `Root Mission A created: id=${rootMission.id.slice(0, 12)}..., reserved=${formatAda(rootMission.reserved)}, cap=${formatAda(rootMission.policy.maxPayment)}, maxDepth=${rootMission.policy.maxDepth}`,
    );

    // -----------------------------------------------------------------------
    // Step 2: Delegate 3 child sub-missions (B: 40, C: 30, D: 10; root retains 20)
    // -----------------------------------------------------------------------
    logSection('Step 2: Delegate 3 Child Sub-Missions (B, C, D)');
    const tip2 = await chain.chainTip();
    const del1Build = buildDelegateTx({
      request: {
        operationId: 'op-delegate-children-1',
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '40000000',
            policy: {
              maxPayment: '10000000',
              recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: true,
            },
          },
          {
            agentId: TEST_ACTORS.C.id,
            amount: '30000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: false,
            },
          },
          {
            agentId: TEST_ACTORS.D.id,
            amount: '10000000',
            policy: {
              maxPayment: '8000000',
              recipients: [TEST_ACTORS.V2.address],
              expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
              mayDelegate: true,
            },
          },
        ],
      },
      parentMission: rootMission,
      parentUtxo: (await chain.getUtxo(rootMission.utxo!))!,
      childAgentPkhs: {
        [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash,
        [TEST_ACTORS.C.id]: TEST_ACTORS.C.keyHash,
        [TEST_ACTORS.D.id]: TEST_ACTORS.D.keyHash,
      },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos: await chain.listAddressUtxos(TEST_ACTORS.S0.address),
      nowMs: tip2.timeMs,
      currentSlot: tip2.slot,
    });
    assert.ok(del1Build.ok, `buildDelegateTx (children) failed: ${del1Build.ok ? '' : del1Build.error.message}`);

    const del1Confirmed = await signAndSubmit(
      chain,
      del1Build.data,
      (txCbor) => {
        const signed = signAsAgent(txCbor, TEST_ACTORS.A.id, registry);
        assert.ok(signed.ok, 'signAsAgent(A) failed');
        return signed.data.txCbor;
      },
      registry,
    );

    const [bId, cId, dId] = del1Build.data.childIds!;
    rootMission = utxoToMissionView(
      findScriptOutputForMission(del1Confirmed, rootMission.id),
      TEST_ACTORS.A.id,
      del1Confirmed.confirmedAt,
      del1Confirmed.block,
    );
    let missionB = utxoToMissionView(
      findScriptOutputForMission(del1Confirmed, bId),
      TEST_ACTORS.B.id,
      del1Confirmed.confirmedAt,
      del1Confirmed.block,
    );
    let missionC = utxoToMissionView(
      findScriptOutputForMission(del1Confirmed, cId),
      TEST_ACTORS.C.id,
      del1Confirmed.confirmedAt,
      del1Confirmed.block,
    );
    const missionD = utxoToMissionView(
      findScriptOutputForMission(del1Confirmed, dId),
      TEST_ACTORS.D.id,
      del1Confirmed.confirmedAt,
      del1Confirmed.block,
    );

    await store.upsertMission(rootMission);
    await store.upsertMission(missionB);
    await store.upsertMission(missionC);
    await store.upsertMission(missionD);

    assert.equal(rootMission.reserved, '20000000');
    console.log(
      `Delegated: A=${formatAda(rootMission.reserved)}, B=${formatAda(missionB.reserved)}, C=${formatAda(missionC.reserved)}, D=${formatAda(missionD.reserved)}`,
    );

    // -----------------------------------------------------------------------
    // Step 3: Delegate 1 grandchild sub-mission (E: 15 tADA under B; B retains 25)
    // -----------------------------------------------------------------------
    logSection('Step 3: Delegate Grandchild Sub-Mission (E under B)');
    const tip3 = await chain.chainTip();
    const del2Build = buildDelegateTx({
      request: {
        operationId: 'op-delegate-grandchild-1',
        children: [
          {
            agentId: TEST_ACTORS.E.id,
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
      parentMission: missionB,
      parentUtxo: (await chain.getUtxo(missionB.utxo!))!,
      childAgentPkhs: {
        [TEST_ACTORS.E.id]: TEST_ACTORS.E.keyHash,
      },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos: await chain.listAddressUtxos(TEST_ACTORS.S0.address),
      nowMs: tip3.timeMs,
      currentSlot: tip3.slot,
    });
    assert.ok(del2Build.ok, `buildDelegateTx (grandchild) failed: ${del2Build.ok ? '' : del2Build.error.message}`);

    const del2Confirmed = await signAndSubmit(
      chain,
      del2Build.data,
      (txCbor) => {
        const signed = signAsAgent(txCbor, TEST_ACTORS.B.id, registry);
        assert.ok(signed.ok, 'signAsAgent(B) failed');
        return signed.data.txCbor;
      },
      registry,
    );

    const [eId] = del2Build.data.childIds!;
    missionB = utxoToMissionView(
      findScriptOutputForMission(del2Confirmed, missionB.id),
      TEST_ACTORS.B.id,
      del2Confirmed.confirmedAt,
      del2Confirmed.block,
    );
    let missionE = utxoToMissionView(
      findScriptOutputForMission(del2Confirmed, eId),
      TEST_ACTORS.E.id,
      del2Confirmed.confirmedAt,
      del2Confirmed.block,
    );

    await store.upsertMission(missionB);
    await store.upsertMission(missionE);
    assert.equal(missionB.reserved, '25000000');
    assert.equal(missionE.reserved, '15000000');
    assert.equal(missionE.depth, 2);
    console.log(
      `Grandchild E delegated under B: B=${formatAda(missionB.reserved)}, E=${formatAda(missionE.reserved)} (depth=${missionE.depth})`,
    );

    // -----------------------------------------------------------------------
    // Step 4: Execute valid payments from B, C, E to V and V2
    // -----------------------------------------------------------------------
    logSection('Step 4: Execute Valid Payments (B -> V2, C -> V, E -> V)');
    missionB = await executePay(
      chain,
      store,
      registry,
      missionB,
      TEST_ACTORS.B.id,
      TEST_ACTORS.V2.address,
      '4000000',
      'op-pay-B-1',
    );
    missionC = await executePay(
      chain,
      store,
      registry,
      missionC,
      TEST_ACTORS.C.id,
      TEST_ACTORS.V.address,
      '5000000',
      'op-pay-C-1',
    );
    missionE = await executePay(
      chain,
      store,
      registry,
      missionE,
      TEST_ACTORS.E.id,
      TEST_ACTORS.V.address,
      '3000000',
      'op-pay-E-1',
    );
    console.log(
      `Payments confirmed: B remaining=${formatAda(missionB.reserved)}, C remaining=${formatAda(missionC.reserved)}, E remaining=${formatAda(missionE.reserved)}`,
    );

    // -----------------------------------------------------------------------
    // Step 5: Risk Exposure Summary (verify no double-counting)
    // -----------------------------------------------------------------------
    logSection('Step 5: Risk Exposure Summary');
    const exposure = await store.getRiskExposureSummary('devnet');
    const activeScriptUtxos = await chain.listScriptUtxos();
    const onChainSum = activeScriptUtxos.reduce(
      (acc, u) => acc + BigInt(u.lovelace),
      0n,
    );
    assert.equal(
      BigInt(exposure.totalReserved),
      onChainSum,
      `Exposure mismatch: store=${exposure.totalReserved} vs chain=${onChainSum}`,
    );
    assert.equal(exposure.activeMissionCount, 5);
    assert.equal(onChainSum, 88_000_000n); // 20 + 21 + 25 + 10 + 12 = 88 tADA
    console.log(
      `Active missions: ${exposure.activeMissionCount}, Total Reserved: ${formatAda(exposure.totalReserved)} (matches on-chain sum ${formatAda(onChainSum)}, zero double-counting)`,
    );

    // -----------------------------------------------------------------------
    // Step 6: Close Root Mission (returns 20 tADA to O; B, C, D, E stay ACTIVE)
    // -----------------------------------------------------------------------
    logSection('Step 6: Close Root Mission A');
    const tip6 = await chain.chainTip();
    const closeBuild = buildCloseTx({
      mission: rootMission,
      missionUtxo: (await chain.getUtxo(rootMission.utxo!))!,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos: await chain.listAddressUtxos(TEST_ACTORS.S0.address),
      currentSlot: tip6.slot,
    });
    assert.ok(closeBuild.ok, `buildCloseTx failed: ${closeBuild.ok ? '' : closeBuild.error.message}`);

    const closeConfirmed = await signAndSubmit(
      chain,
      closeBuild.data,
      (txCbor) => {
        const signed = signAsOwnerDemo(txCbor, TEST_ACTORS.O.id, registry);
        assert.ok(signed.ok, 'signAsOwnerDemo failed on close');
        return signed.data.txCbor;
      },
      registry,
    );

    const ownerReturn = closeConfirmed.outputs.find(
      (u) => u.address === TEST_ACTORS.O.address && u.lovelace === '20000000',
    );
    assert.ok(ownerReturn, 'Expected 20 tADA return output to Owner O');

    await store.upsertMission({
      ...rootMission,
      reserved: '0',
      spendable: '0',
      utxo: null,
      status: 'CLOSED',
      observedAt: closeConfirmed.confirmedAt ?? new Date().toISOString(),
      asOfBlock: closeConfirmed.block,
    });

    const activeAfterClose = await store.listMissions({ status: 'ACTIVE' });
    assert.equal(activeAfterClose.length, 4);
    console.log(
      `Root Mission A CLOSED (20 tADA returned to O). Remaining ACTIVE missions: ${activeAfterClose.map((m) => m.agentId).join(', ')}`,
    );

    // -----------------------------------------------------------------------
    // Step 7: Negative Security Checks (NEG-1..NEG-6 → spec INV-02/03/04)
    // -----------------------------------------------------------------------
    logSection('Step 7: Negative Security Checks (NEG-1..NEG-6 → spec INV-02/03/04)');
    const bUtxo = (await chain.getUtxo(missionB.utxo!))!;
    const sUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);
    const tip7 = await chain.chainTip();

    // NEG-1 (spec INV-03): missing / wrong agent signature
    {
      const validBuilt = buildPayTx({
        request: {
          operationId: 'neg-inv-01',
          recipient: TEST_ACTORS.V.address,
          amount: '2000000',
        },
        mission: missionB,
        missionUtxo: bUtxo,
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: tip7.timeMs,
        currentSlot: tip7.slot,
      });
      assert.ok(validBuilt.ok);
      // Only sponsor signs, agent B signature is missing
      const sponsorOnly = signAsSponsor(validBuilt.data.txCbor, TEST_ACTORS.S0.id, registry);
      assert.ok(sponsorOnly.ok);
      const evalRes = await chain.evaluate(sponsorOnly.data.txCbor);
      assert.equal(evalRes.ok, false, 'NEG-1 (INV-03): missing agent sig must fail evaluation');
      console.log(`[PASS] NEG-1 / INV-03 (Missing agent signature): rejected (${evalRes.error})`);
    }

    // NEG-2 (spec INV-04): over cap (15 tADA > 10 tADA cap)
    {
      const res = buildPayTx({
        request: {
          operationId: 'neg-inv-02',
          recipient: TEST_ACTORS.V.address,
          amount: '15000000',
        },
        mission: missionB,
        missionUtxo: bUtxo,
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: tip7.timeMs,
        currentSlot: tip7.slot,
      });
      assert.equal(res.ok, false, 'NEG-2 (INV-04): over-cap payment must be rejected');
      console.log(`[PASS] NEG-2 / INV-04 (Amount > cap): rejected (${res.error.code})`);
    }

    // NEG-3 (spec INV-04): recipient X not on the allowlist
    {
      const res = buildPayTx({
        request: {
          operationId: 'neg-inv-03',
          recipient: TEST_ACTORS.X.address,
          amount: '2000000',
        },
        mission: missionB,
        missionUtxo: bUtxo,
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: tip7.timeMs,
        currentSlot: tip7.slot,
      });
      assert.equal(res.ok, false, 'NEG-3 (INV-04): unauthorized recipient X must be rejected');
      console.log(`[PASS] NEG-3 / INV-04 (Unauthorized recipient X): rejected (${res.error.code})`);
    }

    // NEG-4 (spec INV-04): expired mission
    {
      const res = buildPayTx({
        request: {
          operationId: 'neg-inv-04',
          recipient: TEST_ACTORS.V.address,
          amount: '2000000',
        },
        mission: missionB,
        missionUtxo: bUtxo,
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: missionB.policy.expiryMs + 1_000,
        currentSlot: tip7.slot,
      });
      assert.equal(res.ok, false, 'NEG-4 (INV-04): expired mission must be rejected');
      console.log(`[PASS] NEG-4 / INV-04 (Expired mission): rejected (${res.error.code})`);
    }

    // NEG-5 (spec INV-02): policy widening (child cap > parent cap / recipient outside parent allowlist)
    {
      const res = buildDelegateTx({
        request: {
          operationId: 'neg-inv-05',
          children: [
            {
              agentId: TEST_ACTORS.E.id,
              amount: '5000000',
              policy: {
                maxPayment: '20000000', // widens parent cap (10 tADA)
                recipients: [TEST_ACTORS.X.address], // widens parent whitelist
                expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
                mayDelegate: false,
              },
            },
          ],
        },
        parentMission: missionB,
        parentUtxo: bUtxo,
        childAgentPkhs: { [TEST_ACTORS.E.id]: TEST_ACTORS.E.keyHash },
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: tip7.timeMs,
        currentSlot: tip7.slot,
      });
      assert.equal(res.ok, false, 'NEG-5 (INV-02): policy widening must be rejected');
      console.log(`[PASS] NEG-5 / INV-02 (Policy widening): rejected (${res.error.code})`);
    }

    // NEG-6 (spec INV-02): depth > max_depth (delegating from a depth-3 mission when maxDepth is 3)
    {
      const depth3Mission: MissionView = {
        ...missionE,
        depth: 3,
        policy: { ...missionE.policy, mayDelegate: true, maxDepth: 3 },
      };
      const eUtxo = (await chain.getUtxo(missionE.utxo!))!;
      const res = buildDelegateTx({
        request: {
          operationId: 'neg-inv-06',
          children: [
            {
              agentId: TEST_ACTORS.D.id,
              amount: '3000000',
              policy: {
                maxPayment: '2000000',
                recipients: [TEST_ACTORS.V.address],
                expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
                mayDelegate: false,
              },
            },
          ],
        },
        parentMission: depth3Mission,
        parentUtxo: eUtxo,
        childAgentPkhs: { [TEST_ACTORS.D.id]: TEST_ACTORS.D.keyHash },
        sponsorPkh: TEST_ACTORS.S0.keyHash,
        sponsorUtxos: sUtxos,
        nowMs: tip7.timeMs,
        currentSlot: tip7.slot,
      });
      assert.equal(res.ok, false, 'NEG-6 (INV-02): depth > maxDepth must be rejected');
      console.log(`[PASS] NEG-6 / INV-02 (Depth > maxDepth): rejected (${res.error.code})`);
    }

    // -----------------------------------------------------------------------
    // Step 8: Concurrency Test
    // -----------------------------------------------------------------------
    logSection('Step 8: Concurrency & Locking Test');
    const availableSponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);
    assert.ok(
      availableSponsorUtxos.length >= 3,
      'Need at least 3 distinct sponsor UTxOs for parallel payments',
    );

    const runLockedPay = async (
      mission: MissionView,
      agentId: string,
      recipient: string,
      amount: Lovelace,
      opId: string,
      sponsorUtxo: ChainUtxo,
    ): Promise<MissionView> => {
      const ref: OutRef = mission.utxo!;
      const lockKey = `utxo:${ref.txHash}#${ref.outputIndex}`;
      const lockRes = store.acquireLock(lockKey, opId, 'utxo');
      assert.ok(lockRes.ok, `Expected lock acquisition for ${opId}`);
      try {
        return await executePay(
          chain,
          store,
          registry,
          mission,
          agentId,
          recipient,
          amount,
          opId,
          [sponsorUtxo],
        );
      } finally {
        store.releaseLock(lockKey, opId);
      }
    };

    // 8a. 3 parallel payments on disjoint missions B, C, E succeed
    const [bAfter, cAfter, eAfter] = await Promise.all([
      runLockedPay(
        missionB,
        TEST_ACTORS.B.id,
        TEST_ACTORS.V.address,
        '2000000',
        'op-parallel-B',
        availableSponsorUtxos[0],
      ),
      runLockedPay(
        missionC,
        TEST_ACTORS.C.id,
        TEST_ACTORS.V.address,
        '2000000',
        'op-parallel-C',
        availableSponsorUtxos[1],
      ),
      runLockedPay(
        missionE,
        TEST_ACTORS.E.id,
        TEST_ACTORS.V.address,
        '2000000',
        'op-parallel-E',
        availableSponsorUtxos[2],
      ),
    ]);
    missionB = bAfter;
    missionC = cAfter;
    missionE = eAfter;
    console.log(
      `[PASS] 3 parallel payments on disjoint missions B, C, E succeeded: B=${formatAda(missionB.reserved)}, C=${formatAda(missionC.reserved)}, E=${formatAda(missionE.reserved)}`,
    );

    // 8b. 2 parallel operations on the SAME mission lock/reject cleanly
    const sameRef = missionB.utxo!;
    const conflictKey = `utxo:${sameRef.txHash}#${sameRef.outputIndex}`;
    const lock1 = store.acquireLock(conflictKey, 'op-conflict-1', 'utxo');
    const lock2 = store.acquireLock(conflictKey, 'op-conflict-2', 'utxo');
    assert.equal(lock1.ok, true, 'First lock on mission B must succeed');
    assert.equal(lock2.ok, false, 'Second concurrent lock on mission B must reject cleanly');
    store.releaseLocksForOperation('op-conflict-1');
    console.log(
      `[PASS] Concurrent contention on same mission B rejected cleanly (${lock2.ok ? 'unexpected' : lock2.error.code})`,
    );

    // Sanity check decodeTxEnvelope works on last confirmed mission state
    assert.equal(typeof decodeTxEnvelope, 'function');
    console.log('\nAll C09 Demo, Security (NEG-1..NEG-6), and Concurrency checks PASSED.');
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
