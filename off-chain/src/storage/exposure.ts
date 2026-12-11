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
  spendable: Lovelace;
  activeMissionCount: number;
}

export interface DetailedRiskExposure extends RiskExposureSummary {
  byRoot: RootExposure[];
}

interface ActiveMissionRow {
  id: string;
  root_id: string;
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
  missionCount: number;
}

interface RootAccumulator {
  rootId: MissionId;
  reserved: bigint;
  spendable: bigint;
  activeMissionCount: number;
}

/**
 * Compute financial risk exposure across currently ACTIVE mission UTxOs without double-counting
 * parent + child balances. Uses BigInt arithmetic exclusively for lovelace amounts.
 */
export function computeRiskExposure(
  db: SqliteDatabase,
  network: Network = 'devnet',
  missionIds?: ReadonlySet<MissionId>,
): DetailedRiskExposure {
  const rows = db
    .prepare(
      `SELECT id, root_id, agent_pkh, agent_id, policy_json, reserved, spendable, utxo_tx_hash, utxo_output_index
       FROM missions
       WHERE status = 'ACTIVE'`,
    )
    .all() as ActiveMissionRow[];

  const seenUtxos = new Set<string>();
  const agentMap = new Map<KeyHash, AgentAccumulator>();
  const rootMap = new Map<MissionId, RootAccumulator>();

  let totalReserved = 0n;
  let totalSpendable = 0n;
  let activeMissionCount = 0;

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
    const effectiveSingleMax = maxPayment < spendable ? maxPayment : spendable;

    totalReserved += reserved;
    totalSpendable += spendable;
    activeMissionCount += 1;

    const existingAgent = agentMap.get(row.agent_pkh);
    if (existingAgent) {
      existingAgent.reserved += reserved;
      if (effectiveSingleMax > existingAgent.maxSinglePayment) {
        existingAgent.maxSinglePayment = effectiveSingleMax;
      }
      if (!existingAgent.agentId && row.agent_id) {
        existingAgent.agentId = row.agent_id;
      }
      existingAgent.missionCount += 1;
    } else {
      agentMap.set(row.agent_pkh, {
        agentPkh: row.agent_pkh,
        agentId: row.agent_id ?? undefined,
        reserved,
        maxSinglePayment: effectiveSingleMax,
        missionCount: 1,
      });
    }

    const existingRoot = rootMap.get(row.root_id);
    if (existingRoot) {
      existingRoot.reserved += reserved;
      existingRoot.spendable += spendable;
      existingRoot.activeMissionCount += 1;
    } else {
      rootMap.set(row.root_id, {
        rootId: row.root_id,
        reserved,
        spendable,
        activeMissionCount: 1,
      });
    }
  }

  const byAgent = Array.from(agentMap.values())
    .sort((a, b) => a.agentPkh.localeCompare(b.agentPkh))
    .map((entry) => ({
      agentPkh: entry.agentPkh,
      ...(entry.agentId !== undefined ? { agentId: entry.agentId } : {}),
      reserved: entry.reserved.toString(),
      maxSinglePayment: entry.maxSinglePayment.toString(),
      missionCount: entry.missionCount,
    }));

  const byRoot: RootExposure[] = Array.from(rootMap.values())
    .sort((a, b) => a.rootId.localeCompare(b.rootId))
    .map((entry) => ({
      rootId: entry.rootId,
      reserved: entry.reserved.toString(),
      spendable: entry.spendable.toString(),
      activeMissionCount: entry.activeMissionCount,
    }));

  return {
    network,
    observedAt: new Date().toISOString(),
    totalReserved: totalReserved.toString(),
    totalSpendable: totalSpendable.toString(),
    activeMissionCount,
    byAgent,
    byRoot,
    assumptions: [
      'Only ACTIVE mission UTxOs are summed; historical, CLOSED, EXPIRED, and UNKNOWN missions are excluded.',
      'Parent and child balances are not double-counted because each ACTIVE mission UTxO reserved balance reflects post-delegation remaining lovelace.',
      'Duplicate UTxO references (txHash:outputIndex) are deduplicated prior to aggregation.',
      'All lovelace totals are computed with BigInt arithmetic; maxSinglePayment per agent is min(policy.maxPayment, spendable).',
    ],
  };
}
