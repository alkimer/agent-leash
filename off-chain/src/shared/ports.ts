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
  inputs: OutRef[];
  outputs: ChainUtxo[];
  fee: Lovelace;
  validityStartSlot?: number;
  validityEndSlot?: number;
  block?: string;
  slot?: number;
  confirmedAt?: string;
}

/** Port for Cardano chain queries, evaluation, and submission (implemented by C02). */
export interface ChainPort {
  getUtxo(ref: OutRef): Promise<ChainUtxo | null>;
  listScriptUtxos(): Promise<ChainUtxo[]>;
  listAddressUtxos(address: Address): Promise<ChainUtxo[]>;
  protocolParams(): Promise<unknown>;
  chainTip(): Promise<{ slot: number; timeMs: number; block?: string }>;
  evaluate(txCbor: string): Promise<EvalResult>;
  submit(txCbor: string): Promise<string>;
  transactionStatus(hash: string): Promise<TxStatus>;
  getConfirmedTx(hash: string): Promise<ConfirmedTx | null>;
}

/** Aggregated financial risk exposure across observed active missions without double counting. */
export interface RiskExposureSummary {
  network: Network;
  observedAt: string;
  totalReserved: Lovelace;
  totalSpendable: Lovelace;
  activeMissionCount: number;
  byAgent: Array<{
    agentPkh: KeyHash;
    agentId?: string;
    reserved: Lovelace;
    maxSinglePayment: Lovelace;
    missionCount: number;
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
