/**
 * Frontend domain types aligned with off-chain/src/shared/types.ts
 * and REST API responses for Agent-Leash.
 */

export type Lovelace = string;
export type MissionId = string;
export type Address = string;
export type KeyHash = string;
export type Network = 'devnet' | 'preprod';

export type OutRef = {
  txHash: string;
  outputIndex: number;
};

export type Policy = {
  maxPayment: Lovelace;
  recipients: Address[];
  expiryMs: number;
  mayDelegate: boolean;
  maxDepth: number;
};

export type ChildPolicy = Omit<Policy, 'maxDepth'>;

export type PublicationState =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'VERIFIED'
  | 'NOT_CONFIRMED'
  | 'MISMATCH';

export type OperationDetails = {
  description: string;
  category?: string;
  reference?: string;
  provider?: string;
  invoiceId?: string;
  publishOnChain?: boolean;
  publicDescription?: string;
};

export type Cip20Metadata = {
  '674': {
    msg: string[];
  };
};

export type RootRequest = {
  operationId: string;
  ownerAddress?: Address;
  name?: string;
  agentId?: string;
  amount: Lovelace;
  policy: Policy;
  details?: OperationDetails;
};

export type ChildRequest = {
  name?: string;
  agentId?: string;
  amount: Lovelace;
  policy: ChildPolicy;
};

export type DelegateRequest = {
  operationId: string;
  children: ChildRequest[];
  details?: OperationDetails;
};

export type PayRequest = {
  operationId: string;
  recipient: Address;
  amount: Lovelace;
  details?: OperationDetails;
};

export type CloseMode = 'sponsored' | 'sovereign';

export type CloseRequest = {
  operationId: string;
  mode?: CloseMode;
  async?: boolean;
  details?: OperationDetails;
};

export type MissionStatus = 'ACTIVE' | 'EXPIRED' | 'CLOSED' | 'UNKNOWN';

export type MissionView = {
  id: MissionId;
  rootId: MissionId;
  parentId: MissionId | null;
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

export type ApiError = {
  code: string;
  message: string;
  retryable: boolean;
};

export type CascadeNodeStatus = 'PENDING' | 'CONFIRMED' | 'UNKNOWN' | 'FAILED' | 'ALREADY_CLOSED';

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

export type CascadeAggregatePhase =
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING'
  | 'NEEDS_REVIEW'
  | 'CONFIRMED'
  | 'FAILED';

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
  lastReason?: string;
  nextCheckAt?: string;
  attemptCount?: number;
};

export type CascadeProgress = {
  cascadeId?: string;
  targetMissionId: MissionId;
  totalNodes: number;
  completedNodes: number;
  pendingNodes: number;
  phase?: CascadeAggregatePhase;
  blockingMissionId?: MissionId;
  blockingTxHash?: string;
  lastReason?: string;
  nextCheckAt?: string;
  nodes: CascadeNodeProgress[];
};

export type OperationReviewClassification = {
  requiresReview: Operation[];
  historicalUnsubmitted: Operation[];
};

export type OperationIntent = {
  kind: OperationKind;
  missionId?: MissionId;
  recipient?: Address;
  amount?: Lovelace;
  txHash?: string;
  recordedAt: string;
};

export type Operation = {
  operationId: string;
  orgId?: string;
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
  result?: {
    message: string;
    reconciliation?: {
      required: boolean;
      autoRetryBlocked: boolean;
      reason: string;
      observed: string;
      lastCheckedAt: string;
    };
    intent?: OperationIntent;
    cascade?: CascadeProgress;
  };
  error?: ApiError;
  createdAt: string;
  updatedAt: string;
};

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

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

export type HealthResponse = {
  ok: boolean;
  network?: Network;
  mode?: string;
  timestamp?: string;
  [key: string]: unknown;
};

/**
 * AL-32: four magnitudes that are never interchangeable.
 *  - `reserved`           locked in the mission UTxO (includes min-UTxO).
 *  - `availableNow`       spendable with the current clock; 0 once expired.
 *  - `maxSinglePayment`   ceiling of ONE payment = min(cap, availableNow).
 *                         **Not a balance**; 0 once expired.
 *  - `expiredRecoverable` reserved on expired missions, pending the Close that
 *                         returns it.
 * `spendable` / `totalSpendable` are expiry-blind and kept only for backwards
 * compatibility — never display them as "available".
 */
