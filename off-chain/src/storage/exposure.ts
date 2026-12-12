/**
 * AL-32 — Risk exposure with four magnitudes that must never be confused, all in lovelace with
 * BigInt arithmetic and all decided against an **injectable clock**:
 *
 *   reservado           `reserved`           lovelace locked in the mission UTxO (incl. the
 *                                            min-UTxO continuation that cannot be paid out).
 *   disponible vigente  `availableNow`       what can still be spent with the current clock.
 *                                            0 as soon as `policy.expiryMs` is in the past.
 *   máximo por pago     `maxSinglePayment`   ceiling of ONE payment: min(policy.maxPayment,
 *                                            availableNow). 0 once expired. NOT a balance.
 *   saldo vencido       `expiredRecoverable` `reserved` of expired missions, pending the Close
 *   recuperable                              that returns it to the Treasury.
 *
 * Worked example of the ficha (clock fixed, 10 tADA reserved, 1,5 continuation, cap 2):
 *   reserved 10 000 000 · availableNow 8 500 000 · maxSinglePayment 2 000 000 · expiredRecoverable 0
 * and after the expiry: availableNow 0 · maxSinglePayment 0 · expiredRecoverable 10 000 000.
 *
 * `spendable` / `totalSpendable` are kept (expiry-blind) only so existing consumers do not break;
 * every new consumer must read `availableNow`.
 */

import type { RiskExposureSummary } from '../shared/ports.js';
import type {
  KeyHash,
  Lovelace,
  MissionId,
  Network,
  Policy,
} from '../shared/types.js';
import type { SqliteDatabase } from './schema.js';

export interface RootExposure {
  rootId: MissionId;
  reserved: Lovelace;
  /** Expiry-blind sum, kept for compatibility. */
  spendable: Lovelace;
  availableNow: Lovelace;
  expiredRecoverable: Lovelace;
  activeMissionCount: number;
  expiredMissionCount: number;
}

export interface MissionExposure {
  missionId: MissionId;
  rootId: MissionId;
  name?: string;
  depth: number;
  reserved: Lovelace;
  /** Expiry-blind balance, kept for compatibility. Use `availableNow`. */
  spendable: Lovelace;
  /** Policy ceiling per payment, as configured. */
  maxPayment: Lovelace;
  /** min(maxPayment, availableNow): 0 once expired. Never a balance. */
  maxSinglePayment: Lovelace;
  /** Spendable balance with the current clock: 0 once expired. */
  availableNow: Lovelace;
  /** `reserved` while the mission is expired and not yet closed. */
  expiredRecoverable: Lovelace;
  expired: boolean;
  expiryMs: number;
}

export interface AgentExposure {
  agentPkh: KeyHash;
  agentId?: string;
  reserved: Lovelace;
  /** Greatest of the per-mission min(cap, availableNow): what a single payment can be. */
  maxSinglePayment: Lovelace;
  availableNow: Lovelace;
  expiredRecoverable: Lovelace;
  missionCount: number;
  expiredMissionCount: number;
}

export interface DetailedRiskExposure extends RiskExposureSummary {
  observedAtMs: number;
  totalAvailableNow: Lovelace;
  totalExpiredRecoverable: Lovelace;
  expiredMissionCount: number;
  byAgent: AgentExposure[];
  byRoot: RootExposure[];
  byMission: MissionExposure[];
}

export interface ExposureOptions {
  /** Fixed clock in ms (tests, deterministic reports). Defaults to `Date.now()`. */
  nowMs?: number;
}

interface ActiveMissionRow {
  id: string;
  root_id: string;
  name: string | null;
  depth: number;
  agent_pkh: string;
  agent_id: string | null;
  policy_json: string;
  reserved: string;
  spendable: string;
  utxo_tx_hash: string | null;
  utxo_output_index: number | null;
}

