/**
 * Internal port interfaces (dependency injection boundaries for C02, C03, C04, and tests).
 * Matches Section 4.4 of Agent-Leash_MVP_Diseno.md.
 */

import type {
  Address,
  KeyHash,
  Lovelace,
  MissionId,
  MissionStatus,
  MissionView,
  Network,
  Operation,
  OutRef,
} from './types.js';

/** SDK-agnostic representation of an on-chain UTxO. */
export interface ChainUtxo {
  ref: OutRef;
  address: Address;
  lovelace: Lovelace;
  /** Non-ADA assets keyed by `<policyId><assetNameHex>`. */
  assets: Record<string, Lovelace>;
  inlineDatumCbor?: string;
  scriptRef?: string;
}

/** Result of evaluating a transaction's Plutus scripts against a node/provider. */
export type EvalResult =
  | {
      ok: true;
      exUnits: Array<{
        purpose: string;
        index: number;
        mem: number;
        steps: number;
      }>;
    }
  | {
      ok: false;
      error: string;
      logs?: string[];
      failureKind?: 'MISSING_INPUT' | 'SCRIPT_FAILURE' | 'TRANSPORT';
      missingInputs?: OutRef[];
    };

/**
 * Distinct transaction status states.
 * `NOT_FOUND` (definitive absence) must be distinguished from `UNKNOWN` (timeout/unindexed).
 */
export type TxStatus = 'PENDING' | 'CONFIRMED' | 'NOT_FOUND' | 'UNKNOWN';

/** Confirmed on-chain transaction summary. */
export interface ConfirmedTx {
  txHash: string;
  network: Network;
  /** Spend inputs (reference and collateral inputs excluded). */
  inputs: OutRef[];
  spendInputs?: OutRef[];
  referenceInputs?: OutRef[];
  collateralInputs?: OutRef[];
  outputs: ChainUtxo[];
  collateralOutputs?: ChainUtxo[];
  fee: Lovelace;
  validContract?: boolean;
  mint?: Record<string, string>;
  inputsComplete?: boolean;
  outputsComplete?: boolean;
  validityStartSlot?: number;
  validityEndSlot?: number;
  block?: string;
  slot?: number;
  confirmedAt?: string;
}

export interface AddressTxSummary {
  txHash: string;
  blockHeight?: number;
  blockTimeMs?: number;
  receivedLovelace: Lovelace;
  sentLovelace: Lovelace;
  netLovelace: string;
  fee?: Lovelace;
  counterparties: Address[];
}

/** Port for Cardano chain queries, evaluation, and submission (implemented by C02). */
export interface ChainPort {
  getUtxo(ref: OutRef): Promise<ChainUtxo | null>;
  listScriptUtxos(): Promise<ChainUtxo[]>;
  listAddressUtxos(address: Address): Promise<ChainUtxo[]>;
  listAddressTransactions?(address: Address, limit?: number): Promise<AddressTxSummary[]>;
  protocolParams(): Promise<unknown>;
  chainTip(): Promise<{ slot: number; timeMs: number; block?: string }>;
  evaluate(txCbor: string): Promise<EvalResult>;
  submit(txCbor: string): Promise<string>;
  transactionStatus(hash: string): Promise<TxStatus>;
  getConfirmedTx(hash: string): Promise<ConfirmedTx | null>;
}

/**
 * Aggregated financial risk exposure across observed active missions without double counting.
 *
 * AL-32: four distinct magnitudes, never interchangeable (all in lovelace, BigInt arithmetic):
 *   - `reserved`           locked inside the mission UTxO (includes the min-UTxO continuation).
 *   - `availableNow`       what can still be spent **with the current clock**; 0 once expired.
 *   - `maxSinglePayment`   ceiling of ONE payment = min(policy.maxPayment, availableNow); 0 once expired.
 *   - `expiredRecoverable` reserved balance of expired missions, pending a Close that returns it.
 * `spendable` is kept for backwards compatibility and ignores the expiry; prefer `availableNow`.
 */
export interface RiskExposureSummary {
  network: Network;
  observedAt: string;
  /** Milliseconds of the clock used to decide what is expired (injectable for tests). */
  observedAtMs?: number;
  totalReserved: Lovelace;
  /** Expiry-blind sum, kept for compatibility. Use `totalAvailableNow`. */
  totalSpendable: Lovelace;
  /** Sum of `availableNow` over non-expired active missions. */
  totalAvailableNow?: Lovelace;
  /** Sum of `reserved` over expired active missions (pending recovery by Close). */
  totalExpiredRecoverable?: Lovelace;
  activeMissionCount: number;
  expiredMissionCount?: number;
  byAgent: Array<{
    agentPkh: KeyHash;
    agentId?: string;
    reserved: Lovelace;
    maxSinglePayment: Lovelace;
    missionCount: number;
    /** Sum of the agent's non-expired mission balances. */
    availableNow?: Lovelace;
    /** Sum of the agent's expired mission balances, pending recovery. */
    expiredRecoverable?: Lovelace;
    expiredMissionCount?: number;
  }>;
  byMission?: Array<{
    missionId: MissionId;
    rootId: MissionId;
    name?: string;
    depth: number;
    reserved: Lovelace;
    spendable: Lovelace;
    maxPayment: Lovelace;
    maxSinglePayment: Lovelace;
    expiryMs: number;
    availableNow?: Lovelace;
    expiredRecoverable?: Lovelace;
    expired?: boolean;
  }>;
  assumptions: string[];
}

/** Port for mission & operation persistence and risk exposure queries (implemented by C03). */
export interface MissionStorePort {
  upsertMission(mission: MissionView): Promise<void>;
  getMission(id: MissionId): Promise<MissionView | null>;
  listMissions(filter?: {
    rootId?: MissionId;
    status?: MissionStatus;
  }): Promise<MissionView[]>;
  getOperation(operationId: string): Promise<Operation | null>;
  saveOperation(op: Operation, requestHash?: string): Promise<void>;
  getRiskExposureSummary(network: Network): Promise<RiskExposureSummary>;
}
