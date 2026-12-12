/**
 * Pay-intent identity, guards and settlement classification (AL-29 / AL-30).
 *
 * The dashboard used to keep the *visible* mission in one piece of state
 * (`payModalTarget`) while a background effect silently rewrote the mission id
 * and the recipient that the submit handler actually used. A six-second refresh
 * could therefore turn "pay from A" into `POST /api/missions/<B>/pay` while the
 * dialog kept showing A's name and balance (AL-29). The same handler reported
 * `ok: true, paymentState: UNKNOWN` as a success, rotated the operation UUID and
 * cleared the form, losing the only reference able to reconcile the payment
 * (AL-30).
 *
 * This module owns both problems as plain data + pure functions:
 *
 *  - An intent freezes **organization, mission id and recipient at open time**
 *    together with a snapshot of what the user saw.
 *  - `resolvePayTarget` re-reads the live mission **of that same identity** and
 *    refuses to confirm (with a reason) on org change, missing/inactive/expired
 *    mission, data belonging to another load, or a recipient that left the
 *    whitelist.
 *  - `PayIntentLedger` guarantees one write per intent (double click, re-render
 *    or a lost response can never produce a second order).
 *  - `classifyPaymentState` separates HTTP success from business outcome:
 *    `CONFIRMED` is the only success.
 *  - `reconcilePaySettlement` re-reads the operation (GET) without repeating the
 *    write.
 */

import type {
  Address,
  Lovelace,
  MissionId,
  MissionView,
  Operation,
  OperationDetails,
  PayRequest,
  PaymentState,
} from '../../types';

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** What the user saw when the form was opened. Never mutated by a refresh. */
export type PayMissionSnapshot = {
  missionId: MissionId;
  name?: string;
  agentId?: string;
  status: MissionView['status'];
  reserved: Lovelace;
  spendable: Lovelace;
  maxPayment: Lovelace;
  recipients: readonly Address[];
  expiryMs: number;
};

export type PayIntent = {
  /** Also the `operationId` sent to the API: one intent, one identifier. */
  readonly intentId: string;
  readonly orgId: string;
  readonly missionId: MissionId;
  readonly recipient: Address;
  /** True once the user picked the recipient explicitly; blocks any default. */
  readonly recipientPinned: boolean;
  /** Load generation the snapshot came from (used only for diagnostics). */
  readonly openedAtLoadSeq: number;
  readonly snapshot: PayMissionSnapshot;
};

export function snapshotMission(mission: MissionView): PayMissionSnapshot {
  return {
    missionId: mission.id,
    ...(mission.name ? { name: mission.name } : {}),
    ...(mission.agentId ? { agentId: mission.agentId } : {}),
    status: mission.status,
    reserved: mission.reserved,
    spendable: mission.spendable,
    maxPayment: mission.policy.maxPayment,
    recipients: [...mission.policy.recipients],
    expiryMs: mission.policy.expiryMs,
  };
}

export function openPayIntent(input: {
  intentId: string;
  orgId: string;
  mission: MissionView;
  loadSeq: number;
  recipient?: Address;
  recipientPinned?: boolean;
}): PayIntent {
  const recipient = input.recipient ?? input.mission.policy.recipients[0] ?? '';
  return {
    intentId: input.intentId,
    orgId: input.orgId,
    missionId: input.mission.id,
    recipient,
    recipientPinned: input.recipientPinned ?? false,
    openedAtLoadSeq: input.loadSeq,
    snapshot: snapshotMission(input.mission),
  };
}

/** The user chose a destination: it is kept until the user changes it again. */
export function pinPayRecipient(intent: PayIntent, recipient: Address): PayIntent {
  return { ...intent, recipient, recipientPinned: true };
}

/**
 * A brand-new intent over the same mission/recipient. Only ever called from an
 * explicit user decision, never automatically (AL-30).
 */
