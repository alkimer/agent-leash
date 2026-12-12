/**
 * Shared TypeScript domain contracts for Agent-Leash MVP (C00).
 * Matches Section 4.2 of Agent-Leash_MVP_Diseno.md.
 */

/** Canonical unsigned decimal string representing lovelace (operate with BigInt, never Number). */
export type Lovelace = string;

/** 32-byte lowercase hex string (64 chars) identifying a mission under a known policyId. */
export type MissionId = string;

/** Normalized bech32 Cardano address. */
export type Address = string;

/** 28-byte lowercase hex string (56 chars) representing a payment VerificationKeyHash. */
export type KeyHash = string;

/** Supported Cardano networks in MVP (mainnet is blocked). */
export type Network = 'devnet' | 'preprod';

/** Reference to a UTxO on-chain. */
export type OutRef = {
  txHash: string;
  outputIndex: number;
};

/** Mission spending and delegation policy. */
export type Policy = {
  maxPayment: Lovelace;
  recipients: Address[];
  expiryMs: number;
  mayDelegate: boolean;
  maxDepth: number;
};

/** Child mission policy (inherits maxDepth from root/parent branch). */
export type ChildPolicy = Omit<Policy, 'maxDepth'>;

/**
 * On-chain CIP-20 metadata publication verification state (AL-16, AL-17).
 *
 * - `NOT_REQUESTED`: publication was not asked for. Private by default.
 * - `PENDING`: publication was requested, the transaction is not confirmed yet (or the
 *   indexer has not answered). Missing data, never a discrepancy.
 * - `VERIFIED`: the confirmed transaction carries exactly the expected `674.msg`. Only
 *   observed evidence produces this value.
 * - `NOT_CONFIRMED`: the transaction is confirmed but its metadata could not be read
 *   (the provider returned nothing). Not available is not the same as a mismatch.
 * - `MISMATCH`: metadata was read and it differs from the expected payload. A real
 *   discrepancy, observed.
 */
export type PublicationState =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'VERIFIED'
  | 'NOT_CONFIRMED'
  | 'MISMATCH';

/**
 * Business outcome of an operation, independent of the HTTP status (AL-30).
 *
 * `CONFIRMED` is the only success. Everything pending keeps `operationId`, amount,
 * destination and hash so it can be reconciled instead of re-ordered.
 */
export type OperationOutcome = 'SUCCESS' | 'PENDING' | 'FAILURE';

/** Descriptive metadata attached to financial operations (private by default unless publishOnChain is true). */
export type OperationDetails = {
  description: string;
  category?: string;
  reference?: string;
  provider?: string;
  invoiceId?: string;
  publishOnChain?: boolean;
  publicDescription?: string;
};

/** Request payload to create a root mission envelope. */
export type RootRequest = {
  operationId: string;
  ownerAddress: Address;
  /** Human-readable mission name (ADR-002). */
  name?: string;
  /** Legacy optional agent identifier; omitted in ADR-002 (server derives a per-mission key). */
  agentId?: string;
  amount: Lovelace;
  policy: Policy;
  details?: OperationDetails;
};

/** Single child specification within a delegation request. */
export type ChildRequest = {
  /** Human-readable sub-mission name (ADR-002). */
  name?: string;
  /** Legacy optional agent identifier; omitted in ADR-002 (server derives a per-mission key). */
  agentId?: string;
  amount: Lovelace;
  policy: ChildPolicy;
};

/** Request payload to atomically delegate budget to 1-4 child missions. */
export type DelegateRequest = {
  operationId: string;
  children: ChildRequest[];
  details?: OperationDetails;
};

/** Request payload for an agent to execute a direct payment from a mission. */
export type PayRequest = {
  operationId: string;
  recipient: Address;
  amount: Lovelace;
  details?: OperationDetails;
};

/** Request payload for an agent to purchase the Hello x402 service. */
export type PurchaseRequest = {
  operationId: string;
  serviceId: 'hello';
  maxAmount: Lovelace;
  input: {
    name: string;
  };
};

