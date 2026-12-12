/**
 * Pure presentation & aggregation helpers for the Apple-style Client Portal.
 * Keeps financial arithmetic in BigInt and isolates technical/Cardano details
 * behind explicit helpers so Simple Mode shows zero jargon.
 */

import type {
  Cip20Metadata,
  FeeRecord,
  Lovelace,
  MissionView,
  Network,
  Operation,
  ProviderRecord,
  PublicationState,
  TopUpRecord,
} from './types';

const LOVELACE_PER_ADA = 1_000_000n;

export type MovementCategory = 'payment' | 'topup' | 'mission' | 'close' | 'fee';
export type MovementDirection = 'in' | 'out' | 'neutral';
export type MovementStatusKind = 'confirmed' | 'pending' | 'failed';

export type ClientMovement = {
  id: string;
  category: MovementCategory;
  title: string;
  direction: MovementDirection;
  amountLovelace: Lovelace | null;
  statusLabel: string;
  statusKind: MovementStatusKind;
  timestamp: string;
  missionId?: string;
  missionName?: string;
  missionPath?: string;
  recipientAddress?: string;
  recipientName?: string;
  description?: string;
  categoryLabel?: string;
  invoiceId?: string;
  reference?: string;
  txHash?: string;
  operationId?: string;
  feeLovelace?: Lovelace;
  publicationState?: PublicationState;
  publishedMetadata?: Cip20Metadata;
  errorMessage?: string;
};

export function bigIntOrZero(value: Lovelace | undefined | null): bigint {
  if (!value || !/^\d+$/.test(value)) return 0n;
  return BigInt(value);
}

/**
 * Formats lovelace cleanly for end-users (e.g. "100 tADA", "12.5 tADA").
 */
export function formatAdaClean(lovelace: Lovelace | undefined | null): string {
  if (!lovelace || !/^\d+$/.test(lovelace)) return '0 tADA';
  const val = BigInt(lovelace);
  const whole = val / LOVELACE_PER_ADA;
  const rem = val % LOVELACE_PER_ADA;
  if (rem === 0n) {
    return `${whole.toLocaleString('es-AR')} tADA`;
  }
  const frac = rem.toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole.toLocaleString('es-AR')}.${frac} tADA`;
}

export function formatExpirySpanish(expiryMs: number, nowMs = Date.now()): string {
  const diff = expiryMs - nowMs;
  if (diff <= 0) return 'Vencida';
  const totalMinutes = Math.floor(diff / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `Vence en ${days}d ${remHours}h` : `Vence en ${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `Vence en ${hours}h ${mins}m` : `Vence en ${hours}h`;
  }
  return `Vence en ${Math.max(1, mins)}m`;
}

export function formatDateShortSpanish(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return `Hoy, ${time}`;
  const datePart = d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
  return `${datePart}, ${time}`;
}

export function getCardanoExplorerUrl(
  network: Network | undefined,
  kind: 'tx' | 'address' | 'policy',
  value: string,
): string | null {
  if (!value || network !== 'preprod') return null;
  if (kind === 'tx') return `https://preprod.cardanoscan.io/transaction/${value}`;
  if (kind === 'address') return `https://preprod.cardanoscan.io/address/${value}`;
  return `https://preprod.cardanoscan.io/tokenPolicy/${value}`;
}

export function classifyStatusSpanish(state?: string): {
  label: string;
  kind: MovementStatusKind;
} {
  switch (state) {
    case 'CONFIRMED':
      return { label: 'Confirmado', kind: 'confirmed' };
    case 'REJECTED':
    case 'FAILED':
    case 'EXPIRED':
      return { label: 'No completado', kind: 'failed' };
    default:
      return { label: 'En proceso', kind: 'pending' };
  }
}

export function missionDisplayName(mission: MissionView | undefined, fallbackId?: string): string {
  if (mission?.name?.trim()) return mission.name.trim();
  if (mission?.agentId?.trim()) return mission.agentId.trim();
  const id = mission?.id ?? fallbackId;
  if (!id) return 'Misión sin nombre';
  return id.length > 12 ? `Misión ${id.slice(0, 6)}…` : `Misión ${id}`;
}

export function buildMissionBreadcrumb(
  missionId: string | undefined,
  missionsById: Map<string, MissionView>,
): string | undefined {
  if (!missionId) return undefined;
  const parts: string[] = [];
  let cursor: MissionView | undefined = missionsById.get(missionId);
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    parts.unshift(missionDisplayName(cursor, cursor.id));
    cursor = cursor.parentId ? missionsById.get(cursor.parentId) : undefined;
  }
  return parts.length > 0 ? parts.join(' → ') : undefined;
}

export function countSubMissions(
  missionId: string,
  missions: readonly MissionView[],
): { total: number; active: number } {
  const queue = [missionId];
  const seen = new Set<string>([missionId]);
  let total = 0;
  let active = 0;
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const m of missions) {
      if (m.parentId === parentId && !seen.has(m.id)) {
        seen.add(m.id);
        total += 1;
        if (m.status === 'ACTIVE') active += 1;
        queue.push(m.id);
      }
    }
  }
  return { total, active };
}

