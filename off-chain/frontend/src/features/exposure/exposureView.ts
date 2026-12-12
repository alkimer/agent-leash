/**
 * Exposure view model (AL-32, dashboard side).
 *
 * The panel used to fall back to its own calculation that summed `spendable`
 * and then displayed that single number next to a "Tope / tx" column, so the
 * **available** balance and the **maximum per payment** were presented as the
 * same magnitude, and an expired mission kept contributing to both.
 *
 * Four magnitudes are now kept apart, and each one is **read from the API**
 * whenever the API publishes it (`reserved`, `availableNow`, `maxSinglePayment`,
 * `expiredRecoverable`). The panel only recomputes when the field is missing,
 * and the result is tagged `panel` so the screen can say so instead of passing
 * an estimate off as a server value:
 *
 *  - `reserved`            locked in the mission UTxO (includes min-UTxO).
 *  - `availableCurrent`    `availableNow`: spendable with the current clock.
 *  - `maxSinglePayment`    ceiling of ONE payment = min(cap, availableNow).
 *                          **Not a balance.** 0 once expired.
 *  - `expiredRecoverable`  reserved on expired rows, pending the Close.
 *
 * `spendable` / `totalSpendable` are expiry-blind and never used as "available".
 * All arithmetic is BigInt over lovelace strings.
 */

import type { ExposureResponse, Lovelace, MissionView } from '../../types';

export type MagnitudeSource = 'api' | 'panel' | 'unavailable';

export type Magnitude = {
  lovelace: Lovelace;
  source: MagnitudeSource;
};

export type ExposureMissionRow = {
  missionId: string;
  name?: string;
  depth: number;
  reserved: Lovelace;
  availableCurrent: Lovelace;
  maxSinglePayment: Lovelace;
  expiryMs: number;
  expired: boolean;
};

export type ExposureAgentRow = {
  agentId: string;
  reserved: Lovelace;
  availableCurrent: Lovelace;
  maxSinglePayment: Lovelace;
  activeMissions: number;
};

export type ExposureView = {
  reserved: Magnitude;
  availableCurrent: Magnitude;
  maxSinglePayment: Magnitude;
  expiredRecoverable: Magnitude;
  activeMissions: number;
  expiredMissions: number;
  byMission: ExposureMissionRow[];
  byAgent: ExposureAgentRow[];
  observedAt?: string;
  /** True when `/api/exposure` was unusable and the numbers come from the panel. */
  degraded: boolean;
};

const ZERO: Lovelace = '0';

