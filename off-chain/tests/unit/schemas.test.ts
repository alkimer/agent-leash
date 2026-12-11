import { describe, expect, it } from 'vitest';
import {
  AddressSchema,
  DelegateRequestSchema,
  KeyHashSchema,
  LovelaceSchema,
  MissionIdSchema,
  NetworkSchema,
  OperationIdSchema,
  OutRefSchema,
  PayRequestSchema,
  PolicySchema,
  PositiveLovelaceSchema,
  PurchaseRequestSchema,
  RootRequestSchema,
} from '../../src/shared/index.js';

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';
const VALID_ADDR_1 = 'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp';
const VALID_ADDR_2 = 'addr_test1vr8mr9w3e2h4j5k6l7m8n9p0q2r3s4t5u6v7w8x9y0z2a3c4d5e6f7g';

describe('Shared Zod Schemas (C00)', () => {
  it('validates canonical unsigned decimal Lovelace strings', () => {
    expect(LovelaceSchema.safeParse('0').success).toBe(true);
    expect(LovelaceSchema.safeParse('5000000').success).toBe(true);
    expect(PositiveLovelaceSchema.safeParse('1').success).toBe(true);

    expect(PositiveLovelaceSchema.safeParse('0').success).toBe(false);
    expect(LovelaceSchema.safeParse('-100').success).toBe(false);
    expect(LovelaceSchema.safeParse('1.5').success).toBe(false);
    expect(LovelaceSchema.safeParse('1e6').success).toBe(false);
    expect(LovelaceSchema.safeParse(' 5000').success).toBe(false);
  });

  it('validates MissionId, KeyHash, OutRef and UUID v4 operationId', () => {
    expect(MissionIdSchema.safeParse('a'.repeat(64)).success).toBe(true);
    expect(MissionIdSchema.safeParse('A'.repeat(64)).success).toBe(false);
    expect(MissionIdSchema.safeParse('a'.repeat(63)).success).toBe(false);

    expect(KeyHashSchema.safeParse('b'.repeat(56)).success).toBe(true);
    expect(KeyHashSchema.safeParse('b'.repeat(54)).success).toBe(false);

    expect(OutRefSchema.safeParse({ txHash: 'c'.repeat(64), outputIndex: 0 }).success).toBe(true);
    expect(OutRefSchema.safeParse({ txHash: 'c'.repeat(64), outputIndex: -1 }).success).toBe(false);

    expect(OperationIdSchema.safeParse(VALID_UUID).success).toBe(true);
    expect(OperationIdSchema.safeParse('not-a-uuid').success).toBe(false);
  });

  it('restricts Network to devnet and preprod (blocks mainnet)', () => {
    expect(NetworkSchema.safeParse('devnet').success).toBe(true);
    expect(NetworkSchema.safeParse('preprod').success).toBe(true);
    expect(NetworkSchema.safeParse('mainnet').success).toBe(false);
    expect(NetworkSchema.safeParse('preview').success).toBe(false);
  });

  it('validates Policy bounds (maxDepth 0-4, recipients <= 16)', () => {
    const validPolicy = {
      maxPayment: '10000000',
      recipients: [VALID_ADDR_1],
      expiryMs: 4070908800000,
      mayDelegate: true,
      maxDepth: 3,
    };
    expect(PolicySchema.safeParse(validPolicy).success).toBe(true);
    expect(PolicySchema.safeParse({ ...validPolicy, maxDepth: 5 }).success).toBe(false);
    expect(PolicySchema.safeParse({ ...validPolicy, maxPayment: '0' }).success).toBe(false);

    const tooManyRecipients = Array.from({ length: 17 }, (_, i) => `addr_test1recipient${i}`);
    expect(PolicySchema.safeParse({ ...validPolicy, recipients: tooManyRecipients }).success).toBe(false);
  });

  it('validates RootRequest, DelegateRequest (1-4 children), PayRequest and PurchaseRequest', () => {
    const rootRes = RootRequestSchema.safeParse({
      operationId: VALID_UUID,
      ownerAddress: VALID_ADDR_1,
      agentId: 'agent-a',
      amount: '100000000',
      policy: {
        maxPayment: '10000000',
        recipients: [VALID_ADDR_2],
        expiryMs: 4070908800000,
        mayDelegate: true,
        maxDepth: 3,
      },
    });
    expect(rootRes.success).toBe(true);

    const rootNoAgent = RootRequestSchema.safeParse({
      operationId: VALID_UUID,
      ownerAddress: VALID_ADDR_1,
      name: 'Compras Q4',
      amount: '100000000',
      policy: {
        maxPayment: '10000000',
        recipients: [VALID_ADDR_2],
        expiryMs: 4070908800000,
        mayDelegate: true,
        maxDepth: 3,
      },
    });
    expect(rootNoAgent.success).toBe(true);

    const childTemplate = {
      agentId: 'agent-b',
      amount: '20000000',
      policy: {
        maxPayment: '5000000',
        recipients: [VALID_ADDR_2],
        expiryMs: 4070908800000,
        mayDelegate: true,
      },
    };
    const childNamed = {
      name: 'Sub-misión Compras',
      amount: '20000000',
      policy: {
        maxPayment: '5000000',
        recipients: [VALID_ADDR_2],
        expiryMs: 4070908800000,
        mayDelegate: true,
      },
    };
    expect(DelegateRequestSchema.safeParse({ operationId: VALID_UUID, children: [childNamed] }).success).toBe(true);
    expect(DelegateRequestSchema.safeParse({ operationId: VALID_UUID, children: [childTemplate] }).success).toBe(true);
    expect(DelegateRequestSchema.safeParse({ operationId: VALID_UUID, children: [] }).success).toBe(false);
    expect(
      DelegateRequestSchema.safeParse({
        operationId: VALID_UUID,
        children: [childTemplate, childTemplate, childTemplate, childTemplate, childTemplate],
      }).success,
    ).toBe(false);

    expect(
      PayRequestSchema.safeParse({
        operationId: VALID_UUID,
        recipient: VALID_ADDR_2,
        amount: '5000000',
      }).success,
    ).toBe(true);

    expect(
      PurchaseRequestSchema.safeParse({
        operationId: VALID_UUID,
        serviceId: 'hello',
        maxAmount: '5000000',
        input: { name: 'Ada' },
      }).success,
    ).toBe(true);
  });

  it('rejects empty Address', () => {
    expect(AddressSchema.safeParse('').success).toBe(false);
  });
});