export type AgentExposure = {
  agentId: string;
  agentPkh?: KeyHash;
  reserved: Lovelace;
  /**
   * Legacy alias of `availableNow` (AL-32). Before AL-32 the API put the agent's
   * `maxSinglePayment` here, so the same name meant a balance on a mission row and a
   * ceiling on an agent row. Prefer the explicit fields below.
   */
  spendable: Lovelace;
  activeMissions: number;
  availableNow?: Lovelace;
  maxSinglePayment?: Lovelace;
  expiredRecoverable?: Lovelace;
  expiredMissionCount?: number;
};

export type MissionExposure = {
  missionId: MissionId;
  rootId: MissionId;
  name?: string;
  depth: number;
  reserved: Lovelace;
  /** Expiry-blind. Prefer `availableNow`. */
  spendable: Lovelace;
  maxPayment: Lovelace;
  maxSinglePayment: Lovelace;
  expiryMs: number;
  availableNow?: Lovelace;
  expiredRecoverable?: Lovelace;
  expired?: boolean;
};

export type ExposureResponse = {
  totalReserved: Lovelace;
  /** Expiry-blind sum. Prefer `totalAvailableNow`. */
  totalSpendable: Lovelace;
  totalAvailableNow?: Lovelace;
  totalExpiredRecoverable?: Lovelace;
  activeMissions: number;
  expiredMissionCount?: number;
  byAgent: AgentExposure[];
  byMission?: MissionExposure[];
  observedAt?: string;
};

export type BalanceFreshness = 'LIVE' | 'STALE' | 'UNKNOWN';

export type WalletBalanceView = {
  address: Address;
  confirmedLovelace: Lovelace;
  freeLovelace: Lovelace;
  reservedLovelace: Lovelace;
  utxoCount: number;
  freshness: BalanceFreshness;
};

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
  /** Raw record fields as listed by GET /api/owner/topups. */
  amount?: Lovelace;
  state?: PaymentState;
  createdAt: string;
  updatedAt: string;
};

export type TopUpRequest = {
  topupId: string;
  orgId: string;
  /** Total; the server splits it Treasury/Sponsor (default 90/10, `topup_sponsor_share_bps`). */
  totalLovelace?: Lovelace;
  treasuryLovelace?: Lovelace;
  sponsorLovelace?: Lovelace;
};

export type DistributorView = {
  address: string;
  derivationPath: string;
  rootRef: string;
  confirmedLovelace: Lovelace;
  utxoCount: number;
  sponsorShareBps: number;
  network: Network;
};

export type FeeCostType = 'NETWORK_FEE' | 'COLLATERAL_LOSS' | 'SOVEREIGN_FEE';

export type FeeRecord = {
  id: string | number;
  network: Network;
  txHash: string;
  orgId: string;
  operationId?: string;
  missionId?: MissionId;
  sponsorAddress?: Address;
  feeLovelace?: Lovelace;
  amount?: Lovelace;
  costType: FeeCostType;
  status?: PaymentState;
  createdAt?: string;
  recordedAt?: string;
};

export type LinkOwnerWalletRequest = {
  network: Network;
  ownerPkh: KeyHash;
  returnAddress: Address;
  signature?: string;
  key?: string;
};

export type OwnerWalletRecord = {
  orgId: string;
  network: Network;
  ownerPkh: KeyHash;
  returnAddress: Address;
  linkedAt: string;
  verifiedAt?: string;
};


// ---------------------------------------------------------------------------
// Clients (organizations), credentials & debug view — ADR-001 / ADR-002
// ---------------------------------------------------------------------------

export type OrganizationStatus = 'ACTIVE' | 'ARCHIVED';

export interface OrgSummary {
  orgId: string;
  name?: string;
  status: OrganizationStatus;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  custody: 'custodial' | 'linked' | 'none';
  /** Treasury and Sponsor come from real HD roots (can operate on preprod). */
  realKeys?: boolean;
  treasuryAddress: string | null;
  sponsorAddress: string | null;
  agentCount: number;
  activeMissionCount: number;
  hasClientCredential: boolean;
}

export interface CredentialRecord {
  credentialId: string;
  orgId: string;
  kind: 'client' | 'mission' | 'agent';
  agentId?: string;
  missionId?: string;
  tokenPrefix: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
}

/** A credential just issued: the plaintext token is returned only once. */
export type IssuedCredential = CredentialRecord & { token: string };

export interface McpConfig {
  mcpServers: Record<
    string,
    { command: string; args: string[]; env: Record<string, string> }
  >;
}

