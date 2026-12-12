import { describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  attachOwnerWitness,
  buildCloseTx,
  buildCreateRootTx,
  buildDelegateTx,
  buildPayTx,
  decodeTxEnvelope,
  encodeTxEnvelope,
  registerTestActorFixtures,
  signAsAgent,
  signAsOwnerDemo,
  signAsSponsor,
} from '../../src/chain/index.js';
import { TEST_ACTORS } from '../../src/cli/fixtures.js';
import { ErrorCodes, type MissionView } from '../../src/shared/index.js';

interface TestHarness {
  chain: InMemoryChainProvider;
  registry: LocalKeyRegistry;
  rootMission: MissionView;
  rootUtxo: Awaited<ReturnType<InMemoryChainProvider['listScriptUtxos']>>[number];
  nowMs: number;
  currentSlot: number;
}

async function setupRootMissionHarness(): Promise<TestHarness> {
  const chain = new InMemoryChainProvider({ network: 'devnet' });
  const registry = new LocalKeyRegistry();
  registerTestActorFixtures(registry);

  const tip = await chain.chainTip();
  const nowMs = tip.timeMs;
  const expiryMs = nowMs + 3_600_000;

  chain.seedAddressUtxo(TEST_ACTORS.O.address, '200000000');
  chain.seedAddressUtxo(TEST_ACTORS.S0.address, '50000000');

  const ownerUtxos = await chain.listAddressUtxos(TEST_ACTORS.O.address);
  const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

  const built = buildCreateRootTx({
    request: {
      ownerAddress: TEST_ACTORS.O.address,
      agentId: TEST_ACTORS.A.id,
      amount: '100000000',
      policy: {
        maxPayment: '25000000',
        recipients: [TEST_ACTORS.V.address],
        expiryMs,
        mayDelegate: true,
        maxDepth: 2,
      },
    },
    ownerPkh: TEST_ACTORS.O.keyHash,
    agentPkh: TEST_ACTORS.A.keyHash,
    sponsorAddress: TEST_ACTORS.S0.address,
    sponsorPkh: TEST_ACTORS.S0.keyHash,
    ownerUtxos,
    sponsorUtxos,
    nowMs,
    currentSlot: tip.slot,
  });

  if (!built.ok) {
    throw new Error(`Failed to build root tx: ${built.error.message}`);
  }

  const ownerSigned = signAsOwnerDemo(built.data.txCbor, TEST_ACTORS.O.id, registry);
  if (!ownerSigned.ok) throw new Error(ownerSigned.error.message);

  const fullySigned = signAsSponsor(ownerSigned.data.txCbor, TEST_ACTORS.S0.id, registry);
  if (!fullySigned.ok) throw new Error(fullySigned.error.message);

  const txHash = await chain.submit(fullySigned.data.txCbor);
  const scriptUtxos = await chain.listScriptUtxos();
  const rootUtxo = scriptUtxos.find((u) => u.ref.txHash === txHash);
  if (!rootUtxo) {
    throw new Error('Root mission UTxO not found after submit');
  }

  const rootMission: MissionView = {
    id: built.data.missionId,
    rootId: built.data.missionId,
    parentId: null,
    depth: 0,
    ownerAddress: TEST_ACTORS.O.address,
    ownerReturnAddress: TEST_ACTORS.O.address,
    ownerPkh: TEST_ACTORS.O.keyHash,
    sponsorAddress: TEST_ACTORS.S0.address,
    agentId: TEST_ACTORS.A.id,
    agentPkh: TEST_ACTORS.A.keyHash,
    balance: '100000000',
    status: 'ACTIVE',
    utxoRef: rootUtxo.ref,
    policy: {
      maxPayment: '25000000',
      recipients: [TEST_ACTORS.V.address],
      expiryMs,
      mayDelegate: true,
      maxDepth: 2,
    },
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  return {
    chain,
    registry,
    rootMission,
    rootUtxo,
    nowMs,
    currentSlot: tip.slot,
  };
}

// Canonical invariant numbering comes from `spec/mission.md`; this file used to carry a
// second, divergent numbering (audit finding AL-28). Each case below is now labelled with
// the canonical id, with the local scenario kept in the title.
describe('Security Invariants (spec/mission.md INV-02..05)', () => {
  it('INV-04: rejects Pay when amount > maxPayment cap or recipient is not in whitelist', async () => {
    const { chain, rootMission, rootUtxo, nowMs, currentSlot } = await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    const overCap = buildPayTx({
      request: {
        recipient: TEST_ACTORS.V.address,
        amount: '30000000', // cap is 25000000
      },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) {
      expect(overCap.error.code).toBe(ErrorCodes.MAX_PAYMENT_EXCEEDED);
    }

    const badRecipient = buildPayTx({
      request: {
        recipient: TEST_ACTORS.V2.address, // not in whitelist
        amount: '5000000',
      },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(badRecipient.ok).toBe(false);
    if (!badRecipient.ok) {
      expect(badRecipient.error.code).toBe(ErrorCodes.RECIPIENT_NOT_ALLOWED);
    }

    const sponsorRecipient = buildPayTx({
      request: {
        recipient: TEST_ACTORS.S0.address,
        amount: '5000000',
      },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(sponsorRecipient.ok).toBe(false);
    if (!sponsorRecipient.ok) {
      expect(sponsorRecipient.error.code).toBe(ErrorCodes.RECIPIENT_NOT_ALLOWED);
    }
  });

  // INV-04 for the expiry of Pay/Delegate; the "Close after expiry" leg exercises INV-03
  // (only owner_pkh closes) and INV-05 (full return), since Close deliberately ignores expiry.
  it('INV-04: rejects Pay/Delegate after expiryMs, rejects expired tx on ledger, and allows Close after expiry', async () => {
    const { chain, registry, rootMission, rootUtxo, nowMs, currentSlot } =
      await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    const expiredPay = buildPayTx({
      request: {
        recipient: TEST_ACTORS.V.address,
        amount: '5000000',
      },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs: rootMission.policy.expiryMs + 1000,
      currentSlot: currentSlot + 4000,
    });
    expect(expiredPay.ok).toBe(false);
    if (!expiredPay.ok) {
      expect(expiredPay.error.code).toBe(ErrorCodes.MISSION_EXPIRED);
    }

    // Build a valid Pay tx before expiry, then advance chain time past validityEndSlot
    const validPay = buildPayTx({
      request: {
        recipient: TEST_ACTORS.V.address,
        amount: '5000000',
      },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(validPay.ok).toBe(true);
    if (!validPay.ok) return;

    const agentSigned = signAsAgent(validPay.data.txCbor, TEST_ACTORS.A.id, registry);
    expect(agentSigned.ok).toBe(true);
    if (!agentSigned.ok) return;
    const fullySigned = signAsSponsor(agentSigned.data.txCbor, TEST_ACTORS.S0.id, registry);
    expect(fullySigned.ok).toBe(true);
    if (!fullySigned.ok) return;

    chain.advanceTime(4_000_000); // Past validityEndSlot
    const evalRes = await chain.evaluate(fullySigned.data.txCbor);
    expect(evalRes.ok).toBe(false);
    expect(evalRes.error).toContain('expired');

    // Close MUST still succeed after expiry
    const closeBuilt = buildCloseTx({
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      currentSlot: (await chain.chainTip()).slot,
    });
    expect(closeBuilt.ok).toBe(true);
    if (!closeBuilt.ok) return;

    const ownerSigned = signAsOwnerDemo(closeBuilt.data.txCbor, TEST_ACTORS.O.id, registry);
    expect(ownerSigned.ok).toBe(true);
    if (!ownerSigned.ok) return;
    const closeSigned = signAsSponsor(ownerSigned.data.txCbor, TEST_ACTORS.S0.id, registry);
    expect(closeSigned.ok).toBe(true);
    if (!closeSigned.ok) return;

    const closeTxHash = await chain.submit(closeSigned.data.txCbor);
    expect(await chain.transactionStatus(closeTxHash)).toBe('CONFIRMED');
  });

  it('INV-02: rejects Delegate when mayDelegate=false or depth >= maxDepth', async () => {
    const { chain, rootMission, rootUtxo, nowMs, currentSlot } = await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    const noDelegateMission: MissionView = {
      ...rootMission,
      policy: { ...rootMission.policy, mayDelegate: false },
    };

    const resNoDelegate = buildDelegateTx({
      request: {
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: rootMission.policy.expiryMs - 1000,
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: noDelegateMission,
      parentUtxo: rootUtxo,
      childAgentPkhs: { [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(resNoDelegate.ok).toBe(false);
    if (!resNoDelegate.ok) {
      expect(resNoDelegate.error.code).toBe(ErrorCodes.DELEGATION_NOT_ALLOWED);
    }

    const maxDepthMission: MissionView = {
      ...rootMission,
      depth: 2,
      policy: { ...rootMission.policy, maxDepth: 2 },
    };

    const resMaxDepth = buildDelegateTx({
      request: {
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: rootMission.policy.expiryMs - 1000,
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: maxDepthMission,
      parentUtxo: rootUtxo,
      childAgentPkhs: { [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(resMaxDepth.ok).toBe(false);
    if (!resMaxDepth.ok) {
      expect(resMaxDepth.error.code).toBe(ErrorCodes.MAX_DEPTH_EXCEEDED);
    }
  });

  it('INV-02: rejects Delegate policy widening on maxPayment, recipients whitelist, or expiryMs', async () => {
    const { chain, rootMission, rootUtxo, nowMs, currentSlot } = await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    const widenCap = buildDelegateTx({
      request: {
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '10000000',
            policy: {
              maxPayment: '30000000', // > parent 25000000
              recipients: [TEST_ACTORS.V.address],
              expiryMs: rootMission.policy.expiryMs - 1000,
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: rootMission,
      parentUtxo: rootUtxo,
      childAgentPkhs: { [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(widenCap.ok).toBe(false);
    if (!widenCap.ok) {
      expect(widenCap.error.code).toBe(ErrorCodes.POLICY_VIOLATION);
    }

    const widenWhitelist = buildDelegateTx({
      request: {
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address], // V2 not in parent
              expiryMs: rootMission.policy.expiryMs - 1000,
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: rootMission,
      parentUtxo: rootUtxo,
      childAgentPkhs: { [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(widenWhitelist.ok).toBe(false);
    if (!widenWhitelist.ok) {
      expect(widenWhitelist.error.code).toBe(ErrorCodes.POLICY_VIOLATION);
    }

    const widenExpiry = buildDelegateTx({
      request: {
        children: [
          {
            agentId: TEST_ACTORS.B.id,
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [TEST_ACTORS.V.address],
              expiryMs: rootMission.policy.expiryMs + 10_000, // > parent expiry
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: rootMission,
      parentUtxo: rootUtxo,
      childAgentPkhs: { [TEST_ACTORS.B.id]: TEST_ACTORS.B.keyHash },
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(widenExpiry.ok).toBe(false);
    if (!widenExpiry.ok) {
      expect(widenExpiry.error.code).toBe(ErrorCodes.POLICY_VIOLATION);
    }
  });

  // INV-05 covers the lovelace conservation only. The min-UTxO floor is a backend/ledger rule
  // and tampering / double-spend are enforced by the ledger, not by the validator.
  it('INV-05: enforces lovelace conservation, min-UTxO floor, and rejects tampered tx body or double-spend', async () => {
    const { chain, registry, rootMission, rootUtxo, nowMs, currentSlot } =
      await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    // Remaining balance below MIN_UTXO_LOVELACE (1_500_000)
    const highCapMission: MissionView = {
      ...rootMission,
      policy: { ...rootMission.policy, maxPayment: '100000000' },
    };
    const belowMinUtxo = buildPayTx({
      request: {
        recipient: TEST_ACTORS.V.address,
        amount: '99500000', // leaves 500_000 < 1_500_000
      },
      mission: highCapMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(belowMinUtxo.ok).toBe(false);
    if (!belowMinUtxo.ok) {
      expect(belowMinUtxo.error.code).toBe(ErrorCodes.INSUFFICIENT_FUNDS);
    }

    // Tamper with output lovelace in envelope -> bodyHash mismatch caught by attachOwnerWitness / signer
    const closeBuilt = buildCloseTx({
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      currentSlot,
    });
    expect(closeBuilt.ok).toBe(true);
    if (!closeBuilt.ok) return;

    const envelope = decodeTxEnvelope(closeBuilt.data.txCbor);
    expect(envelope).not.toBeNull();
    if (!envelope) return;

    // Inflate owner return output without updating envelope.bodyHash (conservation mismatch / tamper)
    const tampered = {
      ...envelope,
      body: {
        ...envelope.body,
        outputs: envelope.body.outputs.map((out, idx) =>
          idx === 0
            ? { ...out, lovelace: (BigInt(out.lovelace) + 5_000_000n).toString() }
            : out,
        ),
      },
    };
    const tamperedCbor = encodeTxEnvelope(tampered);
    const ownerSig = signAsOwnerDemo(closeBuilt.data.txCbor, TEST_ACTORS.O.id, registry);
    expect(ownerSig.ok).toBe(true);
    if (!ownerSig.ok) return;

    const attachTampered = attachOwnerWitness(
      tamperedCbor,
      ownerSig.data.witnesses[0],
      closeBuilt.data.bodyHash,
    );
    expect(attachTampered.ok).toBe(false);
    if (!attachTampered.ok) {
      expect(attachTampered.error.code).toBe(ErrorCodes.TX_BODY_MISMATCH);
    }

    // Double-spend prevention on InMemoryChainProvider
    const validPay = buildPayTx({
      request: { recipient: TEST_ACTORS.V.address, amount: '5000000' },
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      nowMs,
      currentSlot,
    });
    expect(validPay.ok).toBe(true);
    if (!validPay.ok) return;

    const payAgent = signAsAgent(validPay.data.txCbor, TEST_ACTORS.A.id, registry);
    expect(payAgent.ok).toBe(true);
    if (!payAgent.ok) return;
    const paySigned = signAsSponsor(payAgent.data.txCbor, TEST_ACTORS.S0.id, registry);
    expect(paySigned.ok).toBe(true);
    if (!paySigned.ok) return;

    await chain.submit(paySigned.data.txCbor);
    await expect(chain.submit(paySigned.data.txCbor)).rejects.toThrow(/already spent/i);
  });

  it('INV-03: rejects owner bodyHash mismatch in attachOwnerWitness and missing required signers on submit', async () => {
    const { chain, registry, rootMission, rootUtxo, currentSlot } =
      await setupRootMissionHarness();
    const sponsorUtxos = await chain.listAddressUtxos(TEST_ACTORS.S0.address);

    const closeBuilt = buildCloseTx({
      mission: rootMission,
      missionUtxo: rootUtxo,
      sponsorPkh: TEST_ACTORS.S0.keyHash,
      sponsorUtxos,
      currentSlot,
    });
    expect(closeBuilt.ok).toBe(true);
    if (!closeBuilt.ok) return;

    const ownerSigned = signAsOwnerDemo(closeBuilt.data.txCbor, TEST_ACTORS.O.id, registry);
    expect(ownerSigned.ok).toBe(true);
    if (!ownerSigned.ok) return;

    const wrongBodyHash = 'f'.repeat(64);
    const mismatchAttach = attachOwnerWitness(
      closeBuilt.data.txCbor,
      ownerSigned.data.witnesses[0],
      wrongBodyHash,
    );
    expect(mismatchAttach.ok).toBe(false);
    if (!mismatchAttach.ok) {
      expect(mismatchAttach.error.code).toBe(ErrorCodes.TX_BODY_MISMATCH);
    }

    // Witness with mismatched bodyHash inside witness object
    const witnessMismatch = attachOwnerWitness(
      closeBuilt.data.txCbor,
      { ...ownerSigned.data.witnesses[0], bodyHash: wrongBodyHash },
      closeBuilt.data.bodyHash,
    );
    expect(witnessMismatch.ok).toBe(false);
    if (!witnessMismatch.ok) {
      expect(witnessMismatch.error.code).toBe(ErrorCodes.TX_BODY_MISMATCH);
    }

    // Missing owner signature on Close -> rejected by InMemoryChainProvider
    const sponsorOnly = signAsSponsor(closeBuilt.data.txCbor, TEST_ACTORS.S0.id, registry);
    expect(sponsorOnly.ok).toBe(true);
    if (!sponsorOnly.ok) return;
    await expect(chain.submit(sponsorOnly.data.txCbor)).rejects.toThrow(
      /Missing required signer witness/i,
    );
  });
});