function big(value: Lovelace | undefined | null): bigint {
  if (!value || !/^\d+$/.test(value)) return 0n;
  return BigInt(value);
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function isMissionExpired(mission: MissionView, nowMs: number): boolean {
  // A row can still be ACTIVE in storage while its expiry has already passed.
  return mission.status === 'EXPIRED' || mission.policy.expiryMs <= nowMs;
}

/** Rows that can still spend: ACTIVE and not past their expiry. */
export function spendableMissions(missions: readonly MissionView[], nowMs: number): MissionView[] {
  return missions.filter((m) => m.status === 'ACTIVE' && !isMissionExpired(m, nowMs));
}

/** Rows whose reserved lovelace is pending return. */
export function expiredMissions(missions: readonly MissionView[], nowMs: number): MissionView[] {
  return missions.filter(
    (m) => (m.status === 'ACTIVE' || m.status === 'EXPIRED') && isMissionExpired(m, nowMs),
  );
}

type PanelTotals = {
  reserved: bigint;
  availableNow: bigint;
  maxSinglePayment: bigint;
  expiredRecoverable: bigint;
  activeCount: number;
  expiredCount: number;
  byAgent: ExposureAgentRow[];
  byMission: ExposureMissionRow[];
};

function computePanelTotals(missions: readonly MissionView[], nowMs: number): PanelTotals {
  const live = spendableMissions(missions, nowMs);
  const dead = expiredMissions(missions, nowMs);

  let reserved = 0n;
  let availableNow = 0n;
  let maxSinglePayment = 0n;
  const agentMap = new Map<
    string,
    { reserved: bigint; available: bigint; maxSingle: bigint; count: number }
  >();

  for (const m of live) {
    const rowReserved = big(m.reserved);
    const available = big(m.spendable);
    const single = min(big(m.policy.maxPayment), available);
    reserved += rowReserved;
    availableNow += available;
    maxSinglePayment = max(maxSinglePayment, single);

    const key = m.agentId || m.agentPkh;
    const acc = agentMap.get(key) ?? { reserved: 0n, available: 0n, maxSingle: 0n, count: 0 };
    acc.reserved += rowReserved;
    acc.available += available;
    acc.maxSingle = max(acc.maxSingle, single);
    acc.count += 1;
    agentMap.set(key, acc);
  }

  let expiredRecoverable = 0n;
  for (const m of dead) {
    expiredRecoverable += big(m.reserved);
  }

  const byMission: ExposureMissionRow[] = missions
    .filter((m) => m.status === 'ACTIVE' || m.status === 'EXPIRED')
    .map((m) => {
      const expired = isMissionExpired(m, nowMs);
      const available = expired ? 0n : big(m.spendable);
      return {
        missionId: m.id,
        ...(m.name ? { name: m.name } : {}),
        depth: m.depth,
        reserved: big(m.reserved).toString(),
        availableCurrent: available.toString(),
        maxSinglePayment: (expired ? 0n : min(big(m.policy.maxPayment), available)).toString(),
        expiryMs: m.policy.expiryMs,
        expired,
      };
    })
    .sort((a, b) => a.depth - b.depth || a.missionId.localeCompare(b.missionId));

  const byAgent: ExposureAgentRow[] = Array.from(agentMap.entries())
    .map(([agentId, acc]) => ({
      agentId,
      reserved: acc.reserved.toString(),
      availableCurrent: acc.available.toString(),
      maxSinglePayment: acc.maxSingle.toString(),
      activeMissions: acc.count,
    }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));

  return {
    reserved,
    availableNow,
    maxSinglePayment,
    expiredRecoverable,
    activeCount: live.length,
    expiredCount: dead.length,
    byAgent,
    byMission,
  };
}

export function buildExposureView(
  exposure: ExposureResponse | null,
  missions: readonly MissionView[],
  nowMs: number,
): ExposureView {
  const panel = computePanelTotals(missions, nowMs);

  if (!exposure) {
    // AL-32: no second, incompatible calculation presented as the server's.
    return {
      reserved: { lovelace: panel.reserved.toString(), source: 'panel' },
      availableCurrent: { lovelace: panel.availableNow.toString(), source: 'panel' },
      maxSinglePayment: { lovelace: panel.maxSinglePayment.toString(), source: 'panel' },
      expiredRecoverable: { lovelace: panel.expiredRecoverable.toString(), source: 'panel' },
      activeMissions: panel.activeCount,
      expiredMissions: panel.expiredCount,
      byMission: panel.byMission,
      byAgent: panel.byAgent,
      degraded: true,
    };
  }

  const apiRows = exposure.byMission ?? [];

  // Maximum per payment: the greatest per-mission (or per-agent) ceiling the API
  // publishes. Never a sum. Pending API field: a top-level
  // `totalMaxSinglePayment` would remove this client-side max entirely.
  let apiMaxSingle: bigint | null = null;
  if (apiRows.length > 0) {
    apiMaxSingle = apiRows.reduce((acc, row) => max(acc, big(row.maxSinglePayment)), 0n);
  } else if (exposure.byAgent.some((a) => a.maxSinglePayment !== undefined)) {
    apiMaxSingle = exposure.byAgent.reduce((acc, a) => max(acc, big(a.maxSinglePayment)), 0n);
  }

  const byMission: ExposureMissionRow[] =
    apiRows.length > 0
      ? apiRows
          .map((row) => {
            const mission = missions.find((m) => m.id === row.missionId);
            const expired =
              row.expired ??
              (mission ? isMissionExpired(mission, nowMs) : row.expiryMs <= nowMs);
            const available =
              row.availableNow !== undefined
                ? big(row.availableNow)
                : expired
                  ? 0n
                  : big(row.spendable);
            return {
              missionId: row.missionId,
              ...(row.name ? { name: row.name } : {}),
              depth: row.depth,
              reserved: big(row.reserved).toString(),
              availableCurrent: available.toString(),
              maxSinglePayment: expired ? ZERO : big(row.maxSinglePayment).toString(),
              expiryMs: row.expiryMs,
              expired,
            };
          })
          .sort((a, b) => a.depth - b.depth || a.missionId.localeCompare(b.missionId))
      : panel.byMission;

  const byAgent: ExposureAgentRow[] = exposure.byAgent.some(
    (a) => a.availableNow !== undefined || a.maxSinglePayment !== undefined,
  )
    ? exposure.byAgent
        .map((a) => ({
          agentId: a.agentId,
          reserved: big(a.reserved).toString(),
          availableCurrent: big(a.availableNow).toString(),
          // Read the explicit ceiling, and only the explicit ceiling. Since AL-32 the
          // API's legacy `spendable` is a balance, not a ceiling, so falling back to
          // it would present a balance as "how much one payment may be" -- an
          // overstatement that could invite a payment the validator rejects. An
          // absent ceiling means an API older than AL-32: report 0 and understate,
          // which is the safe direction for a limit.
          maxSinglePayment: big(a.maxSinglePayment ?? '0').toString(),
          activeMissions: a.activeMissions,
        }))
        .sort((x, y) => x.agentId.localeCompare(y.agentId))
    : panel.byAgent;

  return {
    reserved: { lovelace: big(exposure.totalReserved).toString(), source: 'api' },
    availableCurrent:
      exposure.totalAvailableNow !== undefined
        ? { lovelace: big(exposure.totalAvailableNow).toString(), source: 'api' }
        : // `totalSpendable` is expiry-blind: never shown as "available".
          { lovelace: panel.availableNow.toString(), source: 'panel' },
    maxSinglePayment:
      apiMaxSingle !== null
        ? { lovelace: apiMaxSingle.toString(), source: 'api' }
        : { lovelace: panel.maxSinglePayment.toString(), source: 'panel' },
    expiredRecoverable:
      exposure.totalExpiredRecoverable !== undefined
        ? { lovelace: big(exposure.totalExpiredRecoverable).toString(), source: 'api' }
        : { lovelace: panel.expiredRecoverable.toString(), source: 'panel' },
    activeMissions: exposure.activeMissions ?? panel.activeCount,
    expiredMissions: exposure.expiredMissionCount ?? panel.expiredCount,
    byMission,
    byAgent,
    ...(exposure.observedAt ? { observedAt: exposure.observedAt } : {}),
    degraded: false,
  };
}