export interface CreateOrgResponse {
  org: OrgSummary;
  clientCredential: IssuedCredential;
  mcpConfig?: McpConfig;
  apiBaseUrl: string;
  simulatedKeys: boolean;
}

export interface CreateRootResponse {
  operation: Operation;
  mission: MissionView | null;
  missionToken?: string;
  missionCredential?: IssuedCredential;
  mcpConfig?: McpConfig;
}

export interface DelegateChildCredential {
  missionId: MissionId;
  name?: string;
  missionToken: string;
  missionCredential: IssuedCredential;
  mcpConfig: McpConfig;
}

export type DelegateResponse = Operation & {
  childMissions?: DelegateChildCredential[];
};

export interface MissionTokenDebugView {
  missionId: MissionId;
  rootId: MissionId;
  parentId: MissionId | null;
  name?: string;
  depth: number;
  status: MissionStatus;
  reserved: Lovelace;
  spendable: Lovelace;
  expiryMs: number;
  credential: CredentialRecord | null;
  mcpConfig: McpConfig;
}

export interface OrgAgent {
  agentId: string;
  orgId?: string;
  keyHash: string;
  address: string;
  createdAt: string;
}

export interface CreateAgentResponse {
  agent: OrgAgent;
  agentCredential: IssuedCredential;
  mcpConfig: McpConfig;
  simulatedKeys: boolean;
}

export interface DebugWallet {
  role: 'treasury' | 'sponsor';
  label: string;
  purpose: string;
  address: string;
  paymentKeyHash: string;
  source: 'custodial-hd' | 'linked';
  rootRef: string | null;
  accountIndex: number | null;
  derivationPath: string | null;
  balance: WalletBalanceView;
}

export interface DebugAgent extends OrgAgent {
  role: 'agent';
  purpose: string;
  activeMissionCount: number;
  totalMissionCount: number;
  reservedLovelace: string;
  credential: CredentialRecord | null;
  mcpConfig: McpConfig;
}

export interface OrgDebugView {
  org: OrgSummary;
  network: string;
  mode: string;
  simulatedKeys: boolean;
  observedAt: string;
  wallets: DebugWallet[];
  agents: DebugAgent[];
  missionTokens?: MissionTokenDebugView[];
  credentials: CredentialRecord[];
  missions: { active: number; total: number; reservedLovelace: string };
  handoff: {
    apiBaseUrl: string;
    client: {
      credential: CredentialRecord | null;
      usage: string;
      mcpConfig?: McpConfig;
    };
    missions?: Array<{
      missionId: MissionId;
      name?: string;
      status: MissionStatus;
      credential: CredentialRecord | null;
      mcpConfig: McpConfig;
    }>;
    agents: Array<{ agentId: string; credential: CredentialRecord | null; mcpConfig: McpConfig }>;
    neverShared: string[];
  };
}

/** One real wallet (seed kept by Agent-Leash) from GET /api/admin/wallets. Never includes seeds. */
export type CustodyWallet = {
  network: Network;
  holder: 'agent-leash' | 'client';
  orgId: string | null;
  role: string;
  walletRef: string;
  rootRef: string;
  accountIndex: number;
  derivationPath: string;
  addressKind: 'enterprise' | 'base';
  address: string;
  keyHash: string;
  createdAt: string;
  confirmedLovelace: Lovelace | null;
  utxoCount: number | null;
  missionId?: string | null;
  missionName?: string | null;
  missionStatus?: string | null;
};

export type CustodyWalletsView = {
  network: Network;
  wallets: CustodyWallet[];
  observedAt: string;
};

export type HouseWalletTransactionEntry = {
  id: string;
  txHash?: string;
  walletAddress: Address;
  walletRole: string;
  kind: 'TOP_UP' | 'INCOMING' | 'OUTGOING' | 'SELF';
  direction: 'in' | 'out' | 'self';
  amountLovelace: Lovelace;
  netLovelace: string;
  fee?: Lovelace;
  status: string;
  timestamp: string;
  blockHeight?: number;
  orgId?: string;
  topupId?: string;
  counterparties: Address[];
  errorMessage?: string | null;
};

export type HouseWalletTransactionsView = {
  network: Network;
  observedAt: string;
  transactions: HouseWalletTransactionEntry[];
};

export interface ProviderRecord {
  providerId: string;
  name: string;
  description: string;
  walletAddress: Address;
  serviceUrl?: string;
  category?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GeneratedProviderWallet {
  walletAddress: Address;
  mnemonic: string;
  network: Network;
}
