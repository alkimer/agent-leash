import { describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  buildCip20Metadata,
  buildCloseTx,
  buildCreateRootTx,
  buildDelegateTx,
  buildPayTx,
  decodeTxEnvelope,
  extractCip20Metadata,
  signAsOwnerDemo,
  signAsSponsor,
} from './index.js';
import type { MissionView } from '../shared/index.js';

const NOW_MS = 1_700_000_000_000;
const EXPIRY_MS = NOW_MS + 3_600_000;

function makeKeyHash(byteHex: string): string {
  return byteHex.repeat(28);
}

describe('C02 CIP-20 optional descriptive metadata & reconciliation', () => {
  it('buildCip20Metadata validates UTF-8 byte lengths (<= 64) and control chars', () => {
    const basic = buildCip20Metadata('550e8400-e29b-41d4-a716-446655440000', 'PAY');
    expect(basic.ok).toBe(true);
    if (basic.ok) {
      expect(basic.data['674'].msg).toEqual([
        'Agent-Leash',
        'operation:550e8400-e29b-41d4-a716-446655440000',
        'type:PAY',
      ]);
    }

    const withDesc = buildCip20Metadata(
      '550e8400-e29b-41d4-a716-446655440000',
      'PAY',
      'Análisis satelital',
    );
    expect(withDesc.ok).toBe(true);
    if (withDesc.ok) {
      expect(withDesc.data['674'].msg).toEqual([
        'Agent-Leash',
        'operation:550e8400-e29b-41d4-a716-446655440000',
        'type:PAY',
        'description:Análisis satelital',
      ]);
    }

    const withExtra = buildCip20Metadata(
      '550e8400-e29b-41d4-a716-446655440000',
      'PAY',
      'Análisis satelital',
      {
        category: 'Data Processing',
        reference: 'TASK-0042',
        provider: 'Satellite API',
        invoiceId: 'INV-2026-001',
      },
    );
    expect(withExtra.ok).toBe(true);
    if (withExtra.ok) {
      expect(withExtra.data['674'].msg).toEqual([
        'Agent-Leash',
        'operation:550e8400-e29b-41d4-a716-446655440000',
        'type:PAY',
        'description:Análisis satelital',
        'category:Data Processing',
        'reference:TASK-0042',
        'provider:Satellite API',
        'invoiceId:INV-2026-001',
      ]);
    }

    // Extra field exceeding 64 bytes with prefix ('reference:' 10 + 55 = 65 > 64) -> rejected
    const tooLongRef = buildCip20Metadata('op-1', 'PAY', 'ok', {
      reference: 'r'.repeat(55),
    });
    expect(tooLongRef.ok).toBe(false);

    // 53 ASCII bytes -> 'description:' (12) + 53 = 65 UTF-8 bytes > 64 -> rejected
    const tooLongAscii = buildCip20Metadata('op-1', 'PAY', 'a'.repeat(53));
    expect(tooLongAscii.ok).toBe(false);
    if (!tooLongAscii.ok) {
      expect(tooLongAscii.error.code).toBe('VALIDATION_ERROR');
    }

    // Multibyte UTF-8: 27 * 2 bytes ('é') = 54 bytes -> 12 + 54 = 66 > 64 -> rejected
    const tooLongUtf8 = buildCip20Metadata('op-1', 'PAY', 'é'.repeat(27));
    expect(tooLongUtf8.ok).toBe(false);

    // Control characters / CR / LF -> rejected
    const withNewline = buildCip20Metadata('op-1', 'PAY', 'Line 1\nLine 2');
    expect(withNewline.ok).toBe(false);
  });

  it('enforces privacy by default and attaches CIP-20 before hashing when publishOnChain=true across builders', async () => {
    const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: NOW_MS });
    const registry = new LocalKeyRegistry();
    const owner = {
      actorId: 'owner-1',
      role: 'owner' as const,
      keyHash: makeKeyHash('aa'),
      address: 'addr_test1qzowner000000000000000000000000000000000000000001',
    };
    const agent = {
      actorId: 'agent-1',
      role: 'agent' as const,
      keyHash: makeKeyHash('bb'),
      address: 'addr_test1qzagent000000000000000000000000000000000000000001',
    };
    const childAgent = {
      actorId: 'child-1',
      role: 'agent' as const,
      keyHash: makeKeyHash('cc'),
      address: 'addr_test1qzchild000000000000000000000000000000000000000001',
    };
    const sponsor = {
      actorId: 'sponsor-1',
      role: 'sponsor' as const,
      keyHash: makeKeyHash('dd'),
      address: 'addr_test1qzsponsor00000000000000000000000000000000000001',
    };
    registry.registerActor(owner);
    registry.registerActor(agent);
    registry.registerActor(childAgent);
    registry.registerActor(sponsor);
    const recipientAddress = 'addr_test1qzrecipient0000000000000000000000000000000000000001';

    const ownerUtxo = chain.seedAddressUtxo(owner.address, '20000000');
    const sponsorUtxo1 = chain.seedAddressUtxo(sponsor.address, '5000000');
    const sponsorUtxo2 = chain.seedAddressUtxo(sponsor.address, '5000000');

    const baseRootParams = {
      request: {
        operationId: 'op-root-1',
        ownerAddress: owner.address,
        agentId: 'agent-1',
        amount: '10000000',
        policy: {
          maxPayment: '5000000',
          recipients: [recipientAddress],
          expiryMs: EXPIRY_MS,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
      ownerPkh: owner.keyHash,
      agentPkh: agent.keyHash,
      sponsorAddress: sponsor.address,
      sponsorPkh: sponsor.keyHash,
      ownerUtxos: [ownerUtxo],
      sponsorUtxos: [sponsorUtxo1],
      nowMs: NOW_MS,
      currentSlot: 100_000,
    };

    // Privacy by default: even if publicDescription is passed, publishOnChain=false omits metadata
    const privateRoot = buildCreateRootTx({
      ...baseRootParams,
      publicDescription: 'Should stay private',
    });
    expect(privateRoot.ok).toBe(true);
    if (!privateRoot.ok) return;
    expect(privateRoot.data.metadata).toBeUndefined();
    expect(decodeTxEnvelope(privateRoot.data.txCbor)?.body.metadata).toBeUndefined();

    // publishOnChain=true without publicDescription -> rejected
    const missingDescRoot = buildCreateRootTx({
      ...baseRootParams,
      publishOnChain: true,
    });
    expect(missingDescRoot.ok).toBe(false);

    // publishOnChain=true with existingMetadata['674'] -> conflict rejected
    const conflictRoot = buildCreateRootTx({
      ...baseRootParams,
      publishOnChain: true,
      publicDescription: 'Marketing campaign',
      existingMetadata: { '674': { msg: ['other'] } },
    });
    expect(conflictRoot.ok).toBe(false);

    // publishOnChain=true with valid publicDescription -> attached before bodyHash/txHash
    const publicRoot = buildCreateRootTx({
      ...baseRootParams,
      publishOnChain: true,
      publicDescription: 'Marketing campaign',
    });
    expect(publicRoot.ok).toBe(true);
    if (!publicRoot.ok) return;
    expect(publicRoot.data.metadata).toEqual({
      '674': {
        msg: [
          'Agent-Leash',
          'operation:op-root-1',
          'type:CREATE_ROOT',
          'description:Marketing campaign',
        ],
      },
    });
    expect(publicRoot.data.txHash).not.toBe(privateRoot.data.txHash);

    // Sign, submit, and reconcile via getConfirmedTx + extractCip20Metadata
    const signedRoot1 = signAsOwnerDemo(publicRoot.data.txCbor, owner.actorId, registry);
    expect(signedRoot1.ok).toBe(true);
    if (!signedRoot1.ok) return;
    const signedRoot2 = signAsSponsor(signedRoot1.data.txCbor, sponsor.actorId, registry);
    expect(signedRoot2.ok).toBe(true);
    if (!signedRoot2.ok) return;

    const rootTxHash = await chain.submit(signedRoot2.data.txCbor);
    const confirmedRoot = await chain.getConfirmedTx(rootTxHash);
    expect(confirmedRoot).not.toBeNull();
    expect(extractCip20Metadata(confirmedRoot)).toEqual(publicRoot.data.metadata);

    const missionUtxo = confirmedRoot!.outputs[0];
    const missionView: MissionView = {
      id: publicRoot.data.missionId,
      rootId: publicRoot.data.missionId,
      parentId: null,
      ownerPkh: owner.keyHash,
      ownerReturnAddress: owner.address,
      sponsorAddress: sponsor.address,
      agentPkh: agent.keyHash,
      depth: 0,
      policy: baseRootParams.request.policy,
      asset: 'lovelace',
      reserved: '10000000',
      minContinuation: '1500000',
      spendable: '8500000',
      utxo: missionUtxo.ref,
      status: 'ACTIVE',
      observedAt: new Date(NOW_MS).toISOString(),
    };

    // Pay with publishOnChain=true
    const publicPay = buildPayTx({
      request: {
        operationId: 'op-pay-1',
        recipient: recipientAddress,
        amount: '2000000',
      },
      mission: missionView,
      missionUtxo,
      sponsorPkh: sponsor.keyHash,
      sponsorUtxos: [sponsorUtxo2],
      nowMs: NOW_MS,
      currentSlot: 100_000,
      publishOnChain: true,
      publicDescription: 'Análisis satelital',
    });
    expect(publicPay.ok).toBe(true);
    if (!publicPay.ok) return;
    expect(publicPay.data.metadata?.['674'].msg[3]).toBe('description:Análisis satelital');

    // Delegate with privacy by default (no publishOnChain)
    const privateDelegate = buildDelegateTx({
      request: {
        operationId: 'op-del-1',
        children: [
          {
            agentId: 'child-1',
            amount: '3000000',
            policy: {
              maxPayment: '2000000',
              recipients: [recipientAddress],
              expiryMs: EXPIRY_MS,
              mayDelegate: false,
            },
          },
        ],
      },
      parentMission: missionView,
      parentUtxo: missionUtxo,
      childAgentPkhs: { 'child-1': childAgent.keyHash },
      sponsorPkh: sponsor.keyHash,
      sponsorUtxos: [sponsorUtxo2],
      nowMs: NOW_MS,
      currentSlot: 100_000,
    });
    expect(privateDelegate.ok).toBe(true);
    if (!privateDelegate.ok) return;
    expect(privateDelegate.data.metadata).toBeUndefined();

    // Close with publishOnChain=true
    const publicClose = buildCloseTx({
      mission: missionView,
      missionUtxo,
      mode: 'sponsored',
      sponsorPkh: sponsor.keyHash,
      sponsorUtxos: [sponsorUtxo2],
      currentSlot: 100_000,
      operationId: 'op-close-1',
      publishOnChain: true,
      publicDescription: 'Mission completed',
    });
    expect(publicClose.ok).toBe(true);
    if (!publicClose.ok) return;
    expect(publicClose.data.metadata).toEqual({
      '674': {
        msg: [
          'Agent-Leash',
          'operation:op-close-1',
          'type:CLOSE',
          'description:Mission completed',
        ],
      },
    });
  });
});
