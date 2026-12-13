import { randomUUID } from 'node:crypto';
import { ErrorCodes, createApiError, errCode, ok } from '../shared/errors.js';
import type { MissionStorePort } from '../shared/ports.js';
import type {
  Address,
  ApiError,
  CascadeAggregatePhase,
  CascadeNodePhase,
  CascadeNodeProgress,
  CascadeProgress,
  Cip20Metadata,
  CloseMode,
  KeyHash,
  Lovelace,
  MissionId,
  MissionStatus,
  MissionView,
  Network,
  Operation,
  OperationIntent,
  OperationKind,
  OutRef,
  PaymentState,
  Policy,
  Result,
  ServiceState,
} from '../shared/types.js';
import {
  computeRiskExposure,
  type DetailedRiskExposure,
  type ExposureOptions,
} from './exposure.js';
import {
  isEncryptedKeyRoot,
  keyRootCipherRequired,
  sameSecret,
  type KeyRootCipher,
} from './key-roots-crypto.js';
import {
  acquireLock,
  getLock,
  listLockedKeys,
  listLocks,
  reclaimLocks,
  releaseLock,
  releaseLocksForOperation,
  renewLock,
  transferLock,
  type AcquireLockOptions,
  type LockKind,
  type LockReclaimResult,
  type LockRecord,
} from './locks.js';
import { applySchema, enforceSecretFilePermissions, initDatabase, type SqliteDatabase } from './schema.js';

export type PublicationState =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'VERIFIED'
  | 'NOT_CONFIRMED'
  | 'MISMATCH';

export interface OperationDetails {
  description: string;
  category?: string;
  reference?: string;
  provider?: string;
  invoiceId?: string;
  publishOnChain?: boolean;
  publicDescription?: string;
}

export type StoredOperation = Operation & {
  orgId?: string;
  agentLabel?: string;
  details?: OperationDetails;
  publicationRequested?: boolean;
  publicationState?: PublicationState;
  confirmedFeeLovelace?: Lovelace;
  metadataVerifiedAt?: string;
  publishedMetadata?: Cip20Metadata;
};

export interface MissionTreeNode {
  mission: MissionView;
  children: MissionTreeNode[];
}

export interface OperationStatePatch {
  paymentState?: PaymentState;
  serviceState?: ServiceState;
  missionId?: MissionId;
  childIds?: MissionId[];
  txHash?: string;
  fee?: Lovelace;
  amount?: Lovelace;
  rail?: 'direct' | 'x402';
  result?: { message: string };
  error?: ApiError | null;
  preparedTxCbor?: string;
  orgId?: string;
  agentLabel?: string;
  details?: OperationDetails;
  publicationRequested?: boolean;
  publicationState?: PublicationState;
  confirmedFeeLovelace?: Lovelace;
  metadataVerifiedAt?: string;
  publishedMetadata?: Cip20Metadata;
  updatedAt?: string;
}

interface MissionRow {
  id: string;
  root_id: string;
  parent_id: string | null;
  name: string | null;
  owner_pkh: string;
  owner_return_address: string;
  sponsor_address: string;
  agent_pkh: string;
  agent_id: string | null;
  depth: number;
  policy_json: string;
  reserved: string;
  min_continuation: string;
  spendable: string;
  utxo_tx_hash: string | null;
  utxo_output_index: number | null;
  status: string;
  observed_at: string;
  as_of_block: string | null;
}