export type MissionStatus = 'ACTIVE' | 'EXPIRED' | 'CLOSED' | 'UNKNOWN';

/** Read-model projection of a mission UTxO and its current policy/balance state. */
export type MissionView = {
  id: MissionId;
  rootId: MissionId;
  parentId: MissionId | null;
  /** Free-text human-readable mission name (stored off-chain). */
  name?: string;
  ownerPkh: KeyHash;
  ownerReturnAddress: Address;
  sponsorAddress: Address;
  agentPkh: KeyHash;
  agentId?: string;
  depth: number;
  policy: Policy;
  asset: 'lovelace';
  reserved: Lovelace;
  minContinuation: Lovelace;
  spendable: Lovelace;
  utxo: OutRef | null;
  status: MissionStatus;
  observedAt: string;
  asOfBlock?: string;
};

export type PaymentState =
  | 'CREATED'
  | 'BUILT'
  | 'SIGNED'
  | 'SUBMITTED'
  | 'CONFIRMED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'FAILED'
  | 'UNKNOWN';

export type ServiceState =
  | 'NOT_REQUESTED'
  | 'REQUIREMENTS_RECEIVED'
  | 'PENDING'
  | 'COMPLETED'
  | 'FAILED';

export type OperationKind = 'CREATE_ROOT' | 'PAY' | 'DELEGATE' | 'CLOSE' | 'PURCHASE';

/**
 * Why an operation cannot be declared finished, recorded before/around submission (AL-06).
 *
 * `autoRetryBlocked` is always true: an ambiguous submission must never be re-sent
 * automatically. Only an authorized operator may resolve it, through the reconciliation
 * route, and only against evidence read from the chain.
 */
export type OperationReconciliation = {
  required: true;
  autoRetryBlocked: true;
  /** Why the outcome could not be proven (network error on submit, indexer silence, ...). */
  reason: string;
  /** Last chain observation, never an inference: absence of data is not rejection. */
  observed?: 'NOT_OBSERVED' | 'PENDING' | 'CONFIRMED';
  lastCheckedAt?: string;
};

/**
 * Normalized submission intent, persisted BEFORE the transaction is transmitted (AL-06).
 *
 * It keeps what the caller asked for and the deterministic hash of the signed transaction,
 * so an interrupted submission can be reconciled later without rebuilding or re-paying.
 * It never holds signing material: only the hash of the signed body.
 */
export type OperationIntent = {
  /** Display labels survive a delayed ledger receipt and restart. */
  missionNames?: Record<string, string>;
  kind: OperationKind;
  missionId?: MissionId;
  /** Payment destination as requested; for Close it is the protocol beneficiary of the datum. */
  recipient?: Address;
  amount?: Lovelace;
  /** Deterministic transaction hash computed before submit (`txHash` mirrors it once sent). */
  txHash?: string;
  recordedAt: string;
};

/** Status of an individual mission node within a cascading close (AL-10 / ADR-003 §2.2). */
export type CascadeNodeStatus = 'PENDING' | 'CONFIRMED' | 'UNKNOWN' | 'FAILED' | 'ALREADY_CLOSED';

/** Fine-grained persistent phase of a node within an async close cascade. */
export type CascadeNodePhase =
  | 'PENDING'
  | 'PREPARING'
  | 'WAITING_INPUTS'
  | 'SIGNED'
  | 'SUBMITTING'
  | 'VERIFYING'
  | 'NEEDS_REVIEW'
  | 'CONFIRMED'
  | 'FAILED';

/** Aggregate lifecycle phase of a persistent close cascade. */
export type CascadeAggregatePhase =
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING'
  | 'NEEDS_REVIEW'
  | 'CONFIRMED'
  | 'FAILED';

