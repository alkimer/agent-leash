/**
 * Strict Zod schemas for Agent-Leash MVP shared contracts (C00).
 * Enforces Section 4.1 & 4.2 conventions.
 */

import { z } from 'zod';

/** Maximum lovelace supply in Cardano (45B ADA = 45 * 10^15 lovelace). */
const MAX_LOVELACE = 45_000_000_000_000_000n;

const CANONICAL_UNSIGNED_DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const POSITIVE_UNSIGNED_DECIMAL_RE = /^[1-9][0-9]*$/;
const HEX_32_BYTES_RE = /^[0-9a-f]{64}$/;
const HEX_28_BYTES_RE = /^[0-9a-f]{56}$/;
const BECH32_ADDRESS_RE = /^addr(_test)?1[02-9ac-hj-np-z]{20,}$/;
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Canonical unsigned decimal string >= 0 (no whitespace, decimal point, sign, or exponent). */
export const LovelaceSchema = z
  .string()
  .regex(
    CANONICAL_UNSIGNED_DECIMAL_RE,
    'Lovelace must be a canonical unsigned decimal string',
  )
  .refine(
    (val) => CANONICAL_UNSIGNED_DECIMAL_RE.test(val) && BigInt(val) <= MAX_LOVELACE,
    {
      message: 'Lovelace exceeds maximum ledger supply',
    },
  );

/** Canonical unsigned decimal string > 0 for payments, delegations, and root budgets. */
export const PositiveLovelaceSchema = z
  .string()
  .regex(
    POSITIVE_UNSIGNED_DECIMAL_RE,
    'Lovelace amount must be a positive canonical unsigned decimal string',
  )
  .refine(
    (val) => POSITIVE_UNSIGNED_DECIMAL_RE.test(val) && BigInt(val) <= MAX_LOVELACE,
    {
      message: 'Lovelace exceeds maximum ledger supply',
    },
  );

/** 32-byte lowercase hex string (64 chars). */
export const MissionIdSchema = z
  .string()
  .regex(HEX_32_BYTES_RE, 'MissionId must be 64 lowercase hex characters');

/** 32-byte lowercase hex string (64 chars). */
export const TxHashSchema = z
  .string()
  .regex(HEX_32_BYTES_RE, 'TxHash must be 64 lowercase hex characters');

/** 28-byte lowercase hex string (56 chars). */
export const KeyHashSchema = z
  .string()
  .regex(HEX_28_BYTES_RE, 'KeyHash must be 56 lowercase hex characters');

/** Normalized Cardano bech32 address. */
export const AddressSchema = z
  .string()
  .regex(BECH32_ADDRESS_RE, 'Address must be a valid Cardano bech32 address');

/** Supported MVP networks (mainnet is blocked). */
export const NetworkSchema = z.enum(['devnet', 'preprod']);

/** UUID v4 (RFC 9562) for operation idempotency. */
export const OperationIdSchema = z
  .string()
  .regex(UUID_V4_RE, 'operationId must be a valid UUID v4');

/** On-chain UTxO reference. */
export const OutRefSchema = z
  .object({
    txHash: TxHashSchema,
    outputIndex: z.number().int().nonnegative(),
  })
  .strict();

function hasUniqueRecipients(recipients: string[]): boolean {
  return new Set(recipients).size === recipients.length;
}

const PolicyFields = {
  maxPayment: PositiveLovelaceSchema,
  recipients: z
    .array(AddressSchema)
    .min(1, 'At least one recipient is required')
    .max(16, 'At most 16 recipients are allowed')
    .refine(hasUniqueRecipients, {
      message: 'Recipients must be unique',
    }),
  expiryMs: z.number().int().positive().safe(),
  mayDelegate: z.boolean(),
  maxDepth: z.number().int().min(0).max(4),
};

/** Mission policy schema. */
export const PolicySchema = z.object(PolicyFields).strict();