interface OperationRow {
  operation_id: string;
  actor_id: string;
  org_id: string | null;
  agent_label: string | null;
  kind: string;
  request_hash: string | null;
  mission_id: string | null;
  child_ids_json: string | null;
  payment_state: string;
  service_state: string;
  tx_hash: string | null;
  fee: string | null;
  amount: string | null;
  rail: string | null;
  result_json: string | null;
  error_json: string | null;
  prepared_tx_cbor: string | null;
  details_json: string | null;
  publication_requested: number;
  publication_state: string;
  confirmed_fee_lovelace: string | null;
  metadata_verified_at: string | null;
  published_metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

function rowToMission(row: MissionRow): MissionView {
  return {
    id: row.id,
    rootId: row.root_id,
    parentId: row.parent_id,
    ...(row.name !== null ? { name: row.name } : {}),
    ownerPkh: row.owner_pkh,
    ownerReturnAddress: row.owner_return_address,
    sponsorAddress: row.sponsor_address,
    agentPkh: row.agent_pkh,
    ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
    depth: row.depth,
    policy: JSON.parse(row.policy_json) as Policy,
    asset: 'lovelace',
    reserved: row.reserved,
    minContinuation: row.min_continuation,
    spendable: row.spendable,
    utxo:
      row.utxo_tx_hash !== null && row.utxo_output_index !== null
        ? { txHash: row.utxo_tx_hash, outputIndex: row.utxo_output_index }
        : null,
    status: row.status as MissionStatus,
    observedAt: row.observed_at,
    ...(row.as_of_block !== null ? { asOfBlock: row.as_of_block } : {}),
  };
}

function rowToOperation(row: OperationRow): StoredOperation {
  return {
    operationId: row.operation_id,
    ...(row.org_id !== null ? { orgId: row.org_id } : {}),
    ...(row.agent_label !== null ? { agentLabel: row.agent_label } : {}),
    kind: row.kind as OperationKind,
    ...(row.mission_id !== null ? { missionId: row.mission_id } : {}),
    ...(row.child_ids_json !== null
      ? { childIds: JSON.parse(row.child_ids_json) as MissionId[] }
      : {}),
    paymentState: row.payment_state as PaymentState,
    serviceState: row.service_state as ServiceState,
    ...(row.tx_hash !== null ? { txHash: row.tx_hash } : {}),
    ...(row.fee !== null ? { fee: row.fee } : {}),
    ...(row.amount !== null ? { amount: row.amount } : {}),
    ...(row.rail !== null ? { rail: row.rail as 'direct' | 'x402' } : {}),
    ...(row.result_json !== null
      ? { result: JSON.parse(row.result_json) as { message: string } }
      : {}),
    ...(row.error_json !== null
      ? { error: JSON.parse(row.error_json) as ApiError }
      : {}),
    ...(row.details_json !== null
      ? { details: JSON.parse(row.details_json) as OperationDetails }
      : {}),
    publicationRequested: row.publication_requested === 1,
    publicationState: (row.publication_state || 'NOT_REQUESTED') as PublicationState,
    ...(row.confirmed_fee_lovelace !== null
      ? { confirmedFeeLovelace: row.confirmed_fee_lovelace }
      : {}),
    ...(row.metadata_verified_at !== null
      ? { metadataVerifiedAt: row.metadata_verified_at }
      : {}),
    ...(row.published_metadata_json !== null
      ? {
          publishedMetadata: JSON.parse(row.published_metadata_json) as Cip20Metadata,
        }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type OrganizationStatus = 'ACTIVE' | 'ARCHIVED';

export interface OrganizationRecord {
  orgId: string;
  name?: string;
  status: OrganizationStatus;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}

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

export interface TreasuryWalletRecord {
  orgId: string;
  network: Network;
  rootRef: string;
  accountIndex: number;
  treasuryAddress: Address;
  treasuryPkh: KeyHash;
  derivationPath?: string;
  createdAt: string;
}

export interface DerivedTreasuryWallet {
  treasuryAddress: Address;
  treasuryPkh: KeyHash;
  derivationPath?: string;
}

export type CredentialKind = 'client' | 'mission' | 'agent';

/** Public view of an API credential: never contains the token or its hash. */
export interface CredentialRecord {
  credentialId: string;
  orgId: string;
  kind: CredentialKind;
  agentId?: string;
  missionId?: string;
  tokenPrefix: string;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
}

export interface HouseWalletRecord {
  network: Network;
  walletId: string;
  role: string;
  rootRef: string;
  accountIndex: number;
  addressKind: 'enterprise' | 'base';
  derivationPath: string;
  address: string;
  keyHash: string;
  description?: string;
  createdAt: string;
}

export interface CustodyWalletRecord {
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
  missionId?: string | null;
  missionName?: string | null;
  missionStatus?: string | null;
}

function rowToHouseWallet(r: Record<string, unknown>): HouseWalletRecord {
  return {
    network: r.network as Network,
    walletId: r.wallet_id as string,
    role: r.role as string,
    rootRef: r.root_ref as string,
    accountIndex: Number(r.account_index),
    addressKind: r.address_kind as 'enterprise' | 'base',
    derivationPath: r.derivation_path as string,
    address: r.address as string,
    keyHash: r.key_hash as string,
    ...(r.description ? { description: r.description as string } : {}),
    createdAt: r.created_at as string,
  };
}

export interface AgentRecord {
  agentId: string;
  orgId?: string;
  keyHash: string;
  address: string;
  /** HD root and account of a custodial agent key; absent for legacy simulated agents. */
  rootRef?: string;
  accountIndex?: number;
  createdAt: string;
}

export interface ClientTreasuryRecord {
  orgId: string;
  network: Network;
  ownerPkh: KeyHash;
  returnAddress: Address;
  createdAt: string;
  updatedAt: string;
}

export interface DerivedSponsorWallet {
  sponsorAddress: Address;
  sponsorPkh: KeyHash;
  derivationPath?: string;
}

export interface SponsorWalletRecord {
  sponsorId: number;
  orgId: string;
  network: Network;
  rootRef: string;
  accountIndex: number;
  sponsorAddress: Address;
  sponsorPkh: KeyHash;
  derivationPath?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface TopUpRecord {
  topupId: string;
  orgId: string;
  network: Network;
  actorId: string;
  sponsorAddress: Address;
  fromAddress?: Address;
  amount: Lovelace;
  state: PaymentState;
  txHash?: string;
  fee?: Lovelace;
  preparedTxCbor?: string;
  error?: ApiError;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTopUpInput {
  topupId: string;
  orgId: string;
  network: Network;
  actorId: string;
  requestHash: string;
  sponsorAddress: Address;
  fromAddress?: Address;
  amount: Lovelace;
  state?: PaymentState;
  txHash?: string;
  fee?: Lovelace;
  preparedTxCbor?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface TopUpStatePatch {
  state?: PaymentState;
  txHash?: string;
  fee?: Lovelace;
  preparedTxCbor?: string;
  error?: ApiError;
  updatedAt?: string;
}

export type FeeCostType = 'tx_fee' | 'service_fee' | 'min_ada' | string;

export interface FeeRecord {
  id: number;
  orgId: string;
  network: Network;
  txHash: string;
  costType: FeeCostType;
  amount: Lovelace;
  operationId?: string;
  missionId?: MissionId;
  sponsorAddress?: Address;
  recordedAt: string;
}

export interface RecordFeeInput {
  orgId: string;
  network: Network;
  txHash: string;
  costType: FeeCostType;
  amount: Lovelace;
  operationId?: string;
  missionId?: MissionId;
  sponsorAddress?: Address;
  recordedAt?: string;
}

interface OrganizationRow {
  org_id: string;
  name: string | null;
  status: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface TreasuryWalletRow {
  org_id: string;
  network: string;
  root_ref: string;
  account_index: number;
  treasury_address: string;
  treasury_pkh: string;
  derivation_path: string | null;
  created_at: string;
}

interface CredentialRow {
  credential_id: string;
  org_id: string;
  kind: string;
  agent_id: string | null;
  mission_id: string | null;
  token_hash: string;
  token_prefix: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

interface AgentRow {
  agent_id: string;
  org_id: string | null;
  key_hash: string;
  address: string;
  root_ref: string | null;
  account_index: number | null;
  created_at: string;
}

function rowToTreasuryWallet(row: TreasuryWalletRow): TreasuryWalletRecord {
  return {
    orgId: row.org_id,
    network: row.network as Network,
    rootRef: row.root_ref,
    accountIndex: row.account_index,
    treasuryAddress: row.treasury_address,
    treasuryPkh: row.treasury_pkh,
    ...(row.derivation_path !== null ? { derivationPath: row.derivation_path } : {}),
    createdAt: row.created_at,
  };
}

function rowToCredential(row: CredentialRow): CredentialRecord {
  return {
    credentialId: row.credential_id,
    orgId: row.org_id,
    kind: row.kind as CredentialKind,
    ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
    ...(row.mission_id !== null ? { missionId: row.mission_id } : {}),
    tokenPrefix: row.token_prefix,
    createdAt: row.created_at,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

function rowToAgent(row: AgentRow): AgentRecord {
  return {
    agentId: row.agent_id,
    ...(row.org_id !== null ? { orgId: row.org_id } : {}),
    keyHash: row.key_hash,
    address: row.address,
    ...(row.root_ref !== null ? { rootRef: row.root_ref } : {}),
    ...(row.account_index !== null ? { accountIndex: row.account_index } : {}),
    createdAt: row.created_at,
  };
}

interface OwnerWalletRow {
  org_id: string;
  network: string;
  owner_pkh: string;
  return_address: string;
  created_at: string;
  updated_at: string;
}

interface SponsorWalletRow {
  sponsor_id: number;
  org_id: string;
  network: string;
  root_ref: string;
  account_index: number;
  sponsor_address: string;
  sponsor_pkh: string;
  derivation_path: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface TopUpRow {
  topup_id: string;
  org_id: string;
  network: string;
  actor_id: string;
  request_hash: string;
  sponsor_address: string;
  from_address: string | null;
  amount: string;
  state: string;
  tx_hash: string | null;
  fee: string | null;
  prepared_tx_cbor: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
}

interface FeeRecordRow {
  id: number;
  org_id: string;
  network: string;
  tx_hash: string;
  cost_type: string;
  amount: string;
  operation_id: string | null;
  mission_id: string | null;
  sponsor_address: string | null;
  recorded_at: string;
}

function rowToOrganization(row: OrganizationRow): OrganizationRecord {
  return {
    orgId: row.org_id,
    ...(row.name !== null ? { name: row.name } : {}),
    status: row.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ProviderRow {
  provider_id: string;
  name: string;
  description: string;
  wallet_address: string;
  service_url: string | null;
  category: string | null;
  created_at: string;
  updated_at: string;
}

function rowToProvider(row: ProviderRow): ProviderRecord {
  return {
    providerId: row.provider_id,
    name: row.name,
    description: row.description,
    walletAddress: row.wallet_address,
    ...(row.service_url ? { serviceUrl: row.service_url } : {}),
    ...(row.category ? { category: row.category } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToClientTreasury(row: OwnerWalletRow): ClientTreasuryRecord {
  return {
    orgId: row.org_id,
    network: row.network as Network,
    ownerPkh: row.owner_pkh,
    returnAddress: row.return_address,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSponsorWallet(row: SponsorWalletRow): SponsorWalletRecord {
  return {
    sponsorId: row.sponsor_id,
    orgId: row.org_id,
    network: row.network as Network,
    rootRef: row.root_ref,
    accountIndex: row.account_index,
    sponsorAddress: row.sponsor_address,
    sponsorPkh: row.sponsor_pkh,
    ...(row.derivation_path !== null ? { derivationPath: row.derivation_path } : {}),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToTopUp(row: TopUpRow): TopUpRecord {
  return {
    topupId: row.topup_id,
    orgId: row.org_id,
    network: row.network as Network,
    actorId: row.actor_id,
    sponsorAddress: row.sponsor_address,
    ...(row.from_address !== null ? { fromAddress: row.from_address } : {}),
    amount: row.amount,
    state: row.state as PaymentState,
    ...(row.tx_hash !== null ? { txHash: row.tx_hash } : {}),
    ...(row.fee !== null ? { fee: row.fee } : {}),
    ...(row.prepared_tx_cbor !== null ? { preparedTxCbor: row.prepared_tx_cbor } : {}),
    ...(row.error_json !== null ? { error: JSON.parse(row.error_json) as ApiError } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToFeeRecord(row: FeeRecordRow): FeeRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    network: row.network as Network,
    txHash: row.tx_hash,
    costType: row.cost_type,
    amount: row.amount,
    ...(row.operation_id !== null ? { operationId: row.operation_id } : {}),
    ...(row.mission_id !== null ? { missionId: row.mission_id } : {}),
    ...(row.sponsor_address !== null ? { sponsorAddress: row.sponsor_address } : {}),
    recordedAt: row.recorded_at,
  };
}

/**
 * SQLite-backed implementation of MissionStorePort with idempotent operation creation,
 * exclusive UTxO/sponsor locks, mission tree projection, and BigInt risk exposure.
 */
export interface SqliteMissionStoreOptions {
  /**
   * AL-03. Cipher for the custody root mnemonics, with its key OUTSIDE this database.
   * When present, roots are written encrypted and plaintext rows are migrated in place on read.
   * When absent the store stays compatible with plaintext rows but cannot read encrypted ones.
   */
  keyRootCipher?: KeyRootCipher | null;
  /** Injectable clock (ms) used by exposure and lock leases. */
  now?: () => number;
}

export class SqliteMissionStore implements MissionStorePort {
  private readonly database: SqliteDatabase;
  private readonly ownsConnection: boolean;
  private readonly keyRootCipher: KeyRootCipher | null;
  private readonly now: () => number;

  constructor(
    dbPathOrDb: string | SqliteDatabase = process.env.DB_PATH || ':memory:',
    options: SqliteMissionStoreOptions = {},
  ) {
    if (typeof dbPathOrDb === 'string') {
      this.database = initDatabase(dbPathOrDb);
      this.ownsConnection = true;
    } else {
      applySchema(dbPathOrDb);
      this.database = dbPathOrDb;
      this.ownsConnection = false;
    }
    this.keyRootCipher = options.keyRootCipher ?? null;
    this.now = options.now ?? (() => Date.now());
    // Repair old terminal plans whose untouched ancestors still hold the unique node index.
    this.database.transaction(() => {
      const now = new Date(this.now()).toISOString();
      const rows = this.database.prepare(`
        SELECT DISTINCT c.cascade_id FROM close_cascades c
        JOIN close_cascade_nodes n USING(cascade_id)
        WHERE c.phase='FAILED' AND n.phase='PENDING' AND n.tx_hash IS NULL
      `).all() as { cascade_id: string }[];
      for (const row of rows) this.finishUnstartedNodes(row.cascade_id, now);
    })();
  }

  private finishUnstartedNodes(cascadeId: string, now: string): void {
    // A signed or ambiguous child retains its reservation for explicit reconciliation.
    const result = this.database.prepare(`
      UPDATE close_cascade_nodes SET phase='FAILED', next_check_at=NULL,
        last_reason='Cancelled before preparation after a definitive branch failure', updated_at=?
      WHERE cascade_id=? AND phase='PENDING' AND tx_hash IS NULL
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.operation_id=node_operation_id
          AND (o.tx_hash IS NOT NULL OR o.prepared_tx_cbor IS NOT NULL
            OR o.payment_state IN ('SIGNED','SUBMITTED','CONFIRMED')))
    `).run(now, cascadeId);
    if (result.changes) this.syncLinkedOperationsSync(cascadeId, now);
  }

  /** True when the custody roots are protected by a key outside the database (AL-03). */
  get keyRootsEncrypted(): boolean {
    return this.keyRootCipher !== null;
  }

  get db(): SqliteDatabase {
    return this.database;
  }

  close(): void {
    if (this.ownsConnection && this.database.open) {
      this.database.close();
    }
  }

  /** Ledger projection, receipt and release must commit together, even after recovery. */
  finalizeMissionEffects(
    operationId: string,
    views: MissionView[],
    inputs: ReadonlyArray<{txHash: string; outputIndex: number}>,
    patch: OperationStatePatch,
    fee?: RecordFeeInput,
  ): Result<StoredOperation> {
    return this.database.transaction((): Result<StoredOperation> => {
      const op = this.database.prepare('SELECT * FROM operations WHERE operation_id=?')
        .get(operationId) as OperationRow | undefined;
      if (!op || !op.tx_hash || op.tx_hash !== patch.txHash || op.payment_state === 'REJECTED') {
        return errCode(ErrorCodes.POLICY_VIOLATION, 'Operation changed during confirmation');
      }
      const updated = this.patchOperation(operationId, patch);
      if (!updated.ok) return updated;
      for (const view of views) {
        const current = this.database.prepare('SELECT * FROM missions WHERE id=?').get(view.id) as MissionRow | undefined;
        // A late receipt must never resurrect a closed mission or replace a newer continuation.
        if (current && (current.status === 'CLOSED' ||
          (current.utxo_tx_hash && current.utxo_tx_hash !== op.tx_hash &&
            !inputs.some(i => i.txHash === current.utxo_tx_hash && i.outputIndex === current.utxo_output_index)))) continue;
        this.writeMission(view);
      }
      if (fee) this.insertFee(fee);
      this.releaseLocksForOperation(operationId);
      return updated;
    })();
  }

  async upsertMission(mission: MissionView): Promise<void> {
    this.writeMission(mission);
  }

  private writeMission(mission: MissionView): void {
    this.database
      .prepare(
        `INSERT INTO missions (
          id, root_id, parent_id, name, owner_pkh, owner_return_address, sponsor_address,
          agent_pkh, agent_id, depth, policy_json, reserved, min_continuation, spendable,
          utxo_tx_hash, utxo_output_index, status, observed_at, as_of_block
        ) VALUES (
          @id, @root_id, @parent_id, @name, @owner_pkh, @owner_return_address, @sponsor_address,
          @agent_pkh, @agent_id, @depth, @policy_json, @reserved, @min_continuation, @spendable,
          @utxo_tx_hash, @utxo_output_index, @status, @observed_at, @as_of_block
        )
        ON CONFLICT(id) DO UPDATE SET
          root_id = excluded.root_id,
          parent_id = excluded.parent_id,
          name = COALESCE(excluded.name, missions.name),
          owner_pkh = excluded.owner_pkh,
          owner_return_address = excluded.owner_return_address,
          sponsor_address = excluded.sponsor_address,
          agent_pkh = excluded.agent_pkh,
          agent_id = COALESCE(excluded.agent_id, missions.agent_id),
          depth = excluded.depth,
          policy_json = excluded.policy_json,
          reserved = excluded.reserved,
          min_continuation = excluded.min_continuation,
          spendable = excluded.spendable,
          utxo_tx_hash = excluded.utxo_tx_hash,
          utxo_output_index = excluded.utxo_output_index,
          status = excluded.status,
          observed_at = excluded.observed_at,
          as_of_block = excluded.as_of_block`,
      )
      .run({
        id: mission.id,
        root_id: mission.rootId,
        parent_id: mission.parentId,
        name: mission.name ?? null,
        owner_pkh: mission.ownerPkh,
        owner_return_address: mission.ownerReturnAddress,
        sponsor_address: mission.sponsorAddress,
        agent_pkh: mission.agentPkh,
        agent_id: mission.agentId ?? null,
        depth: mission.depth,
        policy_json: JSON.stringify(mission.policy),
        reserved: mission.reserved,
        min_continuation: mission.minContinuation,
        spendable: mission.spendable,
        utxo_tx_hash: mission.utxo?.txHash ?? null,
        utxo_output_index: mission.utxo?.outputIndex ?? null,
        status: mission.status,
        observed_at: mission.observedAt,
        as_of_block: mission.asOfBlock ?? null,
      });
  }

  async getMission(id: MissionId): Promise<MissionView | null> {
    const row = this.database
      .prepare(`SELECT * FROM missions WHERE id = ?`)
      .get(id) as MissionRow | undefined;

    return row ? rowToMission(row) : null;
  }

  async listMissions(filter?: {
    rootId?: MissionId;
    status?: MissionStatus;
  }): Promise<MissionView[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.rootId) {
      clauses.push('root_id = ?');
      params.push(filter.rootId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database
      .prepare(
        `SELECT * FROM missions ${where} ORDER BY depth ASC, observed_at ASC, id ASC`,
      )
      .all(...params) as MissionRow[];

    return rows.map(rowToMission);
  }

  async getMissionTree(rootId?: MissionId): Promise<MissionTreeNode[]> {
    const missions = await this.listMissions(rootId ? { rootId } : undefined);
    const nodeMap = new Map<MissionId, MissionTreeNode>();

    for (const mission of missions) {
      nodeMap.set(mission.id, { mission, children: [] });
    }

    const roots: MissionTreeNode[] = [];
    for (const node of nodeMap.values()) {
      const parentId = node.mission.parentId;
      if (parentId && nodeMap.has(parentId)) {
        nodeMap.get(parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  }

  /** Return all non-CLOSED descendants of `missionId` (children, grandchildren, …), deepest first. */
  async listActiveDescendants(missionId: MissionId): Promise<MissionView[]> {
    const rows = this.database
      .prepare(
        `WITH RECURSIVE sub(id, lvl) AS (
           SELECT id, 1 FROM missions WHERE parent_id = ?
           UNION ALL
           SELECT m.id, s.lvl + 1 FROM missions m JOIN sub s ON m.parent_id = s.id
           WHERE s.lvl < 16
         )
         SELECT m.* FROM missions m
         JOIN (SELECT DISTINCT id FROM sub) s ON m.id = s.id
         WHERE m.status != 'CLOSED' AND m.id != ?
         ORDER BY m.depth DESC, m.observed_at DESC, m.id ASC`,
      )
      .all(missionId, missionId) as MissionRow[];
    const seen = new Set<string>([missionId]);
    const unique: MissionView[] = [];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      unique.push(rowToMission(row));
    }
    return unique;
  }

  async getOperation(operationId: string): Promise<StoredOperation | null> {
    const row = this.database
      .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
      .get(operationId) as OperationRow | undefined;

    return row ? rowToOperation(row) : null;
  }

  async listOperations(filter?: {
    actorId?: string;
    orgId?: string;
    missionId?: MissionId;
    paymentState?: PaymentState;
  }): Promise<StoredOperation[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.actorId) {
      clauses.push('actor_id = ?');
      params.push(filter.actorId);
    }
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.missionId) {
      clauses.push('mission_id = ?');
      params.push(filter.missionId);
    }
    if (filter?.paymentState) {
      clauses.push('payment_state = ?');
      params.push(filter.paymentState);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database
      .prepare(
        `SELECT * FROM operations ${where} ORDER BY created_at DESC, operation_id ASC`,
      )
      .all(...params) as OperationRow[];

    return rows.map(rowToOperation);
  }

  async saveOperation(
    op: StoredOperation,
    requestHash?: string,
    actorId: string = 'system',
    preparedTxCbor?: string,
  ): Promise<void> {
    const pubRequestedSet = op.publicationRequested !== undefined ? 1 : 0;
    const pubStateSet = op.publicationState !== undefined ? 1 : 0;

    this.database
      .prepare(
        `INSERT INTO operations (
          operation_id, actor_id, org_id, agent_label, kind, request_hash, mission_id, child_ids_json,
          payment_state, service_state, tx_hash, fee, amount, rail,
          result_json, error_json, prepared_tx_cbor,
          details_json, publication_requested, publication_state,
          confirmed_fee_lovelace, metadata_verified_at, published_metadata_json,
          created_at, updated_at
        ) VALUES (
          @operation_id, @actor_id, @org_id, @agent_label, @kind, @request_hash, @mission_id, @child_ids_json,
          @payment_state, @service_state, @tx_hash, @fee, @amount, @rail,
          @result_json, @error_json, @prepared_tx_cbor,
          @details_json, @publication_requested, @publication_state,
          @confirmed_fee_lovelace, @metadata_verified_at, @published_metadata_json,
          @created_at, @updated_at
        )
        ON CONFLICT(operation_id) DO UPDATE SET
          org_id = COALESCE(excluded.org_id, operations.org_id),
          agent_label = COALESCE(excluded.agent_label, operations.agent_label),
          kind = excluded.kind,
          request_hash = COALESCE(excluded.request_hash, operations.request_hash),
          mission_id = excluded.mission_id,
          child_ids_json = excluded.child_ids_json,
          payment_state = excluded.payment_state,
          service_state = excluded.service_state,
          tx_hash = excluded.tx_hash,
          fee = excluded.fee,
          amount = excluded.amount,
          rail = excluded.rail,
          result_json = excluded.result_json,
          error_json = excluded.error_json,
          prepared_tx_cbor = COALESCE(excluded.prepared_tx_cbor, operations.prepared_tx_cbor),
          details_json = COALESCE(excluded.details_json, operations.details_json),
          publication_requested = CASE
            WHEN @pub_requested_set = 1 THEN excluded.publication_requested
            ELSE operations.publication_requested
          END,
          publication_state = CASE
            WHEN @pub_state_set = 1 THEN excluded.publication_state
            ELSE operations.publication_state
          END,
          confirmed_fee_lovelace = COALESCE(excluded.confirmed_fee_lovelace, operations.confirmed_fee_lovelace),
          metadata_verified_at = COALESCE(excluded.metadata_verified_at, operations.metadata_verified_at),
          published_metadata_json = COALESCE(excluded.published_metadata_json, operations.published_metadata_json),
          updated_at = excluded.updated_at`,
      )
      .run({
        operation_id: op.operationId,
        actor_id: actorId,
        org_id: op.orgId ?? null,
        agent_label: op.agentLabel ?? null,
        kind: op.kind,
        request_hash: requestHash ?? null,
        mission_id: op.missionId ?? null,
        child_ids_json: op.childIds ? JSON.stringify(op.childIds) : null,
        payment_state: op.paymentState,
        service_state: op.serviceState,
        tx_hash: op.txHash ?? null,
        fee: op.fee ?? null,
        amount: op.amount ?? null,
        rail: op.rail ?? null,
        result_json: op.result ? JSON.stringify(op.result) : null,
        error_json: op.error ? JSON.stringify(op.error) : null,
        prepared_tx_cbor: preparedTxCbor ?? null,
        details_json: op.details ? JSON.stringify(op.details) : null,
        publication_requested: op.publicationRequested ? 1 : 0,
        publication_state: op.publicationState ?? 'NOT_REQUESTED',
        confirmed_fee_lovelace: op.confirmedFeeLovelace ?? null,
        metadata_verified_at: op.metadataVerifiedAt ?? null,
        published_metadata_json: op.publishedMetadata
          ? JSON.stringify(op.publishedMetadata)
          : null,
        pub_requested_set: pubRequestedSet,
        pub_state_set: pubStateSet,
        created_at: op.createdAt,
        updated_at: op.updatedAt,
      });
  }

  /**
   * Create an operation idempotently.
   * Same (actorId, operationId, canonicalRequestHash) returns the existing operation with created=false.
   * Mismatched actor or canonicalRequestHash returns IDEMPOTENCY_CONFLICT.
   */
  async createOperationIdempotent(
    actorId: string,
    op: StoredOperation,
    canonicalRequestHash: string,
    preparedTxCbor?: string,
  ): Promise<Result<{ operation: StoredOperation; created: boolean }>> {
    const txn = this.database.transaction(
      (): Result<{ operation: StoredOperation; created: boolean }> => {
        const existing = this.database
          .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
          .get(op.operationId) as OperationRow | undefined;

        if (existing) {
          if (
            existing.actor_id !== actorId ||
            existing.request_hash !== canonicalRequestHash ||
            existing.kind !== op.kind
          ) {
            return errCode(
              ErrorCodes.IDEMPOTENCY_CONFLICT,
              `Operation "${op.operationId}" already exists with a different actor, kind, or request payload.`,
            );
          }
          return ok({
            operation: rowToOperation(existing),
            created: false,
          });
        }

        this.database
          .prepare(
            `INSERT INTO operations (
              operation_id, actor_id, org_id, agent_label, kind, request_hash, mission_id, child_ids_json,
              payment_state, service_state, tx_hash, fee, amount, rail,
              result_json, error_json, prepared_tx_cbor,
              details_json, publication_requested, publication_state,
              confirmed_fee_lovelace, metadata_verified_at, published_metadata_json,
              created_at, updated_at
            ) VALUES (
              @operation_id, @actor_id, @org_id, @agent_label, @kind, @request_hash, @mission_id, @child_ids_json,
              @payment_state, @service_state, @tx_hash, @fee, @amount, @rail,
              @result_json, @error_json, @prepared_tx_cbor,
              @details_json, @publication_requested, @publication_state,
              @confirmed_fee_lovelace, @metadata_verified_at, @published_metadata_json,
              @created_at, @updated_at
            )`,
          )
          .run({
            operation_id: op.operationId,
            actor_id: actorId,
            org_id: op.orgId ?? null,
            agent_label: op.agentLabel ?? null,
            kind: op.kind,
            request_hash: canonicalRequestHash,
            mission_id: op.missionId ?? null,
            child_ids_json: op.childIds ? JSON.stringify(op.childIds) : null,
            payment_state: op.paymentState,
            service_state: op.serviceState,
            tx_hash: op.txHash ?? null,
            fee: op.fee ?? null,
            amount: op.amount ?? null,
            rail: op.rail ?? null,
            result_json: op.result ? JSON.stringify(op.result) : null,
            error_json: op.error ? JSON.stringify(op.error) : null,
            prepared_tx_cbor: preparedTxCbor ?? null,
            details_json: op.details ? JSON.stringify(op.details) : null,
            publication_requested: op.publicationRequested ? 1 : 0,
            publication_state: op.publicationState ?? 'NOT_REQUESTED',
            confirmed_fee_lovelace: op.confirmedFeeLovelace ?? null,
            metadata_verified_at: op.metadataVerifiedAt ?? null,
            published_metadata_json: op.publishedMetadata
              ? JSON.stringify(op.publishedMetadata)
              : null,
            created_at: op.createdAt,
            updated_at: op.updatedAt,
          });

        const inserted = this.database
          .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
          .get(op.operationId) as OperationRow;

        return ok({ operation: rowToOperation(inserted), created: true });
      },
    );

    return txn();
  }

  /**
   * Update operation lifecycle state and metadata atomically.
   * Prevents illegal regression from CONFIRMED back to CREATED.
   */
  async updateOperationState(
    operationId: string,
    patch: OperationStatePatch,
  ): Promise<Result<StoredOperation>> {
    return this.patchOperation(operationId, patch);
  }

  private patchOperation(operationId: string, patch: OperationStatePatch): Result<StoredOperation> {
    const txn = this.database.transaction((): Result<StoredOperation> => {
      const existing = this.database
        .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
        .get(operationId) as OperationRow | undefined;

      if (!existing) {
        return errCode(
          ErrorCodes.VALIDATION_ERROR,
          `Operation "${operationId}" not found.`,
        );
      }

      if (
        existing.payment_state === 'CONFIRMED' &&
        patch.paymentState === 'CREATED'
      ) {
        return errCode(
          ErrorCodes.POLICY_VIOLATION,
          `Operation "${operationId}" cannot transition from CONFIRMED to CREATED.`,
        );
      }

      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      const clearError = patch.error === null;

      this.database
        .prepare(
          `UPDATE operations SET
            payment_state = COALESCE(@payment_state, payment_state),
            service_state = COALESCE(@service_state, service_state),
            mission_id = COALESCE(@mission_id, mission_id),
            child_ids_json = COALESCE(@child_ids_json, child_ids_json),
            tx_hash = COALESCE(@tx_hash, tx_hash),
            fee = COALESCE(@fee, fee),
            amount = COALESCE(@amount, amount),
            rail = COALESCE(@rail, rail),
            result_json = COALESCE(@result_json, result_json),
            error_json = CASE WHEN @clear_error = 1 THEN NULL ELSE COALESCE(@error_json, error_json) END,
            prepared_tx_cbor = COALESCE(@prepared_tx_cbor, prepared_tx_cbor),
            org_id = COALESCE(@org_id, org_id),
            agent_label = COALESCE(@agent_label, agent_label),
            details_json = COALESCE(@details_json, details_json),
            publication_requested = COALESCE(@publication_requested, publication_requested),
            publication_state = COALESCE(@publication_state, publication_state),
            confirmed_fee_lovelace = COALESCE(@confirmed_fee_lovelace, confirmed_fee_lovelace),
            metadata_verified_at = COALESCE(@metadata_verified_at, metadata_verified_at),
            published_metadata_json = COALESCE(@published_metadata_json, published_metadata_json),
            updated_at = @updated_at
          WHERE operation_id = @operation_id`,
        )
        .run({
          operation_id: operationId,
          payment_state: patch.paymentState ?? null,
          service_state: patch.serviceState ?? null,
          mission_id: patch.missionId ?? null,
          child_ids_json:
            patch.childIds !== undefined ? JSON.stringify(patch.childIds) : null,
          tx_hash: patch.txHash ?? null,
          fee: patch.fee ?? null,
          amount: patch.amount ?? null,
          rail: patch.rail ?? null,
          result_json:
            patch.result !== undefined ? JSON.stringify(patch.result) : null,
          clear_error: clearError ? 1 : 0,
          error_json:
            patch.error !== undefined && patch.error !== null
              ? JSON.stringify(patch.error)
              : null,
          prepared_tx_cbor: patch.preparedTxCbor ?? null,
          org_id: patch.orgId ?? null,
          agent_label: patch.agentLabel ?? null,
          details_json:
            patch.details !== undefined ? JSON.stringify(patch.details) : null,
          publication_requested:
            patch.publicationRequested !== undefined
              ? patch.publicationRequested
                ? 1
                : 0
              : null,
          publication_state: patch.publicationState ?? null,
          confirmed_fee_lovelace: patch.confirmedFeeLovelace ?? null,
          metadata_verified_at: patch.metadataVerifiedAt ?? null,
          published_metadata_json:
            patch.publishedMetadata !== undefined
              ? JSON.stringify(patch.publishedMetadata)
              : null,
          updated_at: updatedAt,
        });

      const updated = this.database
        .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
        .get(operationId) as OperationRow;

      return ok(rowToOperation(updated));
    });

    return txn();
  }

  async getPreparedTxCbor(operationId: string): Promise<string | null> {
    const row = this.database
      .prepare(`SELECT prepared_tx_cbor FROM operations WHERE operation_id = ?`)
      .get(operationId) as { prepared_tx_cbor: string | null } | undefined;

    return row?.prepared_tx_cbor ?? null;
  }

  async getRiskExposureSummary(
    network: Network,
    missionIds?: ReadonlySet<MissionId>,
    options: ExposureOptions = {},
  ): Promise<DetailedRiskExposure> {
    return computeRiskExposure(this.database, network, missionIds, {
      nowMs: options.nowMs ?? this.now(),
    });
  }

  acquireLock(
    lockKey: string,
    operationId: string,
    kind?: LockKind,
    options: AcquireLockOptions = {},
  ): Result<LockRecord> {
    return acquireLock(this.database, lockKey, operationId, kind, {
      nowMs: options.nowMs ?? this.now(),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    });
  }

  /**
   * AL-08 lease reconciliation: drop locks whose holder settled or whose lease expired, keep the
   * ones whose transaction may still be on chain (SIGNED/SUBMITTED/UNKNOWN). Safe to call at startup.
   */
  reclaimLocks(options: { nowMs?: number } = {}): LockReclaimResult {
    return reclaimLocks(this.database, { nowMs: options.nowMs ?? this.now() });
  }

  /** Full lock records (key, holder, lease, scope) for diagnostics. */
  listLocks(): LockRecord[] {
    return listLocks(this.database);
  }

  getLock(lockKey: string): LockRecord | null {
    return getLock(this.database, lockKey);
  }

  renewLock(
    lockKey: string,
    operationId: string,
    options: AcquireLockOptions = {},
  ): boolean {
    return renewLock(this.database, lockKey, operationId, {
      nowMs: options.nowMs ?? this.now(),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    });
  }

  transferLock(
    lockKey: string,
    fromOperationId: string,
    toOperationId: string,
    kind?: LockKind,
    options: AcquireLockOptions = {},
  ): Result<LockRecord> {
    return transferLock(this.database, lockKey, fromOperationId, toOperationId, kind, {
      nowMs: options.nowMs ?? this.now(),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    });
  }

  releaseLock(
    lockKey: string,
    operationId: string,
  ): Result<{ released: boolean }> {
    return releaseLock(this.database, lockKey, operationId);
  }

  releaseLocksForOperation(operationId: string): number {
    return releaseLocksForOperation(this.database, operationId);
  }

  listLockedUtxoKeys(): string[] {
    return listLockedKeys(this.database);
  }

  private ensureOrganizationSync(orgId: string, name?: string): OrganizationRecord {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO organizations (org_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           name = COALESCE(excluded.name, organizations.name),
           updated_at = CASE
             WHEN excluded.name IS NOT NULL AND excluded.name IS NOT organizations.name
               THEN excluded.updated_at
             ELSE organizations.updated_at
           END`,
      )
      .run(orgId, name ?? null, now, now);

    const row = this.database
      .prepare(`SELECT * FROM organizations WHERE org_id = ?`)
      .get(orgId) as OrganizationRow;

    return rowToOrganization(row);
  }

  async ensureOrganization(orgId: string, name?: string): Promise<OrganizationRecord> {
    const txn = this.database.transaction(() => this.ensureOrganizationSync(orgId, name));
    return txn();
  }

  async linkClientTreasury(params: {
    orgId: string;
    network: Network;
    ownerPkh: KeyHash;
    returnAddress: Address;
  }): Promise<ClientTreasuryRecord> {
    const txn = this.database.transaction((): ClientTreasuryRecord => {
      this.ensureOrganizationSync(params.orgId);
      const now = new Date().toISOString();

      this.database
        .prepare(
          `INSERT INTO owner_wallets (
            org_id, network, owner_pkh, return_address, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(network, org_id) DO UPDATE SET
            owner_pkh = excluded.owner_pkh,
            return_address = excluded.return_address,
            updated_at = excluded.updated_at`,
        )
        .run(
          params.orgId,
          params.network,
          params.ownerPkh,
          params.returnAddress,
          now,
          now,
        );

      const row = this.database
        .prepare(`SELECT * FROM owner_wallets WHERE network = ? AND org_id = ?`)
        .get(params.network, params.orgId) as OwnerWalletRow;

      return rowToClientTreasury(row);
    });

    return txn();
  }

  async getClientTreasury(
    orgId: string,
    network: Network,
  ): Promise<ClientTreasuryRecord | null> {
    const row = this.database
      .prepare(`SELECT * FROM owner_wallets WHERE network = ? AND org_id = ?`)
      .get(network, orgId) as OwnerWalletRow | undefined;

    return row ? rowToClientTreasury(row) : null;
  }

  async getNextAccountIndex(network: Network, rootRef: string): Promise<number> {
    const row = this.database
      .prepare(
        `SELECT COALESCE(MAX(account_index), 0) + 1 AS next_index
         FROM sponsor_wallets
         WHERE network = ? AND root_ref = ?`,
      )
      .get(network, rootRef) as { next_index: number };

    return Math.max(1, row.next_index);
  }

  async getSponsorWallet(
    orgId: string,
    network: Network,
  ): Promise<SponsorWalletRecord | null> {
    const row = this.database
      .prepare(`SELECT * FROM sponsor_wallets WHERE network = ? AND org_id = ?`)
      .get(network, orgId) as SponsorWalletRow | undefined;

    return row ? rowToSponsorWallet(row) : null;
  }

  getSponsorWalletSync(orgId: string, network: Network): SponsorWalletRecord | null {
    const row = this.database
      .prepare(`SELECT * FROM sponsor_wallets WHERE network = ? AND org_id = ?`)
      .get(network, orgId) as SponsorWalletRow | undefined;
    return row ? rowToSponsorWallet(row) : null;
  }

  async ensureSponsorWallet(params: {
    orgId: string;
    network: Network;
    rootRef: string;
    deriveFn: (accountIndex: number) => DerivedSponsorWallet;
  }): Promise<SponsorWalletRecord> {
    const txn = this.database.transaction((): SponsorWalletRecord => {
      const existing = this.database
        .prepare(
          `SELECT * FROM sponsor_wallets WHERE network = ? AND org_id = ? AND status = 'ACTIVE'`,
        )
        .get(params.network, params.orgId) as SponsorWalletRow | undefined;

      if (existing) {
        return rowToSponsorWallet(existing);
      }

      this.ensureOrganizationSync(params.orgId);

      const nextRow = this.database
        .prepare(
          `SELECT COALESCE(MAX(account_index), 0) + 1 AS next_index
           FROM sponsor_wallets
           WHERE network = ? AND root_ref = ?`,
        )
        .get(params.network, params.rootRef) as { next_index: number };

      const accountIndex = Math.max(1, nextRow.next_index);
      const derived = params.deriveFn(accountIndex);
      const now = new Date().toISOString();

      this.database
        .prepare(
          `INSERT INTO sponsor_wallets (
            org_id, network, root_ref, account_index, sponsor_address, sponsor_pkh,
            derivation_path, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        )
        .run(
          params.orgId,
          params.network,
          params.rootRef,
          accountIndex,
          derived.sponsorAddress,
          derived.sponsorPkh,
          derived.derivationPath ?? null,
          now,
          now,
        );

      const inserted = this.database
        .prepare(`SELECT * FROM sponsor_wallets WHERE network = ? AND org_id = ?`)
        .get(params.network, params.orgId) as SponsorWalletRow;

      return rowToSponsorWallet(inserted);
    });

    return txn.immediate();
  }

  async createTopUpIdempotent(
    input: CreateTopUpInput,
  ): Promise<Result<{ topup: TopUpRecord; created: boolean }>> {
    const txn = this.database.transaction(
      (): Result<{ topup: TopUpRecord; created: boolean }> => {
        const existing = this.database
          .prepare(`SELECT * FROM topups WHERE topup_id = ?`)
          .get(input.topupId) as TopUpRow | undefined;

        if (existing) {
          if (
            existing.actor_id !== input.actorId ||
            existing.request_hash !== input.requestHash ||
            existing.org_id !== input.orgId ||
            existing.network !== input.network
          ) {
            return errCode(
              ErrorCodes.IDEMPOTENCY_CONFLICT,
              `TopUp "${input.topupId}" already exists with a different actor, org, network, or request payload.`,
            );
          }

          return ok({
            topup: rowToTopUp(existing),
            created: false,
          });
        }

        this.ensureOrganizationSync(input.orgId);

        const now = new Date().toISOString();
        const createdAt = input.createdAt ?? now;
        const updatedAt = input.updatedAt ?? createdAt;
        const state = input.state ?? 'CREATED';

        this.database
          .prepare(
            `INSERT INTO topups (
              topup_id, org_id, network, actor_id, request_hash, sponsor_address,
              from_address, amount, state, tx_hash, fee, prepared_tx_cbor,
              error_json, created_at, updated_at
            ) VALUES (
              @topup_id, @org_id, @network, @actor_id, @request_hash, @sponsor_address,
              @from_address, @amount, @state, @tx_hash, @fee, @prepared_tx_cbor,
              @error_json, @created_at, @updated_at
            )`,
          )
          .run({
            topup_id: input.topupId,
            org_id: input.orgId,
            network: input.network,
            actor_id: input.actorId,
            request_hash: input.requestHash,
            sponsor_address: input.sponsorAddress,
            from_address: input.fromAddress ?? null,
            amount: input.amount,
            state,
            tx_hash: input.txHash ?? null,
            fee: input.fee ?? null,
            prepared_tx_cbor: input.preparedTxCbor ?? null,
            error_json: null,
            created_at: createdAt,
            updated_at: updatedAt,
          });

        const inserted = this.database
          .prepare(`SELECT * FROM topups WHERE topup_id = ?`)
          .get(input.topupId) as TopUpRow;

        return ok({ topup: rowToTopUp(inserted), created: true });
      },
    );

    return txn();
  }

  async updateTopUpState(
    topupId: string,
    patch: TopUpStatePatch,
  ): Promise<Result<TopUpRecord>> {
    const txn = this.database.transaction((): Result<TopUpRecord> => {
      const existing = this.database
        .prepare(`SELECT * FROM topups WHERE topup_id = ?`)
        .get(topupId) as TopUpRow | undefined;

      if (!existing) {
        return errCode(
          ErrorCodes.VALIDATION_ERROR,
          `TopUp "${topupId}" not found.`,
        );
      }

      if (existing.state === 'CONFIRMED' && patch.state && patch.state !== 'CONFIRMED') {
        // Concurrent readback may arrive after another observer has already finalized.
        if (patch.state === 'UNKNOWN' && patch.txHash === existing.tx_hash) return ok(rowToTopUp(existing));
        return errCode(ErrorCodes.POLICY_VIOLATION, 'A confirmed top-up cannot regress');
      }
      if (existing.tx_hash && patch.txHash && existing.tx_hash !== patch.txHash) {
        return errCode(
          ErrorCodes.POLICY_VIOLATION,
          `TopUp "${topupId}" cannot change the recorded transaction hash.`,
        );
      }

      const updatedAt = patch.updatedAt ?? new Date().toISOString();

      this.database
        .prepare(
          `UPDATE topups SET
            state = COALESCE(@state, state),
            tx_hash = COALESCE(@tx_hash, tx_hash),
            fee = COALESCE(@fee, fee),
            prepared_tx_cbor = COALESCE(@prepared_tx_cbor, prepared_tx_cbor),
            error_json = CASE WHEN @state='CONFIRMED' THEN NULL ELSE COALESCE(@error_json, error_json) END,
            updated_at = @updated_at
          WHERE topup_id = @topup_id`,
        )
        .run({
          topup_id: topupId,
          state: patch.state ?? null,
          tx_hash: patch.txHash ?? null,
          fee: patch.fee ?? null,
          prepared_tx_cbor: patch.preparedTxCbor ?? null,
          error_json:
            patch.error !== undefined ? JSON.stringify(patch.error) : null,
          updated_at: updatedAt,
        });

      const updated = this.database
        .prepare(`SELECT * FROM topups WHERE topup_id = ?`)
        .get(topupId) as TopUpRow;

      return ok(rowToTopUp(updated));
    });

    return txn();
  }

  async listTopUps(orgId: string, network: Network): Promise<TopUpRecord[]> {
    const rows = this.database
      .prepare(
        `SELECT * FROM topups
         WHERE org_id = ? AND network = ?
         ORDER BY created_at DESC, topup_id ASC`,
      )
      .all(orgId, network) as TopUpRow[];

    return rows.map(rowToTopUp);
  }

  async listAllTopUps(network: Network, limit = 100): Promise<TopUpRecord[]> {
    const rows = this.database
      .prepare(
        `SELECT * FROM topups
         WHERE network = ?
         ORDER BY created_at DESC, topup_id ASC
         LIMIT ?`,
      )
      .all(network, limit) as TopUpRow[];

    return rows.map(rowToTopUp);
  }

  async recordFee(
    input: RecordFeeInput,
  ): Promise<{ fee: FeeRecord; created: boolean }> {
    return this.insertFee(input);
  }

  private insertFee(input: RecordFeeInput): { fee: FeeRecord; created: boolean } {
    const txn = this.database.transaction(
      (): { fee: FeeRecord; created: boolean } => {
        const existing = this.database
          .prepare(
            `SELECT * FROM fee_records
             WHERE network = ? AND tx_hash = ? AND cost_type = ?`,
          )
          .get(input.network, input.txHash, input.costType) as
          | FeeRecordRow
          | undefined;

        if (existing) {
          return { fee: rowToFeeRecord(existing), created: false };
        }

        this.ensureOrganizationSync(input.orgId);

        const recordedAt = input.recordedAt ?? new Date().toISOString();

        this.database
          .prepare(
            `INSERT INTO fee_records (
              org_id, network, tx_hash, cost_type, amount,
              operation_id, mission_id, sponsor_address, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.orgId,
            input.network,
            input.txHash,
            input.costType,
            input.amount,
            input.operationId ?? null,
            input.missionId ?? null,
            input.sponsorAddress ?? null,
            recordedAt,
          );

        const inserted = this.database
          .prepare(
            `SELECT * FROM fee_records
             WHERE network = ? AND tx_hash = ? AND cost_type = ?`,
          )
          .get(input.network, input.txHash, input.costType) as FeeRecordRow;

        return { fee: rowToFeeRecord(inserted), created: true };
      },
    );

    return txn();
  }

  async listFees(orgId: string, network: Network): Promise<FeeRecord[]> {
    const rows = this.database
      .prepare(
        `SELECT * FROM fee_records
         WHERE org_id = ? AND network = ?
         ORDER BY recorded_at DESC, id DESC`,
      )
      .all(orgId, network) as FeeRecordRow[];

    return rows.map(rowToFeeRecord);
  }

  async getTotalFeesPaid(orgId: string, network: Network): Promise<Lovelace> {
    const rows = this.database
      .prepare(
        `SELECT amount FROM fee_records WHERE org_id = ? AND network = ?`,
      )
      .all(orgId, network) as Array<{ amount: string }>;

    let total = 0n;
    for (const row of rows) {
      total += BigInt(row.amount);
    }

    return total.toString();
  }

  getRuntimeConfigValue(key: string): string | undefined {
    const row = this.database
      .prepare(`SELECT value FROM runtime_config WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  listRuntimeConfig(): Array<{
    key: string;
    value: string;
    description: string;
    updatedAt: string;
  }> {
    const rows = this.database
      .prepare(
        `SELECT key, value, description, updated_at FROM runtime_config ORDER BY key ASC`,
      )
      .all() as Array<{
      key: string;
      value: string;
      description: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      key: r.key,
      value: r.value,
      description: r.description,
      updatedAt: r.updated_at,
    }));
  }

  setRuntimeConfigValue(
    key: string,
    value: string,
    description?: string,
  ): { key: string; value: string; description: string; updatedAt: string } {
    const now = new Date().toISOString();
    const existing = this.database
      .prepare(`SELECT description FROM runtime_config WHERE key = ?`)
      .get(key) as { description: string } | undefined;
    const desc = description ?? existing?.description ?? 'Custom runtime setting';

    this.database
      .prepare(
        `INSERT INTO runtime_config (key, value, description, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           description = excluded.description,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, desc, now);

    return { key, value, description: desc, updatedAt: now };
  }

  getAgent(agentId: string): AgentRecord | null {
    const row = this.database
      .prepare(`SELECT agent_id, org_id, key_hash, address, root_ref, account_index, created_at FROM agents WHERE agent_id = ?`)
      .get(agentId) as AgentRow | undefined;
    return row ? rowToAgent(row) : null;
  }

  listAgents(orgId?: string): AgentRecord[] {
    const rows = (
      orgId
        ? this.database
            .prepare(
              `SELECT agent_id, org_id, key_hash, address, root_ref, account_index, created_at FROM agents
               WHERE org_id = ? ORDER BY agent_id ASC`,
            )
            .all(orgId)
        : this.database
            .prepare(
              `SELECT agent_id, org_id, key_hash, address, root_ref, account_index, created_at FROM agents ORDER BY agent_id ASC`,
            )
            .all()
    ) as AgentRow[];
    return rows.map(rowToAgent);
  }

  ensureAgent(
    agentId: string,
    deriveFn: () => { keyHash: string; address: string },
    orgId?: string,
  ): AgentRecord {
    const existing = this.getAgent(agentId);
    if (existing) return existing;

    const derived = deriveFn();
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT OR IGNORE INTO agents (agent_id, org_id, key_hash, address, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(agentId, orgId ?? null, derived.keyHash, derived.address, now);

    return this.getAgent(agentId)!;
  }

  /**
   * Create a custodial HD agent of an organization, allocating the next account index of
   * `rootRef` atomically (indexes are never reused). Returns null if the agentId exists.
   */
  createHdAgent(params: {
    agentId: string;
    orgId: string;
    rootRef: string;
    deriveFn: (accountIndex: number) => { keyHash: string; address: string };
  }): AgentRecord | null {
    const txn = this.database.transaction((): AgentRecord | null => {
      if (this.getAgent(params.agentId)) return null;
      const nextRow = this.database
        .prepare(
          `SELECT COALESCE(MAX(account_index), 0) + 1 AS next_index FROM agents WHERE root_ref = ?`,
        )
        .get(params.rootRef) as { next_index: number };
      const accountIndex = Math.max(1, nextRow.next_index);
      const derived = params.deriveFn(accountIndex);
      this.database
        .prepare(
          `INSERT INTO agents (agent_id, org_id, key_hash, address, root_ref, account_index, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.agentId,
          params.orgId,
          derived.keyHash,
          derived.address,
          params.rootRef,
          accountIndex,
          new Date().toISOString(),
        );
      return this.getAgent(params.agentId);
    });
    return txn.immediate();
  }

  // ---------------------------------------------------------------------------
  // Custodial key roots (ADR-001 / AL-03).
  // Stored encrypted when a cipher is configured (key outside the database); plaintext rows from
  // earlier installations are migrated in place on first read. Never logged, never returned by
  // the API: only this class and the keyring see a mnemonic.
  // ---------------------------------------------------------------------------

  /** Decrypt a stored value, failing closed when it is encrypted and no key is configured. */
  private decodeKeyRoot(network: Network, rootRef: string, stored: string): string {
    if (!isEncryptedKeyRoot(stored)) {
      return stored;
    }
    if (!this.keyRootCipher) {
      throw keyRootCipherRequired(network, rootRef);
    }
    return this.keyRootCipher.decrypt(network, rootRef, stored);
  }

  private encodeKeyRoot(network: Network, rootRef: string, mnemonic: string): string {
    return this.keyRootCipher
      ? this.keyRootCipher.encrypt(network, rootRef, mnemonic)
      : mnemonic;
  }

  /**
   * Return the mnemonic of a root, creating it with `generate` the first time (atomic).
   * A plaintext row found while a cipher is configured is re-written encrypted (AL-03 migration).
   */
  ensureKeyRoot(network: Network, rootRef: string, generate: () => string): string {
    const txn = this.database.transaction((): string => {
      const row = this.database
        .prepare(`SELECT mnemonic FROM key_roots WHERE network = ? AND root_ref = ?`)
        .get(network, rootRef) as { mnemonic: string } | undefined;
      if (row) {
        const plain = this.decodeKeyRoot(network, rootRef, row.mnemonic);
        if (this.keyRootCipher && !isEncryptedKeyRoot(row.mnemonic)) {
          this.database
            .prepare(`UPDATE key_roots SET mnemonic = ? WHERE network = ? AND root_ref = ?`)
            .run(this.encodeKeyRoot(network, rootRef, plain), network, rootRef);
        }
        return plain;
      }
      const mnemonic = generate();
      this.database
        .prepare(
          `INSERT INTO key_roots (network, root_ref, mnemonic, created_at) VALUES (?, ?, ?, ?)`,
        )
        .run(
          network,
          rootRef,
          this.encodeKeyRoot(network, rootRef, mnemonic),
          new Date().toISOString(),
        );
      return mnemonic;
    });
    return txn.immediate();
  }

  /** Store an existing seed (e.g. an imported wallet) as a root; refuses to overwrite a different one. */
  importKeyRoot(network: Network, rootRef: string, mnemonic: string): void {
    const normalized = mnemonic.trim().split(/\s+/).join(' ');
    const existing = this.getKeyRoot(network, rootRef);
    if (existing !== null) {
      if (!sameSecret(existing, normalized)) {
        throw new Error(`Key root '${rootRef}' already exists with a different seed`);
      }
      return;
    }
    this.database
      .prepare(`INSERT INTO key_roots (network, root_ref, mnemonic, created_at) VALUES (?, ?, ?, ?)`)
      .run(
        network,
        rootRef,
        this.encodeKeyRoot(network, rootRef, normalized),
        new Date().toISOString(),
      );
  }

  /**
   * AL-03 migration: encrypt every plaintext root in place, idempotently. Returns counts only,
   * never seeds. A no-op when no cipher is configured.
   */
  migrateKeyRootsToEncrypted(network?: Network): { encrypted: number; alreadyEncrypted: number } {
    if (!this.keyRootCipher) {
      return { encrypted: 0, alreadyEncrypted: 0 };
    }
    const rows = (
      network
        ? (this.database
            .prepare(`SELECT network, root_ref, mnemonic FROM key_roots WHERE network = ?`)
            .all(network) as Array<{ network: string; root_ref: string; mnemonic: string }>)
        : (this.database
            .prepare(`SELECT network, root_ref, mnemonic FROM key_roots`)
            .all() as Array<{ network: string; root_ref: string; mnemonic: string }>)
    );
    let encrypted = 0;
    let alreadyEncrypted = 0;
    const update = this.database.prepare(
      `UPDATE key_roots SET mnemonic = ? WHERE network = ? AND root_ref = ?`,
    );
    const txn = this.database.transaction(() => {
      for (const row of rows) {
        if (isEncryptedKeyRoot(row.mnemonic)) {
          alreadyEncrypted += 1;
          continue;
        }
        const net = row.network as Network;
        update.run(
          this.encodeKeyRoot(net, row.root_ref, row.mnemonic),
          row.network,
          row.root_ref,
        );
        encrypted += 1;
      }
    });
    txn.immediate();
    return { encrypted, alreadyEncrypted };
  }

  /** Inventory of custody roots for a network: references and protection state, never seeds. */
  keyRootStatus(network: Network): {
    rootRefs: string[];
    encrypted: number;
    plaintext: number;
  } {
    const rows = this.database
      .prepare(`SELECT root_ref, mnemonic FROM key_roots WHERE network = ? ORDER BY root_ref`)
      .all(network) as Array<{ root_ref: string; mnemonic: string }>;
    return {
      rootRefs: rows.map((r) => r.root_ref),
      encrypted: rows.filter((r) => isEncryptedKeyRoot(r.mnemonic)).length,
      plaintext: rows.filter((r) => !isEncryptedKeyRoot(r.mnemonic)).length,
    };
  }

  /** AL-03: tighten the permissions of the database file (and WAL/SHM) to 0600. */
  enforceSecretPermissions(dbPath: string): void {
    enforceSecretFilePermissions(dbPath);
  }

  /** Register (idempotently) a real wallet that belongs to Agent-Leash itself. */
  upsertHouseWallet(w: Omit<HouseWalletRecord, 'createdAt'>): HouseWalletRecord {
    this.database
      .prepare(
        `INSERT INTO house_wallets (network, wallet_id, role, root_ref, account_index, address_kind,
           derivation_path, address, key_hash, description, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, wallet_id) DO UPDATE SET
           role = excluded.role, description = excluded.description`,
      )
      .run(
        w.network,
        w.walletId,
        w.role,
        w.rootRef,
        w.accountIndex,
        w.addressKind,
        w.derivationPath,
        w.address,
        w.keyHash,
        w.description ?? null,
        new Date().toISOString(),
      );
    const row = this.getHouseWallet(w.network, w.walletId);
    if (!row || row.address !== w.address) {
      throw new Error(`House wallet '${w.walletId}' is already registered with another address`);
    }
    return row;
  }

  getHouseWallet(network: Network, walletId: string): HouseWalletRecord | null {
    const r = this.database
      .prepare(`SELECT * FROM house_wallets WHERE network = ? AND wallet_id = ?`)
      .get(network, walletId) as Record<string, unknown> | undefined;
    return r ? rowToHouseWallet(r) : null;
  }

  listHouseWallets(network: Network): HouseWalletRecord[] {
    return (
      this.database
        .prepare(`SELECT * FROM house_wallets WHERE network = ? ORDER BY created_at`)
        .all(network) as Record<string, unknown>[]
    ).map(rowToHouseWallet);
  }

  /** Every real wallet (seed in key_roots) with its holder. Never returns seeds. */
  listCustodyWallets(network: Network): CustodyWalletRecord[] {
    const activeMissions = this.database
      .prepare(
        `SELECT id, name, status, agent_pkh, agent_id
         FROM missions
         WHERE status = 'ACTIVE'
         ORDER BY observed_at DESC`,
      )
      .all() as Array<{
      id: string;
      name: string | null;
      status: string;
      agent_pkh: string;
      agent_id: string | null;
    }>;

    const byPkh = new Map<string, Array<{ id: string; name: string | null; status: string }>>();
    const byAgentId = new Map<string, Array<{ id: string; name: string | null; status: string }>>();
    for (const m of activeMissions) {
      byPkh.set(m.agent_pkh, [...(byPkh.get(m.agent_pkh) ?? []), m]);
      if (m.agent_id) {
        byAgentId.set(m.agent_id, [...(byAgentId.get(m.agent_id) ?? []), m]);
      }
    }

    return (
      this.database
        .prepare(`SELECT * FROM custody_wallets WHERE network = ? ORDER BY holder, org_id, role, created_at`)
        .all(network) as Record<string, unknown>[]
    ).map((r) => {
      const role = r.role as string;
      const walletRef = r.wallet_ref as string;
      const keyHash = r.key_hash as string;
      const matched =
        role === 'agent' ? (byPkh.get(keyHash) ?? byAgentId.get(walletRef) ?? []) : [];
      const missionNames = Array.from(
        new Set(matched.map((m) => m.name || m.id)),
      );
      return {
        network: r.network as Network,
        holder: r.holder as 'agent-leash' | 'client',
        orgId: (r.org_id as string | null) ?? null,
        role,
        walletRef,
        rootRef: r.root_ref as string,
        accountIndex: Number(r.account_index),
        derivationPath: r.derivation_path as string,
        addressKind: r.address_kind as 'enterprise' | 'base',
        address: r.address as string,
        keyHash,
        createdAt: r.created_at as string,
        ...(role === 'agent'
          ? {
              missionId: matched[0]?.id ?? null,
              missionName: missionNames.length > 0 ? missionNames.join(', ') : null,
              missionStatus: matched[0]?.status ?? null,
            }
          : {}),
      };
    });
  }

  getKeyRoot(network: Network, rootRef: string): string | null {
    const row = this.database
      .prepare(`SELECT mnemonic FROM key_roots WHERE network = ? AND root_ref = ?`)
      .get(network, rootRef) as { mnemonic: string } | undefined;
    if (!row) return null;
    return this.decodeKeyRoot(network, rootRef, row.mnemonic);
  }

  // ---------------------------------------------------------------------------
  // Organizations (clients): lifecycle, custodial treasury, credentials (ADR-001/002)
  // ---------------------------------------------------------------------------

  getOrganization(orgId: string): OrganizationRecord | null {
    const row = this.database
      .prepare(`SELECT * FROM organizations WHERE org_id = ?`)
      .get(orgId) as OrganizationRow | undefined;
    return row ? rowToOrganization(row) : null;
  }

  listOrganizations(options: { includeArchived?: boolean } = {}): OrganizationRecord[] {
    const rows = this.database
      .prepare(
        options.includeArchived
          ? `SELECT * FROM organizations ORDER BY created_at ASC, org_id ASC`
          : `SELECT * FROM organizations WHERE status = 'ACTIVE' ORDER BY created_at ASC, org_id ASC`,
      )
      .all() as OrganizationRow[];
    return rows.map(rowToOrganization);
  }

  /** Create a new organization. Returns null when the orgId already exists (active or archived). */
  createOrganization(orgId: string, name?: string): OrganizationRecord | null {
    const now = new Date().toISOString();
    const info = this.database
      .prepare(
        `INSERT OR IGNORE INTO organizations (org_id, name, status, created_at, updated_at)
         VALUES (?, ?, 'ACTIVE', ?, ?)`,
      )
      .run(orgId, name ?? null, now, now);
    return info.changes === 1 ? this.getOrganization(orgId) : null;
  }

  /**
   * Archive (soft-delete) an organization and revoke all of its credentials in one transaction.
   * Wallet rows and account indexes are kept so funds remain recoverable and indexes are never reused.
   */
  archiveOrganization(orgId: string): OrganizationRecord | null {
    const txn = this.database.transaction((): OrganizationRecord | null => {
      const now = new Date().toISOString();
      const info = this.database
        .prepare(
          `UPDATE organizations SET status = 'ARCHIVED', archived_at = ?, updated_at = ?
           WHERE org_id = ? AND status = 'ACTIVE'`,
        )
        .run(now, now, orgId);
      if (info.changes === 1) {
        this.database
          .prepare(
            `UPDATE api_credentials SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL`,
          )
          .run(now, orgId);
      }
      return this.getOrganization(orgId);
    });
    return txn.immediate();
  }

  getTreasuryWallet(orgId: string, network: Network): TreasuryWalletRecord | null {
    const row = this.database
      .prepare(`SELECT * FROM treasury_wallets WHERE network = ? AND org_id = ?`)
      .get(network, orgId) as TreasuryWalletRow | undefined;
    return row ? rowToTreasuryWallet(row) : null;
  }

  /**
   * Idempotently derive the organization's custodial Treasury (once per org and network) and
   * link it as the owner wallet used by CreateRoot/Close (`owner_wallets`).
   */
  ensureTreasuryWallet(params: {
    orgId: string;
    network: Network;
    rootRef: string;
    deriveFn: (accountIndex: number) => DerivedTreasuryWallet;
  }): TreasuryWalletRecord {
    const txn = this.database.transaction((): TreasuryWalletRecord => {
      const existing = this.getTreasuryWallet(params.orgId, params.network);
      if (existing) return existing;

      this.ensureOrganizationSync(params.orgId);
      const nextRow = this.database
        .prepare(
          `SELECT COALESCE(MAX(account_index), 0) + 1 AS next_index
           FROM treasury_wallets WHERE network = ? AND root_ref = ?`,
        )
        .get(params.network, params.rootRef) as { next_index: number };
      const accountIndex = Math.max(1, nextRow.next_index);
      const derived = params.deriveFn(accountIndex);
      const now = new Date().toISOString();

      this.database
        .prepare(
          `INSERT INTO treasury_wallets (
            org_id, network, root_ref, account_index, treasury_address, treasury_pkh,
            derivation_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.orgId,
          params.network,
          params.rootRef,
          accountIndex,
          derived.treasuryAddress,
          derived.treasuryPkh,
          derived.derivationPath ?? null,
          now,
        );
      this.database
        .prepare(
          `INSERT INTO owner_wallets (org_id, network, owner_pkh, return_address, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(network, org_id) DO UPDATE SET
             owner_pkh = excluded.owner_pkh,
             return_address = excluded.return_address,
             updated_at = excluded.updated_at`,
        )
        .run(params.orgId, params.network, derived.treasuryPkh, derived.treasuryAddress, now, now);

      return this.getTreasuryWallet(params.orgId, params.network)!;
    });
    return txn.immediate();
  }

  listClientTreasuries(network: Network): ClientTreasuryRecord[] {
    const rows = this.database
      .prepare(`SELECT * FROM owner_wallets WHERE network = ?`)
      .all(network) as OwnerWalletRow[];
    return rows.map(rowToClientTreasury);
  }

  /** Return true when `missionId` equals `ancestorId` or descends from it via `parent_id`. */
  isMissionDescendant(ancestorId: MissionId, missionId: MissionId): boolean {
    if (ancestorId === missionId) return true;
    const stmt = this.database.prepare(`SELECT parent_id FROM missions WHERE id = ?`);
    let current: string | null = missionId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const row = stmt.get(current) as { parent_id: string | null } | undefined;
      if (!row || !row.parent_id) return false;
      if (row.parent_id === ancestorId) return true;
      current = row.parent_id;
    }
    return false;
  }

  /** Strictly resolve which organization a mission belongs to from its Treasury/Sponsor addresses. */
  /**
   * AL-05 (defence in depth): resolve the owning organization of a mission from its datum
   * addresses, **failing closed** on any inconsistency instead of returning the first match.
   *
   * Returns `null` when the Treasury side and the Sponsor side point at different organizations,
   * or when either side matches more than one organization. A caller that gets `null` must not
   * assume ownership.
   */
  findOrgIdForMission(
    network: Network,
    ownerReturnAddress: Address,
    sponsorAddress: Address,
  ): string | null {
    const treasuryOrgs = new Set(
      (
        this.database
          .prepare(
            `SELECT org_id FROM treasury_wallets WHERE network = ? AND treasury_address = ?
             UNION
             SELECT org_id FROM owner_wallets WHERE network = ? AND return_address = ?`,
          )
          .all(network, ownerReturnAddress, network, ownerReturnAddress) as Array<{
          org_id: string;
        }>
      ).map((r) => r.org_id),
    );
    const sponsorOrgs = new Set(
      (
        this.database
          .prepare(`SELECT org_id FROM sponsor_wallets WHERE network = ? AND sponsor_address = ?`)
          .all(network, sponsorAddress) as Array<{ org_id: string }>
      ).map((r) => r.org_id),
    );

    // Ambiguous on either side: two clients cannot share a Treasury or a Sponsor address.
    if (treasuryOrgs.size > 1 || sponsorOrgs.size > 1) {
      return null;
    }
    const treasuryOrg = treasuryOrgs.values().next().value ?? null;
    const sponsorOrg = sponsorOrgs.values().next().value ?? null;

    if (treasuryOrg && sponsorOrg) {
      // Both wallets registered: they must belong to the same client.
      return treasuryOrg === sponsorOrg ? treasuryOrg : null;
    }
    return treasuryOrg ?? sponsorOrg ?? null;
  }

  /**
   * Store a new credential (hash only) and revoke the previous active one for the same
   * (org, kind, agent, mission): at most one active client key per org, one token per mission,
   * and one token per legacy agent.
   */
  issueCredential(params: {
    credentialId: string;
    orgId: string;
    kind: CredentialKind;
    agentId?: string;
    missionId?: string;
    tokenHash: string;
    tokenPrefix: string;
    expiresAt?: string;
  }): CredentialRecord {
    const txn = this.database.transaction((): CredentialRecord => {
      const now = new Date().toISOString();
      this.database
        .prepare(
          `UPDATE api_credentials SET revoked_at = ?
           WHERE org_id = ? AND kind = ?
             AND COALESCE(agent_id, '') = ?
             AND COALESCE(mission_id, '') = ?
             AND revoked_at IS NULL`,
        )
        .run(now, params.orgId, params.kind, params.agentId ?? '', params.missionId ?? '');
      this.database
        .prepare(
          `INSERT INTO api_credentials (
            credential_id, org_id, kind, agent_id, mission_id,
            token_hash, token_prefix, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.credentialId,
          params.orgId,
          params.kind,
          params.agentId ?? null,
          params.missionId ?? null,
          params.tokenHash,
          params.tokenPrefix,
          now,
          params.expiresAt ?? null,
        );
      const row = this.database
        .prepare(`SELECT * FROM api_credentials WHERE credential_id = ?`)
        .get(params.credentialId) as CredentialRow;
      return rowToCredential(row);
    });
    return txn.immediate();
  }

  /** Revoke all active mission credentials for a given mission (on manual revoke or Close). */
  revokeMissionCredentials(orgId: string, missionId: string): number {
    const now = new Date().toISOString();
    const info = this.database
      .prepare(
        `UPDATE api_credentials SET revoked_at = ?
         WHERE org_id = ? AND kind = 'mission' AND mission_id = ? AND revoked_at IS NULL`,
      )
      .run(now, orgId, missionId);
    return info.changes;
  }

  /** Return the active (non-revoked, non-expired) mission credential metadata, if any. */
  getActiveMissionCredential(missionId: string): CredentialRecord | null {
    const row = this.database
      .prepare(
        `SELECT * FROM api_credentials
         WHERE kind = 'mission' AND mission_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(missionId) as CredentialRow | undefined;
    if (!row) return null;
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;
    return rowToCredential(row);
  }

  /** Look up an active (non-revoked) credential by token hash. */
  findActiveCredentialByHash(tokenHash: string): CredentialRecord | null {
    const row = this.database
      .prepare(`SELECT * FROM api_credentials WHERE token_hash = ? AND revoked_at IS NULL`)
      .get(tokenHash) as CredentialRow | undefined;
    return row ? rowToCredential(row) : null;
  }

  listCredentials(orgId: string): CredentialRecord[] {
    const rows = this.database
      .prepare(`SELECT * FROM api_credentials WHERE org_id = ? ORDER BY created_at DESC`)
      .all(orgId) as CredentialRow[];
    return rows.map(rowToCredential);
  }

  // -------------------------------------------------------------------------
  // Providers (ABM de proveedores: nombre, descripción, wallet relacionada)
  // -------------------------------------------------------------------------

  listProviders(): ProviderRecord[] {
    const rows = this.database
      .prepare(`SELECT * FROM providers ORDER BY LOWER(name) ASC, created_at ASC`)
      .all() as ProviderRow[];
    return rows.map(rowToProvider);
  }

  getProvider(providerId: string): ProviderRecord | null {
    const row = this.database
      .prepare(`SELECT * FROM providers WHERE provider_id = ?`)
      .get(providerId) as ProviderRow | undefined;
    return row ? rowToProvider(row) : null;
  }

  createProvider(input: {
    providerId?: string;
    name: string;
    description: string;
    walletAddress: Address;
    serviceUrl?: string | null;
    category?: string | null;
  }): ProviderRecord {
    const providerId = input.providerId ?? randomUUID();
    const serviceUrl = input.serviceUrl?.trim() || null;
    const category = input.category?.trim() || null;
    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO providers (provider_id, name, description, wallet_address, service_url, category, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(providerId, input.name, input.description, input.walletAddress, serviceUrl, category, now, now);
    return {
      providerId,
      name: input.name,
      description: input.description,
      walletAddress: input.walletAddress,
      ...(serviceUrl ? { serviceUrl } : {}),
      ...(category ? { category } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  updateProvider(
    providerId: string,
    patch: {
      name?: string;
      description?: string;
      walletAddress?: Address;
      serviceUrl?: string | null;
      category?: string | null;
    },
  ): ProviderRecord | null {
    const existing = this.getProvider(providerId);
    if (!existing) return null;
    const nextName = patch.name ?? existing.name;
    const nextDescription = patch.description ?? existing.description;
    const nextWalletAddress = patch.walletAddress ?? existing.walletAddress;
    const nextServiceUrl =
      patch.serviceUrl !== undefined ? patch.serviceUrl?.trim() || null : (existing.serviceUrl ?? null);
    const nextCategory =
      patch.category !== undefined ? patch.category?.trim() || null : (existing.category ?? null);
    const now = new Date().toISOString();
    this.database
      .prepare(
        `UPDATE providers
         SET name = ?, description = ?, wallet_address = ?, service_url = ?, category = ?, updated_at = ?
         WHERE provider_id = ?`,
      )
      .run(nextName, nextDescription, nextWalletAddress, nextServiceUrl, nextCategory, now, providerId);
    return {
      providerId,
      name: nextName,
      description: nextDescription,
      walletAddress: nextWalletAddress,
      ...(nextServiceUrl ? { serviceUrl: nextServiceUrl } : {}),
      ...(nextCategory ? { category: nextCategory } : {}),
      createdAt: existing.createdAt,
      updatedAt: now,
    };
  }

  deleteProvider(providerId: string): boolean {
    const info = this.database
      .prepare(`DELETE FROM providers WHERE provider_id = ?`)
      .run(providerId);
    return info.changes > 0;
  }

  // ------------------------------------------------------------------ Durable close cascades (AL-10)

  private mapNodePhaseToStatus(phase: CascadeNodePhase): CascadeNodeProgress['status'] {
    switch (phase) {
      case 'CONFIRMED':
        return 'CONFIRMED';
      case 'FAILED':
        return 'FAILED';
      case 'NEEDS_REVIEW':
      case 'WAITING_INPUTS':
      case 'SIGNED':
      case 'SUBMITTING':
      case 'VERIFYING':
        return 'UNKNOWN';
      default:
        return 'PENDING';
    }
  }

  private buildCascadeProgressSync(cascadeId: string): {
    cascade: CloseCascadeRecord;
    nodes: CloseCascadeNodeRecord[];
    progress: CascadeProgress;
  } | null {
    const cRow = this.database
      .prepare(`SELECT * FROM close_cascades WHERE cascade_id = ?`)
      .get(cascadeId) as CloseCascadeRow | undefined;
    if (!cRow) return null;

    const nRows = this.database
      .prepare(
        `SELECT * FROM close_cascade_nodes WHERE cascade_id = ? ORDER BY node_order ASC`,
      )
      .all(cascadeId) as CloseCascadeNodeRow[];

    const nodes = nRows.map(rowToCloseCascadeNode);
    const progressNodes: CascadeNodeProgress[] = nodes.map((n) => ({
      missionId: n.missionId,
      depth: n.depth,
      parentId: n.parentId,
      operationId: n.nodeOperationId,
      status: this.mapNodePhaseToStatus(n.phase),
      phase: n.phase,
      ...(n.txHash ? { txHash: n.txHash } : {}),
      ...(n.returnedLovelace ? { returnedLovelace: n.returnedLovelace } : {}),
      ...(n.feeLovelace ? { feeLovelace: n.feeLovelace } : {}),
      ...(n.lastReason ? { reason: n.lastReason } : {}),
      ...(n.attemptCount > 0 ? { attemptCount: n.attemptCount } : {}),
      ...(n.nextCheckAt ? { nextCheckAt: n.nextCheckAt } : {}),
    }));

    const completedNodes = nodes.filter((n) => n.phase === 'CONFIRMED').length;
    const blockingNode = nodes.find((n) => n.phase !== 'CONFIRMED');
    const cascade = rowToCloseCascade(cRow);

    const progress: CascadeProgress = {
      cascadeId: cascade.cascadeId,
      targetMissionId: cascade.targetMissionId,
      phase: cascade.phase,
      totalNodes: nodes.length,
      completedNodes,
      pendingNodes: nodes.length - completedNodes,
      ...(blockingNode ? { blockingMissionId: blockingNode.missionId } : {}),
      ...(blockingNode?.txHash ? { blockingTxHash: blockingNode.txHash } : {}),
      ...(cascade.lastReason ? { lastReason: cascade.lastReason } : {}),
      ...(cascade.nextCheckAt ? { nextCheckAt: cascade.nextCheckAt } : {}),
      nodes: progressNodes,
    };

    return { cascade, nodes, progress };
  }

  private syncLinkedOperationsSync(cascadeId: string, nowIso: string): void {
    const built = this.buildCascadeProgressSync(cascadeId);
    if (!built) return;
    const { cascade, nodes, progress } = built;

    const linkedIds = new Set<string>([cascadeId]);
    const linkRows = this.database
      .prepare(`SELECT operation_id FROM close_cascade_links WHERE cascade_id = ?`)
      .all(cascadeId) as Array<{ operation_id: string }>;
    for (const r of linkRows) linkedIds.add(r.operation_id);

    const targetNode = nodes.find((n) => n.missionId === cascade.targetMissionId);
    const childIds = nodes
      .filter((n) => n.missionId !== cascade.targetMissionId)
      .map((n) => n.missionId);

    const isConfirmed = cascade.phase === 'CONFIRMED';
    const isFailed = cascade.phase === 'FAILED';
    const isPaused = cascade.phase === 'WAITING' || cascade.phase === 'NEEDS_REVIEW';
    const blockingTxHash = progress.blockingTxHash ?? targetNode?.txHash ?? null;
    const blockingNode = progress.blockingMissionId
      ? nodes.find((n) => n.missionId === progress.blockingMissionId)
      : blockingTxHash
        ? nodes.find((n) => n.txHash === blockingTxHash) ?? targetNode
        : targetNode;
    let blockingObserved: 'CONFIRMED' | 'PENDING' | 'NOT_OBSERVED' = blockingTxHash
      ? 'PENDING'
      : 'NOT_OBSERVED';
    if (blockingNode?.nodeOperationId) {
      const blockingOpRow = this.database
        .prepare(`SELECT result_json FROM operations WHERE operation_id = ?`)
        .get(blockingNode.nodeOperationId) as { result_json: string | null } | undefined;
      if (blockingOpRow?.result_json) {
        try {
          const blockingRes = JSON.parse(blockingOpRow.result_json) as {
            reconciliation?: { observed?: 'CONFIRMED' | 'PENDING' | 'NOT_OBSERVED' };
          };
          if (blockingRes.reconciliation?.observed) {
            blockingObserved = blockingRes.reconciliation.observed;
          }
        } catch {
          // Ignore malformed JSON; fall back to default.
        }
      }
    }

    const message = isConfirmed
      ? progress.totalNodes > 1
        ? `Cascade close confirmed (${progress.completedNodes}/${progress.totalNodes} missions closed).`
        : `Mission close confirmed (${targetNode?.returnedLovelace ?? '0'} lovelace returned).`
      : isFailed
        ? `Cascade close stopped (${progress.completedNodes}/${progress.totalNodes} closed): ${cascade.lastReason ?? 'failed'}`
        : isPaused
          ? `Cascade close paused (${progress.completedNodes}/${progress.totalNodes} closed): ${cascade.lastReason ?? 'pending reconciliation'}. Reconcile pending operations before retrying.`
          : `Cascade close in progress (${progress.completedNodes}/${progress.totalNodes} closed).`;

    for (const opId of linkedIds) {
      const existing = this.database
        .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
        .get(opId) as OperationRow | undefined;
      if (!existing) continue;
      const existingResult = existing.result_json
        ? (JSON.parse(existing.result_json) as Record<string, unknown>)
        : {};
      const nextResult: Record<string, unknown> = {
        ...existingResult,
        message,
        cascade: progress,
      };
      if (isConfirmed) {
        delete nextResult.reconciliation;
        if (targetNode?.txHash && typeof nextResult.intent === 'object' && nextResult.intent) {
          nextResult.intent = {
            ...(nextResult.intent as Record<string, unknown>),
            txHash: targetNode.txHash,
          };
        }
      } else if (isPaused) {
        nextResult.reconciliation = {
          required: true,
          autoRetryBlocked: true,
          reason: cascade.lastReason ?? 'Pending verification',
          observed: blockingObserved,
          lastCheckedAt: nowIso,
        };
      }

      const nextPaymentState: PaymentState = isConfirmed
        ? 'CONFIRMED'
        : isFailed
          ? 'FAILED'
          : isPaused
            ? 'UNKNOWN'
            : existing.payment_state === 'CONFIRMED' ||
                existing.payment_state === 'SIGNED' ||
                existing.payment_state === 'SUBMITTED'
              ? existing.payment_state
              : 'CREATED';

      const nextError = isConfirmed
        ? null
        : isFailed || isPaused
          ? JSON.stringify({
              code: isFailed ? ErrorCodes.POLICY_VIOLATION : ErrorCodes.TX_STATUS_UNKNOWN,
              message: cascade.lastReason ?? message,
              retryable: isPaused,
            })
          : existing.error_json;

      const finalTxHash = isConfirmed
        ? (targetNode?.txHash ?? existing.tx_hash)
        : existing.tx_hash;

      this.database
        .prepare(
          `UPDATE operations SET
            payment_state = ?,
            child_ids_json = COALESCE(?, child_ids_json),
            tx_hash = COALESCE(?, tx_hash),
            result_json = ?,
            error_json = ?,
            updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(
          nextPaymentState,
          childIds.length > 0 ? JSON.stringify(childIds) : null,
          finalTxHash,
          JSON.stringify(nextResult),
          nextError,
          nowIso,
          opId,
        );
    }
  }

  /**
   * Create a new durable close cascade plan (from leaves up to target) or attach cleanly to an
   * already active branch plan. Enforces single active cascade per `(network, mission_id)` in DB.
   */
  createOrResumeCloseCascade(input: {
    cascadeId: string;
    orgId: string;
    network: Network;
    targetMissionId: string;
    closeMode: CloseMode;
    actorId: string;
    sponsorAddress?: Address;
    details?: OperationDetails;
    orderedNodes: MissionView[];
    requestHash: string;
  }): Result<{ cascade: CloseCascadeRecord; nodes: CloseCascadeNodeRecord[]; created: boolean; progress: CascadeProgress }> {
    const txn = this.database.transaction(() => {
      const nowIso = new Date(this.now()).toISOString();

      // 1. Exact cascadeId replay or linked operation replay.
      const linkRow = this.database
        .prepare(`SELECT cascade_id FROM close_cascade_links WHERE operation_id = ?`)
        .get(input.cascadeId) as { cascade_id: string } | undefined;
      const existingById = this.database
        .prepare(`SELECT * FROM close_cascades WHERE cascade_id = ?`)
        .get(linkRow?.cascade_id ?? input.cascadeId) as CloseCascadeRow | undefined;

      if (existingById) {
        const existingOp = this.database
          .prepare(`SELECT org_id, request_hash FROM operations WHERE operation_id = ?`)
          .get(input.cascadeId) as { org_id: string | null; request_hash: string } | undefined;
        if (existingOp) {
          if (existingOp.org_id && existingOp.org_id !== input.orgId) {
            return errCode(
              ErrorCodes.FORBIDDEN,
              `Operation "${input.cascadeId}" belongs to another organization.`,
            );
          }
          if (existingOp.request_hash !== input.requestHash) {
            return errCode(
              ErrorCodes.IDEMPOTENCY_CONFLICT,
              `Operation "${input.cascadeId}" already exists with different parameters.`,
            );
          }
        }
        const built = this.buildCascadeProgressSync(existingById.cascade_id)!;
        return ok({ ...built, created: false });
      }

      // 2. Check if targetMissionId (or any node in branch) is already in an active cascade.
      for (const node of input.orderedNodes) {
        const activeNode = this.database
          .prepare(
            `SELECT cn.cascade_id, cc.target_mission_id, cc.org_id, cc.close_mode
             FROM close_cascade_nodes cn
             JOIN close_cascades cc ON cc.cascade_id = cn.cascade_id
             WHERE cn.network = ? AND cn.mission_id = ? AND cn.phase NOT IN ('CONFIRMED', 'FAILED')`,
          )
          .get(input.network, node.id) as
          | { cascade_id: string; target_mission_id: string; org_id: string; close_mode: string }
          | undefined;

        if (activeNode) {
          if (
            activeNode.org_id !== input.orgId ||
            activeNode.target_mission_id !== input.targetMissionId ||
            activeNode.close_mode !== input.closeMode
          ) {
            return errCode(
              ErrorCodes.UTXO_LOCKED,
              `Mission '${node.id}' already belongs to active close cascade '${activeNode.cascade_id}'`,
              true,
            );
          }

          // Authorized compatible retry with a fresh UUID: link this operationId to the active cascade
          // so both IDs reflect the same progress and recovery!
          const childIds = input.orderedNodes
            .filter((n) => n.id !== input.targetMissionId)
            .map((n) => n.id);
          const idem = this.ensureOperationSync(
            input.actorId,
            {
              operationId: input.cascadeId,
              orgId: input.orgId,
              kind: 'CLOSE',
              missionId: input.targetMissionId,
              ...(childIds.length > 0 ? { childIds } : {}),
              paymentState: 'CREATED',
              serviceState: 'NOT_REQUESTED',
              ...(input.details ? { details: input.details } : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            input.requestHash,
          );
          if (!idem.ok) return idem;

          this.database
            .prepare(
              `INSERT OR IGNORE INTO close_cascade_links (operation_id, cascade_id, created_at)
               VALUES (?, ?, ?)`,
            )
            .run(input.cascadeId, activeNode.cascade_id, nowIso);
          this.syncLinkedOperationsSync(activeNode.cascade_id, nowIso);
          const built = this.buildCascadeProgressSync(activeNode.cascade_id)!;
          return ok({ ...built, created: false });
        }
      }

      // 3. Create new durable cascade plan + node rows + root operation + link.
      const childIds = input.orderedNodes
        .filter((n) => n.id !== input.targetMissionId)
        .map((n) => n.id);
      const idem = this.ensureOperationSync(
        input.actorId,
        {
          operationId: input.cascadeId,
          orgId: input.orgId,
          kind: 'CLOSE',
          missionId: input.targetMissionId,
          ...(childIds.length > 0 ? { childIds } : {}),
          paymentState: 'CREATED',
          serviceState: 'NOT_REQUESTED',
          ...(input.details ? { details: input.details } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        input.requestHash,
      );
      if (!idem.ok) return idem;

      this.database
        .prepare(
          `INSERT INTO close_cascades (
            cascade_id, org_id, network, target_mission_id, close_mode, actor_id,
            sponsor_address, phase, version, next_check_at, details_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?, ?)`,
        )
        .run(
          input.cascadeId,
          input.orgId,
          input.network,
          input.targetMissionId,
          input.closeMode,
          input.actorId,
          input.sponsorAddress ?? null,
          nowIso,
          input.details ? JSON.stringify(input.details) : null,
          nowIso,
          nowIso,
        );

      const insertNode = this.database.prepare(
        `INSERT INTO close_cascade_nodes (
          cascade_id, mission_id, network, node_order, parent_id, depth, phase,
          node_operation_id, expected_utxo_tx_hash, expected_utxo_index,
          reserved_lovelace, owner_return_address, attempt_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, 0, ?)`,
      );

      for (let i = 0; i < input.orderedNodes.length; i += 1) {
        const node = input.orderedNodes[i]!;
        const nodeOpId =
          node.id === input.targetMissionId
            ? input.cascadeId
            : `${input.cascadeId}:cascade:${node.id}`;
        insertNode.run(
          input.cascadeId,
          node.id,
          input.network,
          i,
          node.parentId,
          node.depth,
          nodeOpId,
          node.utxo?.txHash ?? null,
          node.utxo?.outputIndex ?? null,
          node.reserved,
          node.ownerReturnAddress,
          nowIso,
        );
      }

      this.database
        .prepare(
          `INSERT OR IGNORE INTO close_cascade_links (operation_id, cascade_id, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(input.cascadeId, input.cascadeId, nowIso);

      this.syncLinkedOperationsSync(input.cascadeId, nowIso);
      const built = this.buildCascadeProgressSync(input.cascadeId)!;
      return ok({ ...built, created: true });
    });

    return txn();
  }

  private ensureOperationSync(
    actorId: string,
    op: Operation & { orgId?: string; agentLabel?: string; details?: OperationDetails },
    reqHash: string,
  ): Result<{ created: boolean; operation: StoredOperation }> {
    const existing = this.database
      .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
      .get(op.operationId) as OperationRow | undefined;
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return errCode(
          ErrorCodes.IDEMPOTENCY_CONFLICT,
          `Operation "${op.operationId}" already exists with different parameters.`,
        );
      }
      return ok({ created: false, operation: rowToOperation(existing) });
    }
    if (op.orgId) this.ensureOrganizationSync(op.orgId);
    this.database
      .prepare(
        `INSERT INTO operations (
          operation_id, actor_id, org_id, agent_label, kind, request_hash,
          mission_id, child_ids_json, payment_state, service_state,
          tx_hash, fee, amount, rail, result_json, error_json, prepared_tx_cbor,
          details_json, publication_requested, publication_state,
          confirmed_fee_lovelace, metadata_verified_at, published_metadata_json,
          created_at, updated_at
        ) VALUES (
          @operation_id, @actor_id, @org_id, @agent_label, @kind, @request_hash,
          @mission_id, @child_ids_json, @payment_state, @service_state,
          @tx_hash, @fee, @amount, @rail, @result_json, @error_json, @prepared_tx_cbor,
          @details_json, @publication_requested, @publication_state,
          @confirmed_fee_lovelace, @metadata_verified_at, @published_metadata_json,
          @created_at, @updated_at
        )`,
      )
      .run({
        operation_id: op.operationId,
        actor_id: actorId,
        org_id: op.orgId ?? null,
        agent_label: op.agentLabel ?? null,
        kind: op.kind,
        request_hash: reqHash,
        mission_id: op.missionId ?? null,
        child_ids_json: op.childIds ? JSON.stringify(op.childIds) : null,
        payment_state: op.paymentState,
        service_state: op.serviceState,
        tx_hash: op.txHash ?? null,
        fee: op.fee ?? null,
        amount: op.amount ?? null,
        rail: op.rail ?? null,
        result_json: op.result ? JSON.stringify(op.result) : null,
        error_json: op.error ? JSON.stringify(op.error) : null,
        prepared_tx_cbor: null,
        details_json: op.details ? JSON.stringify(op.details) : null,
        publication_requested: op.publicationRequested ? 1 : 0,
        publication_state: op.publicationState ?? 'NOT_REQUESTED',
        confirmed_fee_lovelace: op.confirmedFeeLovelace ?? null,
        metadata_verified_at: op.metadataVerifiedAt ?? null,
        published_metadata_json: op.publishedMetadata ? JSON.stringify(op.publishedMetadata) : null,
        created_at: op.createdAt,
        updated_at: op.updatedAt,
      });
    const inserted = this.database
      .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
      .get(op.operationId) as OperationRow;
    return ok({ created: true, operation: rowToOperation(inserted) });
  }

  getCloseCascade(
    cascadeId: string,
  ): { cascade: CloseCascadeRecord; nodes: CloseCascadeNodeRecord[]; progress: CascadeProgress } | null {
    return this.buildCascadeProgressSync(cascadeId);
  }

  getCloseCascadeByOperationId(
    operationId: string,
  ): { cascade: CloseCascadeRecord; nodes: CloseCascadeNodeRecord[]; progress: CascadeProgress } | null {
    const direct = this.buildCascadeProgressSync(operationId);
    if (direct) return direct;
    const link = this.database
      .prepare(`SELECT cascade_id FROM close_cascade_links WHERE operation_id = ?`)
      .get(operationId) as { cascade_id: string } | undefined;
    if (link) return this.buildCascadeProgressSync(link.cascade_id);
    const node = this.database
      .prepare(`SELECT cascade_id FROM close_cascade_nodes WHERE node_operation_id = ?`)
      .get(operationId) as { cascade_id: string } | undefined;
    if (node) return this.buildCascadeProgressSync(node.cascade_id);
    return null;
  }

  listDueCloseCascades(nowIso = new Date(this.now()).toISOString()): CloseCascadeRecord[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM close_cascades
         WHERE phase IN ('QUEUED', 'RUNNING', 'WAITING')
           AND (next_check_at IS NULL OR next_check_at <= ?)
           AND (executor_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
         ORDER BY created_at ASC`,
      )
      .all(nowIso, nowIso) as CloseCascadeRow[];
    return rows.map(rowToCloseCascade);
  }

  listActiveCloseCascades(orgId?: string, network?: Network): CloseCascadeRecord[] {
    const clauses = [`phase IN ('QUEUED', 'RUNNING', 'WAITING', 'NEEDS_REVIEW')`];
    const params: unknown[] = [];
    if (orgId) {
      clauses.push(`org_id = ?`);
      params.push(orgId);
    }
    if (network) {
      clauses.push(`network = ?`);
      params.push(network);
    }
    const rows = this.database
      .prepare(`SELECT * FROM close_cascades WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
      .all(...params) as CloseCascadeRow[];
    return rows.map(rowToCloseCascade);
  }

  /**
   * Classify non-terminal operations into active cascades, real uncertain spends requiring review,
   * and historical unsubmitted close attempts (e.g. legacy pre-AL10 rows without txHash or locks).
   */
  listOperationClassification(orgId?: string, network?: Network): {
    requiresReview: StoredOperation[];
    historicalUnsubmitted: StoredOperation[];
  } {
    const activeCascades = this.listActiveCloseCascades(orgId, network);
    const activeCascadeOpIds = new Set<string>();
    for (const c of activeCascades) {
      activeCascadeOpIds.add(c.cascadeId);
      const linked = this.database
        .prepare(`SELECT operation_id FROM close_cascade_links WHERE cascade_id = ?`)
        .all(c.cascadeId) as Array<{ operation_id: string }>;
      for (const l of linked) activeCascadeOpIds.add(l.operation_id);
      const nodes = this.database
        .prepare(`SELECT node_operation_id FROM close_cascade_nodes WHERE cascade_id = ?`)
        .all(c.cascadeId) as Array<{ node_operation_id: string }>;
      for (const n of nodes) activeCascadeOpIds.add(n.node_operation_id);
    }

    const lockedOpIds = new Set<string>(
      (
        this.database
          .prepare(`SELECT DISTINCT operation_id FROM utxo_locks`)
          .all() as Array<{ operation_id: string }>
      ).map((r) => r.operation_id),
    );

    const clauses = [`payment_state IN ('CREATED', 'SIGNED', 'SUBMITTED', 'UNKNOWN')`];
    const params: unknown[] = [];
    if (orgId) {
      clauses.push(`org_id = ?`);
      params.push(orgId);
    }
    const opRows = this.database
      .prepare(`SELECT * FROM operations WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as OperationRow[];

    const requiresReview: StoredOperation[] = [];
    const historicalUnsubmitted: StoredOperation[] = [];

    for (const row of opRows) {
      const op = rowToOperation(row);
      if (activeCascadeOpIds.has(op.operationId)) {
        continue;
      }
      const holdsLock = lockedOpIds.has(op.operationId);
      const hasHash = Boolean(op.txHash);
      const isUncertainSpend =
        holdsLock ||
        hasHash ||
        op.paymentState === 'SIGNED' ||
        op.paymentState === 'SUBMITTED' ||
        (op.kind !== 'CLOSE' && op.paymentState === 'UNKNOWN');

      if (isUncertainSpend) {
        requiresReview.push(op);
      } else if (op.kind === 'CLOSE') {
        historicalUnsubmitted.push(op);
      }
    }

    return { requiresReview, historicalUnsubmitted };
  }

  claimCascadeTurn(
    cascadeId: string,
    executorId: string,
    leaseMs = 60_000,
    nowMs = this.now(),
  ): { claimed: boolean; cascade?: CloseCascadeRecord; nodes?: CloseCascadeNodeRecord[] } {
    const txn = this.database.transaction(() => {
      const nowIso = new Date(nowMs).toISOString();
      const leaseIso = new Date(nowMs + leaseMs).toISOString();
      const info = this.database
        .prepare(
          `UPDATE close_cascades
           SET phase = 'RUNNING',
               executor_id = ?,
               lease_expires_at = ?,
               version = version + 1,
               updated_at = ?
           WHERE cascade_id = ?
             AND phase IN ('QUEUED', 'RUNNING', 'WAITING', 'NEEDS_REVIEW')
             AND (executor_id IS NULL OR executor_id = ? OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
        )
        .run(executorId, leaseIso, nowIso, cascadeId, executorId, nowIso);
      if (info.changes === 0) {
        return { claimed: false };
      }
      const built = this.buildCascadeProgressSync(cascadeId);
      if (!built) return { claimed: false };
      return { claimed: true, cascade: built.cascade, nodes: built.nodes };
    });
    return txn();
  }

  private hasActiveTurnSync(
    cascadeId: string,
    expectedExecutor: { executorId: string; version: number },
    nowMs = this.now(),
  ): boolean {
    const nowIso = new Date(nowMs).toISOString();
    const row = this.database
      .prepare(
        `SELECT 1 FROM close_cascades
         WHERE cascade_id = ? AND executor_id = ? AND version = ? AND phase = 'RUNNING'
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
      )
      .get(cascadeId, expectedExecutor.executorId, expectedExecutor.version, nowIso);
    return Boolean(row);
  }

  assertCascadeTurn(
    cascadeId: string,
    executorId: string,
    expectedVersion: number,
    nowMs = this.now(),
  ): boolean {
    return this.hasActiveTurnSync(cascadeId, { executorId, version: expectedVersion }, nowMs);
  }

  renewCascadeTurn(
    cascadeId: string,
    executorId: string,
    expectedVersion: number,
    leaseMs = 60_000,
    nowMs = this.now(),
  ): boolean {
    const nowIso = new Date(nowMs).toISOString();
    const leaseIso = new Date(nowMs + leaseMs).toISOString();
    const info = this.database
      .prepare(
        `UPDATE close_cascades
         SET lease_expires_at = ?, updated_at = ?
         WHERE cascade_id = ? AND executor_id = ? AND version = ? AND phase = 'RUNNING'
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
      )
      .run(leaseIso, nowIso, cascadeId, executorId, expectedVersion, nowIso);
    return info.changes > 0;
  }

  parkCascadeTurn(
    cascadeId: string,
    executorId: string,
    expectedVersion: number,
    params: {
      phase: CascadeAggregatePhase;
      nextCheckAt?: string | null;
      lastReason?: string | null;
    },
  ): boolean {
    const txn = this.database.transaction((): boolean => {
      const nowIso = new Date(this.now()).toISOString();
      const info = this.database
        .prepare(
          `UPDATE close_cascades
           SET phase = ?,
               executor_id = NULL,
               lease_expires_at = NULL,
               next_check_at = ?,
               last_reason = ?,
               version = version + 1,
               updated_at = ?
           WHERE cascade_id = ? AND executor_id = ? AND version = ?`,
        )
        .run(
          params.phase,
          params.nextCheckAt ?? null,
          params.lastReason ?? null,
          nowIso,
          cascadeId,
          executorId,
          expectedVersion,
        );
      if (info.changes === 0) return false;
      if (params.phase === 'FAILED') this.finishUnstartedNodes(cascadeId, nowIso);
      this.syncLinkedOperationsSync(cascadeId, nowIso);
      return true;
    });
    return txn();
  }

  updateCascadeNodeStep(
    cascadeId: string,
    missionId: string,
    patch: {
      phase?: CascadeNodePhase;
      nodeOperationId?: string;
      txHash?: string;
      returnedLovelace?: Lovelace;
      feeLovelace?: Lovelace;
      incrementAttempt?: boolean;
      nextCheckAt?: string | null;
      lastReason?: string | null;
      evidenceJson?: string | null;
      cascadeLastReason?: string | null;
      cascadeNextCheckAt?: string | null;
      expectedExecutor?: { executorId: string; version: number };
    },
  ): boolean {
    const txn = this.database.transaction((): boolean => {
      if (patch.expectedExecutor && !this.hasActiveTurnSync(cascadeId, patch.expectedExecutor)) {
        return false;
      }
      const nowIso = new Date(this.now()).toISOString();
      const info = this.database
        .prepare(
          `UPDATE close_cascade_nodes SET
            phase = COALESCE(?, phase),
            node_operation_id = COALESCE(?, node_operation_id),
            tx_hash = COALESCE(?, tx_hash),
            returned_lovelace = COALESCE(?, returned_lovelace),
            fee_lovelace = COALESCE(?, fee_lovelace),
            attempt_count = attempt_count + ?,
            next_check_at = ?,
            last_reason = ?,
            evidence_json = COALESCE(?, evidence_json),
            updated_at = ?
           WHERE cascade_id = ? AND mission_id = ?`,
        )
        .run(
          patch.phase ?? null,
          patch.nodeOperationId ?? null,
          patch.txHash ?? null,
          patch.returnedLovelace ?? null,
          patch.feeLovelace ?? null,
          patch.incrementAttempt ? 1 : 0,
          patch.nextCheckAt !== undefined ? patch.nextCheckAt : null,
          patch.lastReason !== undefined ? patch.lastReason : null,
          patch.evidenceJson ?? null,
          nowIso,
          cascadeId,
          missionId,
        );
      if (info.changes === 0) return false;

      if (patch.cascadeLastReason !== undefined || patch.cascadeNextCheckAt !== undefined) {
        this.database
          .prepare(
            `UPDATE close_cascades
             SET last_reason = COALESCE(?, last_reason),
                 next_check_at = COALESCE(?, next_check_at),
                 updated_at = ?
             WHERE cascade_id = ?`,
          )
          .run(
            patch.cascadeLastReason ?? null,
            patch.cascadeNextCheckAt ?? null,
            nowIso,
            cascadeId,
          );
      }

      this.syncLinkedOperationsSync(cascadeId, nowIso);
      return true;
    });
    return txn();
  }

  /**
   * Persist signed intention + deterministic txHash atomically BEFORE entering `SUBMITTING`.
   * Fails if the executor's lease expired or the turn version changed.
   */
  recordNodeSigned(input: {
    cascadeId: string;
    missionId: string;
    nodeOperationId: string;
    txHash: string;
    intent: OperationIntent;
    expectedExecutor: { executorId: string; version: number };
    nowMs?: number;
  }): Result<void> {
    const txn = this.database.transaction((): Result<void> => {
      const nowMs = input.nowMs ?? this.now();
      if (!this.hasActiveTurnSync(input.cascadeId, input.expectedExecutor, nowMs)) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          'Executor turn expired or displaced before recording signed draft',
          true,
        );
      }
      if (!input.txHash) {
        return errCode(
          ErrorCodes.TX_SIGN_FAILED,
          'Deterministic txHash is required before transmission',
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      const opRow = this.database
        .prepare(`SELECT result_json FROM operations WHERE operation_id = ?`)
        .get(input.nodeOperationId) as { result_json: string | null } | undefined;
      if (!opRow) {
        return errCode(
          ErrorCodes.INTERNAL_ERROR,
          `Node operation '${input.nodeOperationId}' missing before recording signed draft`,
        );
      }
      const prevRes = opRow.result_json
        ? (JSON.parse(opRow.result_json) as Record<string, unknown>)
        : {};
      const nextRes = {
        ...prevRes,
        message: 'Signed transaction recorded before submission (AL-06).',
        intent: input.intent,
      };
      this.database
        .prepare(
          `UPDATE operations
           SET payment_state = 'SIGNED',
               mission_id = COALESCE(mission_id, ?),
               tx_hash = ?,
               result_json = ?,
               error_json = NULL,
               updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(input.missionId, input.txHash, JSON.stringify(nextRes), nowIso, input.nodeOperationId);

      const nodeUpdate = this.database
        .prepare(
          `UPDATE close_cascade_nodes
           SET phase = 'SIGNED',
               tx_hash = ?,
               last_reason = NULL,
               next_check_at = NULL,
               updated_at = ?
           WHERE cascade_id = ? AND mission_id = ? AND node_operation_id = ?
             AND phase IN ('PENDING', 'PREPARING', 'WAITING_INPUTS')`,
        )
        .run(input.txHash, nowIso, input.cascadeId, input.missionId, input.nodeOperationId);

      if (nodeUpdate.changes === 0) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          `Cascade node '${input.missionId}' could not transition to SIGNED`,
          true,
        );
      }
      this.syncLinkedOperationsSync(input.cascadeId, nowIso);
      return ok(undefined);
    });
    return txn();
  }

  /**
   * Exclusive conditional transition `SIGNED -> SUBMITTING` checked right before transmission.
   * Ensures at most one active executor ever transmits a given signed draft.
   */
  beginNodeSubmission(input: {
    cascadeId: string;
    missionId: string;
    nodeOperationId: string;
    txHash: string;
    expectedExecutor: { executorId: string; version: number };
    nowMs?: number;
  }): Result<void> {
    const txn = this.database.transaction((): Result<void> => {
      const nowMs = input.nowMs ?? this.now();
      if (!this.hasActiveTurnSync(input.cascadeId, input.expectedExecutor, nowMs)) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          'Executor turn expired or displaced before transmission',
          true,
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      const info = this.database
        .prepare(
          `UPDATE close_cascade_nodes
           SET phase = 'SUBMITTING',
               updated_at = ?
           WHERE cascade_id = ? AND mission_id = ? AND node_operation_id = ?
             AND phase = 'SIGNED' AND tx_hash = ?`,
        )
        .run(nowIso, input.cascadeId, input.missionId, input.nodeOperationId, input.txHash);
      if (info.changes === 0) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          `Node '${input.missionId}' does not hold exclusive SIGNED state for tx '${input.txHash}'`,
          true,
        );
      }
      this.database
        .prepare(
          `UPDATE operations
           SET payment_state = 'SUBMITTED',
               updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(nowIso, input.nodeOperationId);
      this.syncLinkedOperationsSync(input.cascadeId, nowIso);
      return ok(undefined);
    });
    return txn();
  }

  /**
   * Recover an interrupted draft that stopped in `SIGNED` before reaching `beginNodeSubmission`.
   * Preserves the old signed operation row + txHash in history and creates a new attempt row.
   */
  resetUnsentSignedNode(input: {
    cascadeId: string;
    missionId: string;
    oldOperationId: string;
    newOperationId: string;
    requestHash: string;
    reason: string;
    expectedExecutor: { executorId: string; version: number };
  }): Result<void> {
    const txn = this.database.transaction((): Result<void> => {
      const nowMs = this.now();
      if (!this.hasActiveTurnSync(input.cascadeId, input.expectedExecutor, nowMs)) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          'Executor turn expired or displaced before resetting unsent draft',
          true,
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      const oldOp = this.database
        .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
        .get(input.oldOperationId) as OperationRow | undefined;

      if (oldOp && input.oldOperationId !== input.cascadeId) {
        this.database
          .prepare(
            `UPDATE operations
             SET payment_state = 'FAILED',
                 error_json = ?,
                 updated_at = ?
             WHERE operation_id = ?`,
          )
          .run(
            JSON.stringify(createApiError(ErrorCodes.TX_SUBMIT_FAILED, input.reason, true)),
            nowIso,
            input.oldOperationId,
          );
      } else if (oldOp) {
        this.database
          .prepare(
            `UPDATE operations
             SET payment_state = 'CREATED',
                 tx_hash = NULL,
                 error_json = NULL,
                 updated_at = ?
             WHERE operation_id = ?`,
          )
          .run(nowIso, input.oldOperationId);
      }

      const cascadeRow = this.database
        .prepare(`SELECT * FROM close_cascades WHERE cascade_id = ?`)
        .get(input.cascadeId) as CloseCascadeRow | undefined;
      if (!cascadeRow) {
        return errCode(ErrorCodes.INTERNAL_ERROR, `Close cascade '${input.cascadeId}' missing`);
      }

      const idem = this.ensureOperationSync(
        cascadeRow.actor_id,
        {
          operationId: input.newOperationId,
          orgId: cascadeRow.org_id,
          kind: 'CLOSE',
          missionId: input.missionId,
          paymentState: 'CREATED',
          serviceState: 'NOT_REQUESTED',
          ...(cascadeRow.details_json
            ? { details: JSON.parse(cascadeRow.details_json) as OperationDetails }
            : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        input.requestHash,
      );
      if (!idem.ok) return idem;

      const updatedNode = this.database
        .prepare(
          `UPDATE close_cascade_nodes
           SET node_operation_id = ?,
               phase = 'PENDING',
               tx_hash = NULL,
               attempt_count = attempt_count + 1,
               last_reason = ?,
               next_check_at = NULL,
               updated_at = ?
           WHERE cascade_id = ? AND mission_id = ? AND phase = 'SIGNED'`,
        )
        .run(input.newOperationId, input.reason, nowIso, input.cascadeId, input.missionId);

      if (updatedNode.changes === 0) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          `Node '${input.missionId}' could not reset from SIGNED`,
          true,
        );
      }
      this.syncLinkedOperationsSync(input.cascadeId, nowIso);
      return ok(undefined);
    });
    return txn();
  }

  /**
   * Synchronous single-transaction close finalization (AL-10 / Plan §1.4).
   * Never performs network I/O inside the transaction.
   * Atomically updates mission status -> CLOSED, revokes only this mission's credentials,
   * records deduplicated fee, settles operation -> CONFIRMED (clearing error_json),
   * updates cascade progress & linked operations, records consumed sponsor inputs, and frees node locks.
   */
  finalizeCloseNode(input: FinalizeCloseNodeInput): Result<{
    mission: MissionView;
    operation: StoredOperation | null;
    cascadeProgress?: CascadeProgress;
  }> {
    const txn = this.database.transaction(() => {
      if (
        input.expectedExecutor &&
        input.cascadeId &&
        !this.hasActiveTurnSync(input.cascadeId, input.expectedExecutor)
      ) {
        return errCode(
          ErrorCodes.UTXO_LOCKED,
          'Executor turn expired or displaced before close finalization',
          true,
        );
      }
      const nowIso = input.observedAt ?? new Date(this.now()).toISOString();
      const missionRow = this.database
        .prepare(`SELECT * FROM missions WHERE id = ?`)
        .get(input.missionId) as MissionRow | undefined;

      if (!missionRow) {
        return errCode(
          ErrorCodes.MISSION_NOT_FOUND,
          `Mission '${input.missionId}' not found while finalizing close`,
        );
      }

      if (
        input.expectedMissionUtxo &&
        missionRow.status !== 'CLOSED' &&
        (missionRow.utxo_tx_hash !== input.expectedMissionUtxo.txHash ||
          missionRow.utxo_output_index !== input.expectedMissionUtxo.outputIndex)
      ) {
        return errCode(
          ErrorCodes.POLICY_VIOLATION,
          `Mission '${input.missionId}' UTxO changed before close finalization`,
        );
      }

      const opRow = input.operationId
        ? (this.database
            .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
            .get(input.operationId) as OperationRow | undefined)
        : undefined;

      if (opRow && opRow.tx_hash && opRow.tx_hash.toLowerCase() !== input.txHash.toLowerCase()) {
        return errCode(
          ErrorCodes.POLICY_VIOLATION,
          `Operation '${input.operationId}' txHash mismatch during close finalization`,
        );
      }

      // 1. Mark mission CLOSED (idempotent if already CLOSED).
      this.database
        .prepare(
          `UPDATE missions
           SET reserved = '0', spendable = '0', utxo_tx_hash = NULL, utxo_output_index = NULL,
               status = 'CLOSED', observed_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, input.missionId);

      // 2. Revoke only this mission's credentials.
      this.database
        .prepare(
          `UPDATE api_credentials
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE org_id = ? AND mission_id = ? AND kind = 'mission'`,
        )
        .run(nowIso, input.orgId, input.missionId);

      // 3. Record fee once via UNIQUE(network, tx_hash, cost_type). Never fabricate a zero fee.
      const feeAmount = input.confirmedFeeLovelace ?? input.fee;
      const feePending = !input.confirmedFeeLovelace;
      if (feeAmount && BigInt(feeAmount) > 0n) {
        this.ensureOrganizationSync(input.orgId);
        this.database
          .prepare(
            `INSERT OR IGNORE INTO fee_records (
              org_id, network, tx_hash, cost_type, amount,
              operation_id, mission_id, sponsor_address, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.orgId,
            input.network,
            input.txHash,
            input.costType,
            feeAmount,
            input.operationId ?? null,
            input.missionId,
            input.sponsorAddress ?? null,
            nowIso,
          );
      }

      // 4. Confirm the node operation and explicitly clear error_json and reconciliation block.
      if (opRow) {
        const existingRes = opRow.result_json
          ? (JSON.parse(opRow.result_json) as Record<string, unknown>)
          : {};
        const nextRes: Record<string, unknown> = {
          ...existingRes,
          message:
            input.message ??
            `Mission close confirmed (${input.returnedLovelace} lovelace returned).`,
          ...(input.intent ? { intent: input.intent } : {}),
          ...(feePending ? { feePendingReconciliation: true } : {}),
          ...(input.evidence ? { closeEvidence: input.evidence } : {}),
        };
        delete nextRes.reconciliation;

        this.database
          .prepare(
            `UPDATE operations SET
              payment_state = 'CONFIRMED',
              mission_id = COALESCE(mission_id, ?),
              tx_hash = ?,
              fee = COALESCE(?, fee),
              amount = COALESCE(?, amount),
              rail = COALESCE(rail, 'direct'),
              result_json = ?,
              error_json = NULL,
              publication_state = COALESCE(?, publication_state),
              confirmed_fee_lovelace = COALESCE(?, confirmed_fee_lovelace),
              metadata_verified_at = COALESCE(?, metadata_verified_at),
              published_metadata_json = COALESCE(?, published_metadata_json),
              updated_at = ?
             WHERE operation_id = ?`,
          )
          .run(
            input.missionId,
            input.txHash,
            feeAmount ?? null,
            input.returnedLovelace,
            JSON.stringify(nextRes),
            input.publicationState ?? null,
            input.confirmedFeeLovelace ?? null,
            input.metadataVerifiedAt ?? null,
            input.publishedMetadata ? JSON.stringify(input.publishedMetadata) : null,
            nowIso,
            input.operationId,
          );
      }

      // 5. Record consumed sponsor inputs so the next close never picks stale inputs from a lagging indexer.
      if (input.sponsorAddress && input.sponsorFundingRefs && input.sponsorFundingRefs.length > 0) {
        const expiresIso = new Date(this.now() + 10 * 60_000).toISOString();
        const insertConsumed = this.database.prepare(
          `INSERT OR REPLACE INTO sponsor_consumed_inputs (
            network, sponsor_address, utxo_key, operation_id, consumed_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const ref of input.sponsorFundingRefs) {
          insertConsumed.run(
            input.network,
            input.sponsorAddress,
            `${ref.txHash.toLowerCase()}#${ref.outputIndex}`,
            input.operationId ?? input.txHash,
            nowIso,
            expiresIso,
          );
        }
      }

      // 6. Release node locks belonging to this operation (or explicitly transferred locks).
      if (input.operationId) {
        this.database
          .prepare(`DELETE FROM utxo_locks WHERE lock_key = ? AND operation_id = ?`)
          .run(`mission:${input.missionId}`, input.operationId);
      }
      for (const extraOpId of input.lockOperationIdsToRelease ?? []) {
        this.database
          .prepare(`DELETE FROM utxo_locks WHERE lock_key = ? AND operation_id = ?`)
          .run(`mission:${input.missionId}`, extraOpId);
      }

      // 7. Update any active close_cascade_nodes referencing this mission/operation and sync root/linked ops.
      const affectedCascades = new Set<string>();
      if (input.cascadeId) affectedCascades.add(input.cascadeId);
      const activeNodes = this.database
        .prepare(
          `SELECT cascade_id FROM close_cascade_nodes
           WHERE (network = ? AND mission_id = ? AND phase != 'CONFIRMED')
              OR node_operation_id = ?`,
        )
        .all(input.network, input.missionId, input.operationId ?? '') as Array<{
        cascade_id: string;
      }>;
      for (const row of activeNodes) {
        affectedCascades.add(row.cascade_id);
      }

      let primaryProgress: CascadeProgress | undefined;
      for (const cId of affectedCascades) {
        this.database
          .prepare(
            `UPDATE close_cascade_nodes
             SET phase = 'CONFIRMED',
                 tx_hash = ?,
                 returned_lovelace = ?,
                 fee_lovelace = COALESCE(?, fee_lovelace),
                 last_reason = NULL,
                 next_check_at = NULL,
                 evidence_json = ?,
                 updated_at = ?
             WHERE cascade_id = ? AND mission_id = ?`,
          )
          .run(
            input.txHash,
            input.returnedLovelace,
            feeAmount ?? null,
            input.evidence ? JSON.stringify(input.evidence) : null,
            nowIso,
            cId,
            input.missionId,
          );

        const remaining = this.database
          .prepare(
            `SELECT COUNT(*) AS n FROM close_cascade_nodes
             WHERE cascade_id = ? AND phase != 'CONFIRMED'`,
          )
          .get(cId) as { n: number };

        if (remaining.n === 0) {
          this.database
            .prepare(
              `UPDATE close_cascades
               SET phase = 'CONFIRMED',
                   executor_id = NULL,
                   lease_expires_at = NULL,
                   next_check_at = NULL,
                   last_reason = NULL,
                   version = version + 1,
                   updated_at = ?
               WHERE cascade_id = ?`,
            )
            .run(nowIso, cId);
          // Release all branch/sponsor locks owned by the finished cascade.
          this.database
            .prepare(`DELETE FROM utxo_locks WHERE operation_id = ?`)
            .run(cId);
          const links = this.database
            .prepare(`SELECT operation_id FROM close_cascade_links WHERE cascade_id = ?`)
            .all(cId) as Array<{ operation_id: string }>;
          for (const l of links) {
            this.database
              .prepare(`DELETE FROM utxo_locks WHERE operation_id = ?`)
              .run(l.operation_id);
          }
        }

        this.syncLinkedOperationsSync(cId, nowIso);
        if (!primaryProgress || cId === input.cascadeId) {
          primaryProgress = this.buildCascadeProgressSync(cId)?.progress;
        }
      }

      const finalMission = rowToMission(
        this.database
          .prepare(`SELECT * FROM missions WHERE id = ?`)
          .get(input.missionId) as MissionRow,
      );
      const finalOpRow = input.operationId
        ? (this.database
            .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
            .get(input.operationId) as OperationRow | undefined)
        : undefined;

      return ok({
        mission: finalMission,
        operation: finalOpRow ? rowToOperation(finalOpRow) : null,
        ...(primaryProgress ? { cascadeProgress: primaryProgress } : {}),
      });
    });

    return txn();
  }

  markSponsorInputsConsumed(input: {
    network: Network;
    sponsorAddress: Address;
    refs: OutRef[];
    operationId: string;
    ttlMs?: number;
  }): void {
    if (input.refs.length === 0) return;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + (input.ttlMs ?? 10 * 60_000)).toISOString();
    const stmt = this.database.prepare(
      `INSERT OR REPLACE INTO sponsor_consumed_inputs (
        network, sponsor_address, utxo_key, operation_id, consumed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const txn = this.database.transaction(() => {
      for (const ref of input.refs) {
        stmt.run(
          input.network,
          input.sponsorAddress,
          `${ref.txHash.toLowerCase()}#${ref.outputIndex}`,
          input.operationId,
          nowIso,
          expiresIso,
        );
      }
    });
    txn();
  }

  listSponsorConsumedInputKeys(
    network: Network,
    sponsorAddress: Address,
    nowMs = this.now(),
  ): Set<string> {
    const nowIso = new Date(nowMs).toISOString();
    this.database
      .prepare(`DELETE FROM sponsor_consumed_inputs WHERE expires_at <= ?`)
      .run(nowIso);
    const rows = this.database
      .prepare(
        `SELECT utxo_key FROM sponsor_consumed_inputs
         WHERE network = ? AND sponsor_address = ? AND expires_at > ?`,
      )
      .all(network, sponsorAddress, nowIso) as Array<{ utxo_key: string }>;
    return new Set(rows.map((r) => r.utxo_key));
  }
}

export interface CloseCascadeRecord {
  cascadeId: string;
  orgId: string;
  network: Network;
  targetMissionId: MissionId;
  closeMode: CloseMode;
  actorId: string;
  sponsorAddress?: Address;
  phase: CascadeAggregatePhase;
  version: number;
  executorId?: string;
  leaseExpiresAt?: string;
  nextCheckAt?: string;
  lastReason?: string;
  details?: OperationDetails;
  createdAt: string;
  updatedAt: string;
}

export interface CloseCascadeNodeRecord {
  cascadeId: string;
  missionId: MissionId;
  network: Network;
  nodeOrder: number;
  parentId: MissionId | null;
  depth: number;
  phase: CascadeNodePhase;
  nodeOperationId: string;
  expectedUtxo: OutRef | null;
  reservedLovelace: Lovelace;
  ownerReturnAddress: Address;
  txHash?: string;
  returnedLovelace?: Lovelace;
  feeLovelace?: Lovelace;
  attemptCount: number;
  nextCheckAt?: string;
  lastReason?: string;
  evidenceJson?: string;
  updatedAt: string;
}

export interface FinalizeCloseNodeInput {
  operationId: string;
  missionId: string;
  orgId: string;
  network: Network;
  txHash: string;
  returnedLovelace: Lovelace;
  costType: 'NETWORK_FEE' | 'SOVEREIGN_FEE';
  confirmedFeeLovelace?: Lovelace;
  fee?: Lovelace;
  publicationState?: PublicationState;
  metadataVerifiedAt?: string;
  publishedMetadata?: Cip20Metadata;
  intent?: OperationIntent;
  sponsorAddress?: Address;
  sponsorFundingRefs?: OutRef[];
  expectedMissionUtxo?: OutRef | null;
  observedAt?: string;
  cascadeId?: string;
  message?: string;
  evidence?: Record<string, unknown>;
  lockOperationIdsToRelease?: string[];
  expectedExecutor?: { executorId: string; version: number };
}

interface CloseCascadeRow {
  cascade_id: string;
  org_id: string;
  network: string;
  target_mission_id: string;
  close_mode: string;
  actor_id: string;
  sponsor_address: string | null;
  phase: string;
  version: number;
  executor_id: string | null;
  lease_expires_at: string | null;
  next_check_at: string | null;
  last_reason: string | null;
  details_json: string | null;
  created_at: string;
  updated_at: string;
}

interface CloseCascadeNodeRow {
  cascade_id: string;
  mission_id: string;
  network: string;
  node_order: number;
  parent_id: string | null;
  depth: number;
  phase: string;
  node_operation_id: string;
  expected_utxo_tx_hash: string | null;
  expected_utxo_index: number | null;
  reserved_lovelace: string;
  owner_return_address: string;
  tx_hash: string | null;
  returned_lovelace: string | null;
  fee_lovelace: string | null;
  attempt_count: number;
  next_check_at: string | null;
  last_reason: string | null;
  evidence_json: string | null;
  updated_at: string;
}

function rowToCloseCascade(row: CloseCascadeRow): CloseCascadeRecord {
  return {
    cascadeId: row.cascade_id,
    orgId: row.org_id,
    network: row.network as Network,
    targetMissionId: row.target_mission_id,
    closeMode: row.close_mode as CloseMode,
    actorId: row.actor_id,
    ...(row.sponsor_address ? { sponsorAddress: row.sponsor_address } : {}),
    phase: row.phase as CascadeAggregatePhase,
    version: row.version,
    ...(row.executor_id ? { executorId: row.executor_id } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}),
    ...(row.next_check_at ? { nextCheckAt: row.next_check_at } : {}),
    ...(row.last_reason ? { lastReason: row.last_reason } : {}),
    ...(row.details_json ? { details: JSON.parse(row.details_json) as OperationDetails } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCloseCascadeNode(row: CloseCascadeNodeRow): CloseCascadeNodeRecord {
  return {
    cascadeId: row.cascade_id,
    missionId: row.mission_id,
    network: row.network as Network,
    nodeOrder: row.node_order,
    parentId: row.parent_id,
    depth: row.depth,
    phase: row.phase as CascadeNodePhase,
    nodeOperationId: row.node_operation_id,
    expectedUtxo:
      row.expected_utxo_tx_hash !== null && row.expected_utxo_index !== null
        ? { txHash: row.expected_utxo_tx_hash, outputIndex: row.expected_utxo_index }
        : null,
    reservedLovelace: row.reserved_lovelace,
    ownerReturnAddress: row.owner_return_address,
    ...(row.tx_hash ? { txHash: row.tx_hash } : {}),
    ...(row.returned_lovelace ? { returnedLovelace: row.returned_lovelace } : {}),
    ...(row.fee_lovelace ? { feeLovelace: row.fee_lovelace } : {}),
    attemptCount: row.attempt_count,
    ...(row.next_check_at ? { nextCheckAt: row.next_check_at } : {}),
    ...(row.last_reason ? { lastReason: row.last_reason } : {}),
    ...(row.evidence_json ? { evidenceJson: row.evidence_json } : {}),
    updatedAt: row.updated_at,
  };
}