/** Per-node outcome recorded inside a close operation's cascade progress. */
export type CascadeNodeProgress = {
  missionId: MissionId;
  depth: number;
  parentId: MissionId | null;
  operationId: string;
  status: CascadeNodeStatus;
  phase?: CascadeNodePhase;
  txHash?: string;
  returnedLovelace?: Lovelace;
  feeLovelace?: Lovelace;
  reason?: string;
  attemptCount?: number;
  nextCheckAt?: string;
};

/** Aggregated branch progress for a cascading close from leaves up to the target mission. */
export type CascadeProgress = {
  cascadeId?: string;
  targetMissionId: MissionId;
  phase?: CascadeAggregatePhase;
  totalNodes: number;
  completedNodes: number;
  pendingNodes: number;
  blockingMissionId?: MissionId;
  blockingTxHash?: string;
  lastReason?: string;
  nextCheckAt?: string;
  nodes: CascadeNodeProgress[];
};

/** Human-readable outcome plus the machine-readable intent/reconciliation of an operation. */
export type OperationResult = {
  message: string;
  intent?: OperationIntent;
  reconciliation?: OperationReconciliation;
  cascade?: CascadeProgress;
};

/** Tracked state-changing operation with idempotency and payment/service lifecycle. */
export type Operation = {
  operationId: string;
  orgId?: string;
  /** Optional caller-supplied agent label (`x-agent-label` header) for auditability. */
  agentLabel?: string;
  kind: OperationKind;
  missionId?: MissionId;
  childIds?: MissionId[];
  paymentState: PaymentState;
  serviceState: ServiceState;
  txHash?: string;
  fee?: Lovelace;
  confirmedFeeLovelace?: Lovelace;
  amount?: Lovelace;
  rail?: 'direct' | 'x402';
  details?: OperationDetails;
  publicationRequested?: boolean;
  publicationState?: PublicationState;
  metadataVerifiedAt?: string;
  publishedMetadata?: Cip20Metadata;
  result?: OperationResult;
  error?: ApiError;
  createdAt: string;
  updatedAt: string;
};

/** Standard structured error returned across API, MCP, and internal ports. */
export type ApiError = {
  code: string;
  message: string;
  retryable: boolean;
};

/** Discriminated result type for fallible operations. */
export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

/** Public network manifest schema (zero secrets). */
export type NetworkManifest = {
  protocolVersion: number;
  network: Network;
  networkIdentity: {
    networkId: number;
    protocolMagic: number;
  };
  scriptHash: string;
  policyId: string;
  scriptAddress: Address | '';
  blueprintHash: string;
  operationalCaps: {
    maxRootAmountLovelace: Lovelace;
    maxFeeLovelace: Lovelace;
    maxCollateralLovelace: Lovelace;
    maxChildrenPerDelegate: number;
    maxDepth: number;
    maxRecipients: number;
  };
};

export type OrganizationStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

/** Organization (tenant) record. */
export type Organization = {
  orgId: string;
  status: OrganizationStatus;
  subscriptionRef?: string;
  ownerPkh?: KeyHash;
  createdAt: string;
  updatedAt: string;
};

/** Linked Treasury wallet record for a client organization (datum field remains `ownerPkh`). */
export type ClientTreasuryRecord = {
  orgId: string;
  network: Network;
  ownerPkh: KeyHash;
  returnAddress: Address;
  linkedAt: string;
  verifiedAt?: string;
};

export type SponsorWalletStatus = 'ACTIVE' | 'RETIRED';

/** Per-organization HD-derived sponsor wallet record (zero private keys). */
export type SponsorWalletRecord = {
  orgId: string;
  network: Network;
  rootRef: string;
  accountIndex: number;
  address: Address;
  paymentPkh: KeyHash;
  status: SponsorWalletStatus;
  createdAt: string;
  updatedAt: string;
};

export type BalanceFreshness = 'LIVE' | 'STALE' | 'UNKNOWN';

/** Observed on-chain balance summary for a wallet address. */
export type WalletBalanceView = {
  address: Address;
  confirmedLovelace: Lovelace;
  freeLovelace: Lovelace;
  reservedLovelace: Lovelace;
  utxoCount: number;
  freshness: BalanceFreshness;
};