/** Child mission policy schema (omits maxDepth, which is fixed on the branch). */
export const ChildPolicySchema = z
  .object({
    maxPayment: PolicyFields.maxPayment,
    recipients: PolicyFields.recipients,
    expiryMs: PolicyFields.expiryMs,
    mayDelegate: PolicyFields.mayDelegate,
  })
  .strict();

/** Returns UTF-8 byte length of a string (matches Cardano CIP-20 byte limits). */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Rejects CR, LF, and all ASCII control characters (0x00-0x1F, 0x7F). */
export function hasNoControlChars(value: string): boolean {
  return !/[\x00-\x1F\x7F]/.test(value);
}

function utf8BoundedString(fieldName: string, maxBytes: number) {
  return z
    .string()
    .trim()
    .refine((val) => utf8Bytes(val) >= 1, {
      message: `${fieldName} must not be empty`,
    })
    .refine((val) => utf8Bytes(val) <= maxBytes, {
      message: `${fieldName} must be at most ${maxBytes} UTF-8 bytes`,
    })
    .refine(hasNoControlChars, {
      message: `${fieldName} must not contain control characters`,
    });
}

/** Descriptive operation metadata schema (private by default; publicDescription required for CIP-20). */
export const OperationDetailsSchema = z
  .object({
    description: utf8BoundedString('description', 240),
    category: utf8BoundedString('category', 48).optional(),
    reference: utf8BoundedString('reference', 64).optional(),
    provider: utf8BoundedString('provider', 80).optional(),
    invoiceId: utf8BoundedString('invoiceId', 64).optional(),
    publishOnChain: z.boolean().optional().default(false),
    publicDescription: utf8BoundedString('publicDescription', 52).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.publishOnChain === true) {
      if (!val.publicDescription) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['publicDescription'],
          message: 'publicDescription is required when publishOnChain is true',
        });
      }
      const onChainBounds: Array<[keyof typeof val, number]> = [
        ['reference', 54],
        ['provider', 55],
        ['invoiceId', 54],
      ];
      for (const [field, maxBytes] of onChainBounds) {
        const raw = val[field];
        if (typeof raw === 'string' && Buffer.byteLength(raw, 'utf8') > maxBytes) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} must be ${maxBytes} UTF-8 bytes or fewer when publishOnChain is true`,
          });
        }
      }
    }
  });

/** Root mission creation request schema. */
export const RootRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    ownerAddress: AddressSchema,
    name: utf8BoundedString('name', 80).optional(),
    agentId: z.string().trim().min(1).max(64).optional(),
    amount: PositiveLovelaceSchema,
    policy: PolicySchema,
    details: OperationDetailsSchema.optional(),
  })
  .strict();

/** Single child delegation specification schema. */
export const ChildRequestSchema = z
  .object({
    name: utf8BoundedString('name', 80).optional(),
    agentId: z.string().trim().min(1).max(64).optional(),
    amount: PositiveLovelaceSchema,
    policy: ChildPolicySchema,
  })
  .strict();

/**
 * AL-35 — operational ceiling on the execution budget of one Delegate transaction.
 *
 * The validator's own invariants (1..4 children, <= 16 recipients each, depth <= 4) are
 * enforced on-chain and are NOT changed here. What the schemas allowed, though, was any
 * *combination* of them, and the widest ones do not fit in a Cardano transaction.
 *
 * Measurement (Contract front, 12/12/2026) against the live preprod protocol parameters of
 * epoch 331 (`max_tx_ex_mem` 17,500,000 / `max_tx_ex_steps` 10,000,000,000), expressed as a
 * percentage of the per-transaction budget. Cost tracks the TOTAL number of recipients across
 * all children (Σ recipients):
 *
 *   | Delegate shape      | Σ recipients | memory | CPU   |
 *   |---------------------|-------------:|-------:|------:|
 *   | 4 children x 1      |            4 |  30.3% | 19.9% |
 *   | 1 child   x 16      |           16 |  37.6% | 29.6% |
 *   | 4 children x 8      |           32 |  57.9% | 43.2% |
 *   | 2 children x 16     |           32 |  60.0% | 50.2% |
 *   | 4 children x 16     |           64 | 105.3% | 91.6% |  <- cannot be executed
 *
 * The 4x16 shape was accepted by the API, built, signed and only then rejected by the ledger:
 * an opaque, late failure that costs the caller a round trip and a sponsor fee. It is now
 * refused up front, before the transaction is assembled.
 *
 * The ceiling is Σ recipients <= 32, which keeps the worst accepted shape near 60% of the
 * memory budget. That headroom is deliberate: the measurement comes from the Aiken harness,
 * which does NOT model `ScriptContext` deserialization, so real on-chain cost can be higher
 * than measured. Do not raise this number without a measurement on a real ledger.
 */
export const MAX_DELEGATE_TOTAL_RECIPIENTS = 32;

/** Total recipients across every child of a delegation (the cost driver measured above). */
export function totalDelegateRecipients(
  children: ReadonlyArray<{ policy: { recipients: ReadonlyArray<unknown> } }>,
): number {
  return children.reduce((acc, child) => acc + child.policy.recipients.length, 0);
}

/** Atomic delegation request schema (1 to 4 children). */
export const DelegateRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    children: z.array(ChildRequestSchema).min(1).max(4),
    details: OperationDetailsSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const total = totalDelegateRecipients(val.children);
    if (total > MAX_DELEGATE_TOTAL_RECIPIENTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['children'],
        message:
          `this delegation adds up to ${total} recipients across ${val.children.length} ` +
          `child mission(s), and at most ${MAX_DELEGATE_TOTAL_RECIPIENTS} fit in one ` +
          'transaction execution budget (AL-35). Split it into several delegations, or ' +
          'narrow the recipient lists of the children.',
      });
    }
  });

/** Direct agent payment request schema. */
export const PayRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    recipient: AddressSchema,
    amount: PositiveLovelaceSchema,
    details: OperationDetailsSchema.optional(),
  })
  .strict();

/** Paid Hello x402 service purchase request schema. */
export const PurchaseRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    serviceId: z.literal('hello'),
    maxAmount: PositiveLovelaceSchema,
    input: z
      .object({
        name: z.string().trim().min(1).max(128),
      })
      .strict(),
  })
  .strict();

/** Close transaction funding mode schema. */
export const CloseModeSchema = z.enum(['sponsored', 'sovereign']);

/** Mission close request schema (defaults to sponsored mode when mode is omitted). */
export const CloseRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    mode: CloseModeSchema.optional(),
    async: z.boolean().optional(),
    details: OperationDetailsSchema.optional(),
  })
  .strict();

/** Administrative test-network top-up request schema (at least one destination > 0). */
export const TopUpRequestSchema = z
  .object({
    topupId: z.string().trim().min(1).max(128),
    orgId: z.string().trim().min(1).max(128),
    totalLovelace: LovelaceSchema.optional(),
    treasuryLovelace: LovelaceSchema.optional(),
    sponsorLovelace: LovelaceSchema.optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.totalLovelace !== undefined
        ? val.treasuryLovelace === undefined &&
          val.sponsorLovelace === undefined &&
          BigInt(val.totalLovelace) > 0n
        : val.treasuryLovelace !== undefined &&
          val.sponsorLovelace !== undefined &&
          BigInt(val.treasuryLovelace) + BigInt(val.sponsorLovelace) > 0n,
    {
      message:
        'Give a positive totalLovelace (split by topup_sponsor_share_bps), or both treasuryLovelace and sponsorLovelace',
    },
  );

/** Client Treasury wallet link request schema. */
export const LinkClientTreasurySchema = z
  .object({
    network: NetworkSchema,
    ownerPkh: KeyHashSchema,
    returnAddress: AddressSchema,
    signature: z.string().min(1).optional(),
    key: z.string().min(1).optional(),
  })
  .strict();

/** Idempotent sponsor account ensure request schema. */
export const EnsureSponsorSchema = z
  .object({
    network: NetworkSchema.optional(),
  })
  .strict();