export function buildUnifiedMovements(input: {
  operations: readonly Operation[];
  topups: readonly TopUpRecord[];
  fees: readonly FeeRecord[];
  missionsById: Map<string, MissionView>;
  vendorByAddress: Map<string, ProviderRecord>;
}): ClientMovement[] {
  const { operations, topups, fees, missionsById, vendorByAddress } = input;
  const rows: ClientMovement[] = [];

  for (const op of operations) {
    const mission = op.missionId ? missionsById.get(op.missionId) : undefined;
    const missionName = op.missionId ? missionDisplayName(mission, op.missionId) : undefined;
    const missionPath = buildMissionBreadcrumb(op.missionId, missionsById);
    const recipientAddr = op.result?.intent?.recipient;
    const vendor = recipientAddr ? vendorByAddress.get(recipientAddr) : undefined;
    const recipientName = vendor?.name ?? op.details?.provider;
    const status = classifyStatusSpanish(op.paymentState);
    const feeLovelace = op.confirmedFeeLovelace ?? op.fee;

    let category: MovementCategory = 'mission';
    let direction: MovementDirection = 'neutral';
    let title = 'Movimiento de misión';

    if (op.kind === 'PAY' || op.kind === 'PURCHASE') {
      category = 'payment';
      direction = 'out';
      title = recipientName
        ? `Pago a ${recipientName}`
        : op.details?.description
          ? op.details.description
          : 'Pago a proveedor';
    } else if (op.kind === 'CREATE_ROOT') {
      category = 'mission';
      direction = 'neutral';
      title = missionName ? `Nueva misión · ${missionName}` : 'Nueva misión creada';
    } else if (op.kind === 'DELEGATE') {
      category = 'mission';
      direction = 'neutral';
      const count = op.childIds?.length;
      title = count
        ? `Delegación de ${count} sub-misi${count === 1 ? 'ón' : 'ones'}`
        : 'Sub-misiones delegadas';
    } else if (op.kind === 'CLOSE') {
      category = 'close';
      direction = 'in';
      title = missionName
        ? `Cierre y retorno · ${missionName}`
        : 'Cierre de misión y retorno';
    }

    rows.push({
      id: `op:${op.operationId}`,
      category,
      title,
      direction,
      amountLovelace: op.amount ?? op.result?.intent?.amount ?? null,
      statusLabel: status.label,
      statusKind: status.kind,
      timestamp: op.updatedAt || op.createdAt,
      ...(op.missionId ? { missionId: op.missionId } : {}),
      ...(missionName ? { missionName } : {}),
      ...(missionPath ? { missionPath } : {}),
      ...(recipientAddr ? { recipientAddress: recipientAddr } : {}),
      ...(recipientName ? { recipientName } : {}),
      ...(op.details?.description ? { description: op.details.description } : {}),
      ...(op.details?.category ? { categoryLabel: op.details.category } : {}),
      ...(op.details?.invoiceId ? { invoiceId: op.details.invoiceId } : {}),
      ...(op.details?.reference ? { reference: op.details.reference } : {}),
      ...(op.txHash ? { txHash: op.txHash } : {}),
      operationId: op.operationId,
      ...(feeLovelace ? { feeLovelace } : {}),
      ...(op.publicationState ? { publicationState: op.publicationState } : {}),
      ...(op.publishedMetadata ? { publishedMetadata: op.publishedMetadata } : {}),
      ...(op.error?.message ? { errorMessage: op.error.message } : {}),
    });
  }

  for (const t of topups) {
    const total =
      t.amount ??
      (bigIntOrZero(t.treasuryLovelace) + bigIntOrZero(t.sponsorLovelace)).toString();
    const status = classifyStatusSpanish(t.state ?? t.status);
    rows.push({
      id: `topup:${t.topupId}`,
      category: 'topup',
      title: 'Recarga de cuenta',
      direction: 'in',
      amountLovelace: total,
      statusLabel: status.label,
      statusKind: status.kind,
      timestamp: t.updatedAt || t.createdAt,
      description: `Cuenta Principal: ${formatAdaClean(t.treasuryLovelace)} · Comisiones: ${formatAdaClean(t.sponsorLovelace)}`,
      ...(t.txHash ? { txHash: t.txHash } : {}),
    });
  }

  for (const f of fees) {
    const feeAmt = f.amount ?? f.feeLovelace ?? '0';
    const ts = f.recordedAt ?? f.createdAt ?? new Date().toISOString();
    const status = classifyStatusSpanish(f.status ?? 'CONFIRMED');
    const mission = f.missionId ? missionsById.get(f.missionId) : undefined;
    const missionName = f.missionId ? missionDisplayName(mission, f.missionId) : undefined;
    rows.push({
      id: `fee:${f.id}`,
      category: 'fee',
      title:
        f.costType === 'COLLATERAL_LOSS'
          ? 'Pérdida de colateral'
          : f.costType === 'SOVEREIGN_FEE'
            ? 'Comisión de cierre soberano'
            : 'Comisión de red Cardano',
      direction: 'out',
      amountLovelace: feeAmt,
      statusLabel: status.label,
      statusKind: status.kind,
      timestamp: ts,
      ...(f.missionId ? { missionId: f.missionId } : {}),
      ...(missionName ? { missionName } : {}),
      ...(f.txHash ? { txHash: f.txHash } : {}),
      ...(f.operationId ? { operationId: f.operationId } : {}),
    });
  }

  rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return rows;
}