/** Combined client view of Treasury (external) and Sponsor (managed HD) wallets. */
export type ClientWalletsView = {
  orgId: string;
  network: Network;
  treasury: WalletBalanceView & {
    ownerPkh: KeyHash;
  };
  sponsor:
    | (WalletBalanceView & {
        accountIndex: number;
        paymentPkh: KeyHash;
        totalFeesPaid: Lovelace;
      })
    | null;
  observedAt: string;
};

/** Recorded test-network top-up order (commercial simulation, not a SQL balance). */
export type TopUpRecord = {
  topupId: string;
  orgId: string;
  network: Network;
  treasuryLovelace: Lovelace;
  sponsorLovelace: Lovelace;
  simulatedUsdCents: number;
  simulatedMarkupCents: number;
  txHash?: string;
  status: PaymentState;
  createdAt: string;
  updatedAt: string;
};

/** Request payload for an administrative test-network top-up (idempotent by topupId). */
export type TopUpRequest = {
  topupId: string;
  orgId: string;
  /** Total to load; split Treasury/Sponsor by runtime config `topup_sponsor_share_bps` (default 90/10). */
  totalLovelace?: Lovelace;
  /** Explicit split (both required when `totalLovelace` is absent). */
  treasuryLovelace?: Lovelace;
  sponsorLovelace?: Lovelace;
};

/**
 * Split a top-up between Treasury and Sponsor. With `totalLovelace`, the Sponsor gets
 * `sponsorShareBps` / 10000 of it (rounded down) and the Treasury the rest.
 */
export function resolveTopUpSplit(
  request: TopUpRequest,
  sponsorShareBps: number,
): { treasuryLovelace: Lovelace; sponsorLovelace: Lovelace } {
  if (request.totalLovelace !== undefined) {
    const total = BigInt(request.totalLovelace);
    const bps = BigInt(Math.min(10_000, Math.max(0, Math.trunc(sponsorShareBps))));
    const sponsor = (total * bps) / 10_000n;
    return { treasuryLovelace: (total - sponsor).toString(), sponsorLovelace: sponsor.toString() };
  }
  return {
    treasuryLovelace: request.treasuryLovelace ?? '0',
    sponsorLovelace: request.sponsorLovelace ?? '0',
  };
}

export type FeeCostType = 'NETWORK_FEE' | 'COLLATERAL_LOSS' | 'SOVEREIGN_FEE';

/**
 * Recorded on-chain transaction fee or collateral loss attributed to an organization.
 *
 * Field names match exactly what `GET /api/client/fees` serves (`storage/repository.ts`
 * `rowToFeeRecord`). They used to differ — this type declared `feeLovelace`, `createdAt`,
 * a mandatory `operationId` and a `status` that is not stored — so every reader of the
 * shared type (dashboard included) read `undefined` for the amount. Keep them aligned:
 * this type is the contract, the repository row is the source.
 */
export type FeeRecord = {
  /** Auto-increment row id (a number, not a string). */
  id: number;
  orgId: string;
  network: Network;
  txHash: string;
  costType: FeeCostType;
  /** Fee or loss in lovelace. This is the amount the dashboard must read. */
  amount: Lovelace;
  /** Operation that caused the fee; absent for fees recorded outside an operation. */
  operationId?: string;
  missionId?: MissionId;
  sponsorAddress?: Address;
  recordedAt: string;
};

/** Close transaction funding mode: sponsored (service pays fee) or sovereign (owner pays fee). */
export type CloseMode = 'sponsored' | 'sovereign';

/** Request payload to close a mission and return remaining capital to the owner. */
export type CloseRequest = {
  operationId: string;
  mode?: CloseMode;
  details?: OperationDetails;
};

/** CIP-20 transaction metadata label 674 payload (each msg entry <= 64 UTF-8 bytes). */
export type Cip20Metadata = {
  '674': {
    msg: string[];
  };
};