interface AgentAccumulator {
  agentPkh: KeyHash;
  agentId?: string;
  reserved: bigint;
  maxSinglePayment: bigint;
  availableNow: bigint;
  expiredRecoverable: bigint;
  missionCount: number;
  expiredMissionCount: number;
}

interface RootAccumulator {
  rootId: MissionId;
  reserved: bigint;
  spendable: bigint;
  availableNow: bigint;
  expiredRecoverable: bigint;
  activeMissionCount: number;
  expiredMissionCount: number;
}

/**
 * Compute financial risk exposure across currently ACTIVE mission UTxOs without double-counting
 * parent + child balances and without counting a duplicated UTxO reference twice.
 * The expiry of every mission is contrasted against `options.nowMs` (injectable clock).
 */
export function computeRiskExposure(
  db: SqliteDatabase,
  network: Network = 'devnet',
  missionIds?: ReadonlySet<MissionId>,
  options: ExposureOptions = {},
): DetailedRiskExposure {
  const nowMs = options.nowMs ?? Date.now();
  const rows = db
    .prepare(
      `SELECT id, root_id, name, depth, agent_pkh, agent_id, policy_json, reserved, spendable, utxo_tx_hash, utxo_output_index
       FROM missions
       WHERE status = 'ACTIVE'`,
    )
    .all() as ActiveMissionRow[];

  const seenUtxos = new Set<string>();
  const agentMap = new Map<KeyHash, AgentAccumulator>();
  const rootMap = new Map<MissionId, RootAccumulator>();
  const byMission: MissionExposure[] = [];

  let totalReserved = 0n;
  let totalSpendable = 0n;
  let totalAvailableNow = 0n;
  let totalExpiredRecoverable = 0n;
  let activeMissionCount = 0;
  let expiredMissionCount = 0;

  for (const row of rows) {
    // Optional scope (e.g. one organization's or one agent's missions).
    if (missionIds && !missionIds.has(row.id)) {
      continue;
    }
    // Deduplicate by UTxO OutRef when present so the same on-chain UTxO is never counted twice.
    if (row.utxo_tx_hash !== null && row.utxo_output_index !== null) {
      const utxoKey = `${row.utxo_tx_hash}:${row.utxo_output_index}`;
      if (seenUtxos.has(utxoKey)) {
        continue;
      }
      seenUtxos.add(utxoKey);
    }

    const reserved = BigInt(row.reserved);
    const spendable = BigInt(row.spendable);
    const policy = JSON.parse(row.policy_json) as Policy;
    const maxPayment = BigInt(policy.maxPayment);

    // The clock decides, not the row status: a row can still be ACTIVE after its expiry.
    const expired = Number.isFinite(policy.expiryMs) && policy.expiryMs <= nowMs;
    const availableNow = expired ? 0n : spendable;
    const maxSinglePayment = expired
      ? 0n
      : maxPayment < availableNow
        ? maxPayment
        : availableNow;
    const expiredRecoverable = expired ? reserved : 0n;

    totalReserved += reserved;
    totalSpendable += spendable;
    totalAvailableNow += availableNow;
    totalExpiredRecoverable += expiredRecoverable;
    activeMissionCount += 1;
    if (expired) expiredMissionCount += 1;

    byMission.push({
      missionId: row.id,
      rootId: row.root_id,
      ...(row.name ? { name: row.name } : {}),
      depth: row.depth,
      reserved: reserved.toString(),
      spendable: spendable.toString(),
      maxPayment: policy.maxPayment,
      maxSinglePayment: maxSinglePayment.toString(),
      availableNow: availableNow.toString(),
      expiredRecoverable: expiredRecoverable.toString(),
      expired,
      expiryMs: policy.expiryMs,
    });

    const existingAgent = agentMap.get(row.agent_pkh);
    if (existingAgent) {
      existingAgent.reserved += reserved;
      existingAgent.availableNow += availableNow;
      existingAgent.expiredRecoverable += expiredRecoverable;
      if (maxSinglePayment > existingAgent.maxSinglePayment) {
        existingAgent.maxSinglePayment = maxSinglePayment;
      }
      if (!existingAgent.agentId && row.agent_id) {
        existingAgent.agentId = row.agent_id;
      }
      existingAgent.missionCount += 1;
      if (expired) existingAgent.expiredMissionCount += 1;
    } else {
      agentMap.set(row.agent_pkh, {
        agentPkh: row.agent_pkh,
        agentId: row.agent_id ?? undefined,
        reserved,
        maxSinglePayment,
        availableNow,
        expiredRecoverable,
        missionCount: 1,
        expiredMissionCount: expired ? 1 : 0,
      });
    }

    const existingRoot = rootMap.get(row.root_id);
    if (existingRoot) {
      existingRoot.reserved += reserved;
      existingRoot.spendable += spendable;
      existingRoot.availableNow += availableNow;
      existingRoot.expiredRecoverable += expiredRecoverable;
      existingRoot.activeMissionCount += 1;
      if (expired) existingRoot.expiredMissionCount += 1;
    } else {
      rootMap.set(row.root_id, {
        rootId: row.root_id,
        reserved,
        spendable,
        availableNow,
        expiredRecoverable,
        activeMissionCount: 1,
        expiredMissionCount: expired ? 1 : 0,
      });
    }
  }

  const byAgent: AgentExposure[] = Array.from(agentMap.values())
    .sort((a, b) => a.agentPkh.localeCompare(b.agentPkh))
    .map((entry) => ({
      agentPkh: entry.agentPkh,
      ...(entry.agentId !== undefined ? { agentId: entry.agentId } : {}),
      reserved: entry.reserved.toString(),
      maxSinglePayment: entry.maxSinglePayment.toString(),
      availableNow: entry.availableNow.toString(),
      expiredRecoverable: entry.expiredRecoverable.toString(),
      missionCount: entry.missionCount,
      expiredMissionCount: entry.expiredMissionCount,
    }));

  const byRoot: RootExposure[] = Array.from(rootMap.values())
    .sort((a, b) => a.rootId.localeCompare(b.rootId))
    .map((entry) => ({
      rootId: entry.rootId,
      reserved: entry.reserved.toString(),
      spendable: entry.spendable.toString(),
      availableNow: entry.availableNow.toString(),
      expiredRecoverable: entry.expiredRecoverable.toString(),
      activeMissionCount: entry.activeMissionCount,
      expiredMissionCount: entry.expiredMissionCount,
    }));

  byMission.sort((a, b) => a.depth - b.depth || a.missionId.localeCompare(b.missionId));

  return {
    network,
    observedAt: new Date(nowMs).toISOString(),
    observedAtMs: nowMs,
    totalReserved: totalReserved.toString(),
    totalSpendable: totalSpendable.toString(),
    totalAvailableNow: totalAvailableNow.toString(),
    totalExpiredRecoverable: totalExpiredRecoverable.toString(),
    activeMissionCount,
    expiredMissionCount,
    byAgent,
    byRoot,
    byMission,
    assumptions: [
      'Only ACTIVE mission UTxOs are summed; historical, CLOSED, EXPIRED, and UNKNOWN missions are excluded.',
      'Parent and child balances are not double-counted because each ACTIVE mission UTxO reserved balance reflects post-delegation remaining lovelace.',
      'Duplicate UTxO references (txHash:outputIndex) are deduplicated prior to aggregation.',
      'All lovelace totals are computed with BigInt arithmetic.',
      'reserved = lovelace locked in the mission UTxO (includes the non-payable min-UTxO continuation).',
      'availableNow = spendable balance with the observation clock; 0 once policy.expiryMs is in the past.',
      'maxSinglePayment = min(policy.maxPayment, availableNow): the ceiling of ONE payment, never a balance.',
      'expiredRecoverable = reserved balance of expired-but-still-open missions, pending a Close that returns it.',
      `Expiry evaluated at observedAtMs=${nowMs} (injected clock).`,
    ],
  };
}