export function restartPayIntent(intent: PayIntent, intentId: string): PayIntent {
  return { ...intent, intentId };
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export type PayBlockCode =
  | 'NO_INTENT'
  | 'ORG_CHANGED'
  | 'DATA_STALE'
  | 'MISSION_ABSENT'
  | 'MISSION_INACTIVE'
  | 'MISSION_EXPIRED'
  | 'NO_RECIPIENT'
  | 'RECIPIENT_INVALID'
  | 'AMOUNT_INVALID'
  | 'AMOUNT_OVER_CAP'
  | 'AMOUNT_OVER_SPENDABLE'
  | 'ALREADY_SUBMITTED';

/** The mission list currently on screen, tagged with the load it came from. */
export type MissionsLoad = {
  orgId: string;
  loadSeq: number;
  missions: readonly MissionView[];
};

export type PayTargetResolution =
  | { ok: true; mission: MissionView; snapshot: PayMissionSnapshot }
  | { ok: false; code: PayBlockCode; message: string; snapshot: PayMissionSnapshot | null };

const BLOCK_MESSAGES: Record<PayBlockCode, string> = {
  NO_INTENT: 'Elegí una misión activa antes de pagar.',
  ORG_CHANGED:
    'Cambió la organización seleccionada desde que abriste el pago. Cerrá el formulario y volvé a abrirlo sobre la misión que querés pagar.',
  DATA_STALE:
    'Los datos en pantalla no corresponden a la organización de este pago (respuesta de otra carga). Esperá el próximo refresco y volvé a abrir el pago.',
  MISSION_ABSENT:
    'La misión de este pago ya no aparece en la lista de la organización. No se envía nada.',
  MISSION_INACTIVE: 'La misión de este pago ya no está activa. No se envía nada.',
  MISSION_EXPIRED: 'La misión de este pago venció. No se envía nada.',
  NO_RECIPIENT: 'Elegí un destinatario.',
  RECIPIENT_INVALID:
    'El destinatario elegido ya no está en la whitelist vigente de la misión. Elegí otro destino.',
  AMOUNT_INVALID: 'Ingresá un monto positivo válido.',
  AMOUNT_OVER_CAP: 'El monto supera el tope por pago de la misión.',
  AMOUNT_OVER_SPENDABLE: 'El monto supera el disponible de la misión.',
  ALREADY_SUBMITTED:
    'Esta intención de pago ya se envió. Consultá su estado; para otra orden hace falta una decisión explícita.',
};

export function payBlockMessage(code: PayBlockCode): string {
  return BLOCK_MESSAGES[code];
}

function blocked(
  code: PayBlockCode,
  snapshot: PayMissionSnapshot | null,
  extra?: string,
): PayTargetResolution {
  return {
    ok: false,
    code,
    message: extra ? `${BLOCK_MESSAGES[code]} ${extra}` : BLOCK_MESSAGES[code],
    snapshot,
  };
}

/**
 * Re-read the mission the intent was opened on, from the same organization and
 * from a load that belongs to it. Anything else blocks the confirmation.
 */
export function resolvePayTarget(
  intent: PayIntent | null,
  ctx: { currentOrgId: string; load: MissionsLoad | null; nowMs: number },
): PayTargetResolution {
  if (!intent) return blocked('NO_INTENT', null);
  const snapshot = intent.snapshot;

  if (ctx.currentOrgId !== intent.orgId) {
    return blocked('ORG_CHANGED', snapshot, `(abierto en "${intent.orgId}", ahora "${ctx.currentOrgId}")`);
  }
  if (!ctx.load || ctx.load.orgId !== intent.orgId) {
    return blocked('DATA_STALE', snapshot);
  }
  const mission = ctx.load.missions.find((m) => m.id === intent.missionId);
  if (!mission) {
    return blocked('MISSION_ABSENT', snapshot);
  }
  if (mission.status !== 'ACTIVE') {
    return blocked('MISSION_INACTIVE', snapshot, `(estado ${mission.status})`);
  }
  if (mission.policy.expiryMs <= ctx.nowMs) {
    return blocked('MISSION_EXPIRED', snapshot);
  }
  if (!intent.recipient) {
    return blocked('NO_RECIPIENT', snapshot);
  }
  if (!mission.policy.recipients.includes(intent.recipient)) {
    return blocked('RECIPIENT_INVALID', snapshot);
  }
  return { ok: true, mission, snapshot };
}

export type AmountCheck = { ok: true } | { ok: false; code: PayBlockCode; message: string };

export function checkPayAmount(mission: MissionView, amountLovelace: Lovelace | null): AmountCheck {
  if (!amountLovelace || !/^\d+$/.test(amountLovelace) || BigInt(amountLovelace) <= 0n) {
    return { ok: false, code: 'AMOUNT_INVALID', message: BLOCK_MESSAGES.AMOUNT_INVALID };
  }
  const amount = BigInt(amountLovelace);
  if (amount > BigInt(mission.policy.maxPayment)) {
    return { ok: false, code: 'AMOUNT_OVER_CAP', message: BLOCK_MESSAGES.AMOUNT_OVER_CAP };
  }
  if (amount > BigInt(mission.spendable)) {
    return {
      ok: false,
      code: 'AMOUNT_OVER_SPENDABLE',
      message: BLOCK_MESSAGES.AMOUNT_OVER_SPENDABLE,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Business outcome (AL-30): HTTP success is not payment success
// ---------------------------------------------------------------------------

export type SettlementOutcome = 'CONFIRMED' | 'PENDING' | 'FAILED';

/** `CONFIRMED` is the only success. `UNKNOWN`/in-flight stays PENDING. */
export function classifyPaymentState(state: PaymentState | undefined): SettlementOutcome {
  switch (state) {
    case 'CONFIRMED':
      return 'CONFIRMED';
    case 'REJECTED':
    case 'EXPIRED':
    case 'FAILED':
      return 'FAILED';
    case 'CREATED':
    case 'BUILT':
    case 'SIGNED':
    case 'SUBMITTED':
    case 'UNKNOWN':
    default:
      return 'PENDING';
  }
}

/** Top-ups report the same `PaymentState` union under `status`. */
export const classifyTopUpStatus = classifyPaymentState;

export type BannerKind = 'success' | 'error' | 'info';

export function bannerKindFor(outcome: SettlementOutcome | 'LOST'): BannerKind {
  if (outcome === 'CONFIRMED') return 'success';
  if (outcome === 'FAILED') return 'error';
  return 'info';
}

/** Everything needed to recover the state of an order later. No tokens. */
export type PaySettlement = {
  intentId: string;
  /** Same value as `intentId`; kept explicit because it is the API's handle. */
  operationId: string;
  orgId: string;
  missionId: MissionId;
  missionLabel: string;
  recipient: Address;
  amount: Lovelace;
  outcome: SettlementOutcome | 'LOST';
  paymentState?: PaymentState;
  txHash?: string;
  message: string;
  lastCheckedAt?: string;
};

export function settlementHeadline(settlement: PaySettlement): string {
  switch (settlement.outcome) {
    case 'CONFIRMED':
      return `Pago confirmado (CONFIRMED)${settlement.txHash ? ` · tx ${settlement.txHash}` : ''}`;
    case 'FAILED':
      return `Pago rechazado (${settlement.paymentState ?? 'FAILED'})`;
    case 'LOST':
      return 'No se recibió respuesta del servidor: el pago puede haberse enviado';
    case 'PENDING':
    default:
      return `Pago sin confirmar (${settlement.paymentState ?? 'UNKNOWN'})`;
  }
}

// ---------------------------------------------------------------------------
// One write per intent
// ---------------------------------------------------------------------------

/**
 * Remembers which intents already produced a write. `claim` is synchronous, so a
 * double click (two events before React re-renders) can only win once.
 */
export class PayIntentLedger {
  private readonly claimed = new Set<string>();

  claim(intentId: string): boolean {
    if (this.claimed.has(intentId)) return false;
    this.claimed.add(intentId);
    return true;
  }

  isClaimed(intentId: string): boolean {
    return this.claimed.has(intentId);
  }

  get size(): number {
    return this.claimed.size;
  }
}

export type PaySubmitResult =
  | { status: 'blocked'; code: PayBlockCode; message: string }
  | { status: 'settled'; settlement: PaySettlement };

export function missionLabel(snapshot: PayMissionSnapshot): string {
  return snapshot.name ?? snapshot.agentId ?? snapshot.missionId;
}

/**
 * Perform the single write of an intent. The mission id in the URL comes from
 * `intent.missionId` — the identity fixed when the form was opened — never from
 * ambient state.
 */
export async function submitPayIntent(
  args: {
    intent: PayIntent;
    target: MissionView;
    amount: Lovelace;
    details: OperationDetails;
  },
  deps: {
    pay: (missionId: MissionId, payload: PayRequest) => Promise<Operation>;
    ledger: PayIntentLedger;
    describeError?: (err: unknown) => string;
  },
): Promise<PaySubmitResult> {
  const { intent, target, amount, details } = args;

  if (target.id !== intent.missionId) {
    // Defensive: resolvePayTarget already guarantees this.
    return {
      status: 'blocked',
      code: 'MISSION_ABSENT',
      message: BLOCK_MESSAGES.MISSION_ABSENT,
    };
  }
  if (!deps.ledger.claim(intent.intentId)) {
    return {
      status: 'blocked',
      code: 'ALREADY_SUBMITTED',
      message: BLOCK_MESSAGES.ALREADY_SUBMITTED,
    };
  }

  const base = {
    intentId: intent.intentId,
    operationId: intent.intentId,
    orgId: intent.orgId,
    missionId: intent.missionId,
    missionLabel: missionLabel(intent.snapshot),
    recipient: intent.recipient,
    amount,
  };

  try {
    const op = await deps.pay(intent.missionId, {
      operationId: intent.intentId,
      recipient: intent.recipient,
      amount,
      details,
    });
    const outcome = classifyPaymentState(op.paymentState);
    const settlement: PaySettlement = {
      ...base,
      outcome,
      paymentState: op.paymentState,
      ...(op.txHash ? { txHash: op.txHash } : {}),
      message: op.error?.message ?? op.result?.message ?? '',
      lastCheckedAt: new Date().toISOString(),
    };
    return { status: 'settled', settlement: { ...settlement, message: settlementNote(settlement) } };
  } catch (err) {
    // The response was lost: the order may or may not have been written.
    const settlement: PaySettlement = {
      ...base,
      outcome: 'LOST',
      message: deps.describeError ? deps.describeError(err) : String(err),
      lastCheckedAt: new Date().toISOString(),
    };
    return { status: 'settled', settlement };
  }
}

function settlementNote(settlement: PaySettlement): string {
  if (settlement.message) return settlement.message;
  switch (settlement.outcome) {
    case 'CONFIRMED':
      return 'Confirmado on-chain.';
    case 'FAILED':
      return 'El servidor rechazó la orden. Para otra orden hace falta una decisión explícita.';
    default:
      return 'La orden quedó sin confirmación. Consultá su estado; no se reenvía nada por tu cuenta.';
  }
}

/**
 * Read-only reconciliation: `GET /api/operations/<operationId>`. Never repeats
 * the write, so it is safe to call as many times as the user wants.
 */
export async function reconcilePaySettlement(
  settlement: PaySettlement,
  deps: {
    getOperation: (operationId: string) => Promise<Operation>;
    describeError?: (err: unknown) => string;
  },
): Promise<PaySettlement> {
  try {
    const op = await deps.getOperation(settlement.operationId);
    const outcome = classifyPaymentState(op.paymentState);
    const next: PaySettlement = {
      ...settlement,
      outcome,
      paymentState: op.paymentState,
      ...(op.txHash ? { txHash: op.txHash } : {}),
      ...(op.amount ? { amount: op.amount } : {}),
      message: op.error?.message ?? op.result?.message ?? '',
      lastCheckedAt: new Date().toISOString(),
    };
    return { ...next, message: settlementNote(next) };
  } catch (err) {
    return {
      ...settlement,
      message: `No se pudo leer el estado de la operación: ${
        deps.describeError ? deps.describeError(err) : String(err)
      }`,
      lastCheckedAt: new Date().toISOString(),
    };
  }
}

// ---------------------------------------------------------------------------
// Surviving a screen refresh (AL-30)
// ---------------------------------------------------------------------------

export const PENDING_SETTLEMENTS_KEY = 'agent-leash.pending-payments';

/**
 * Only the references needed to *read back* the state of an order are kept, and
 * they are all non-secret: the operation id, the organization, the mission, the
 * destination, the amount and the last known state. No token of any kind is
 * stored — single-use tokens (`TOKEN_MISSION`, client credentials) must never
 * reach browser storage.
 */
type StoredSettlement = Pick<
  PaySettlement,
  | 'intentId'
  | 'operationId'
  | 'orgId'
  | 'missionId'
  | 'missionLabel'
  | 'recipient'
  | 'amount'
  | 'outcome'
  | 'paymentState'
  | 'txHash'
  | 'lastCheckedAt'
>;

function toStored(settlement: PaySettlement): StoredSettlement {
  return {
    intentId: settlement.intentId,
    operationId: settlement.operationId,
    orgId: settlement.orgId,
    missionId: settlement.missionId,
    missionLabel: settlement.missionLabel,
    recipient: settlement.recipient,
    amount: settlement.amount,
    outcome: settlement.outcome,
    ...(settlement.paymentState ? { paymentState: settlement.paymentState } : {}),
    ...(settlement.txHash ? { txHash: settlement.txHash } : {}),
    ...(settlement.lastCheckedAt ? { lastCheckedAt: settlement.lastCheckedAt } : {}),
  };
}

function isStoredSettlement(value: unknown): value is StoredSettlement {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.operationId === 'string' &&
    typeof v.missionId === 'string' &&
    typeof v.orgId === 'string'
  );
}

/** Orders still awaiting reconciliation, recovered after a screen refresh. */
export function loadPendingSettlements(storage: Storage | undefined): PaySettlement[] {
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(PENDING_SETTLEMENTS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isStoredSettlement).map((entry) => ({
      ...entry,
      intentId: entry.intentId ?? entry.operationId,
      missionLabel: entry.missionLabel ?? entry.missionId,
      recipient: entry.recipient ?? '',
      amount: entry.amount ?? '0',
      outcome: entry.outcome ?? 'PENDING',
      message: 'Recuperada de la sesión anterior: consultá su estado.',
    }));
  } catch {
    return [];
  }
}

function writePending(storage: Storage | undefined, list: PaySettlement[]): void {
  if (!storage) return;
  try {
    if (list.length === 0) {
      storage.removeItem(PENDING_SETTLEMENTS_KEY);
      return;
    }
    storage.setItem(PENDING_SETTLEMENTS_KEY, JSON.stringify(list.map(toStored)));
  } catch {
    // storage unavailable: the in-memory panel still shows the pending order
  }
}

/**
 * Upsert by `operationId`. A CONFIRMED (or explicitly discarded) order leaves
 * the list: nothing is kept beyond what reconciliation needs.
 */
export function rememberPendingSettlement(
  storage: Storage | undefined,
  current: readonly PaySettlement[],
  settlement: PaySettlement,
): PaySettlement[] {
  const without = current.filter((s) => s.operationId !== settlement.operationId);
  const next =
    settlement.outcome === 'CONFIRMED' ? without : [...without, settlement];
  writePending(storage, next);
  return next;
}

export function forgetPendingSettlement(
  storage: Storage | undefined,
  current: readonly PaySettlement[],
  operationId: string,
): PaySettlement[] {
  const next = current.filter((s) => s.operationId !== operationId);
  writePending(storage, next);
  return next;
}
